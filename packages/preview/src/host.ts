// The page's end of the preview engine: its canvas and worker, watched. A worker that stops answering or loses the
// graphics driver is replaced; when the new one does not last either, the page's own layers take over until the project is
// opened again.
import type { VideoFacts } from '@jasper/frame-program';
import type { RenderSnapshot } from '@jasper/project';
import { SnapshotSender } from './delta.ts';
import type {
	FromWorker,
	PreviewStats,
	ReadReply,
	ReadRequest,
	Refused,
	ToWorker,
	ViewOptions,
	ViewReply,
	ViewRequest,
} from './protocol.ts';

export type PreviewState = {
	/** `starting`: no picture yet; `failed`: the page draws everything, `reason` says why. */
	status: 'starting' | 'running' | 'failed';
	reason: string | null;
	/** Frames the page has to draw itself. */
	refused: readonly Refused[];
	/** Playing, but the picture that is due is not there. */
	waiting: boolean;
	/** The canvas of the running worker: a new one after a restart. */
	canvas: HTMLCanvasElement;
};

export type PreviewDoc = {
	doc: RenderSnapshot;
	/** By media id; the same object while the media do not change. */
	facts: Record<string, VideoFacts>;
	/** Scrubbing copies by media id; the same object while they do not change. */
	copies?: Record<string, string>;
	/** Another number = more web compositions may have been captured. */
	pages?: number;
	held?: Record<string, string>;
	left?: Refused[];
	view: ViewOptions;
};

export type PreviewEngineOptions = {
	worker(): Worker;
	origin: string;
	cache?: number;
	/** Problems worth a line in the log. */
	log?(message: string): void;
};

const PING_MS = 1000;
/** Silence after which a worker is given up. Slow software drawing answers between frames. */
const SILENCE_MS = 10_000;
const CACHE_BYTES = 640 * 1024 * 1024;
const RESTARTS = 1;
/** A worker that ran this long was well: what stopped it (a machine with too much to do) does not count. */
const STEADY_MS = 60_000;
const NONE: Record<string, string> = {};

export class PreviewEngine {
	private state: PreviewState;
	private worker: Worker | null = null;
	private sender = new SnapshotSender();
	private gesture: SnapshotSender | null = null;
	/** Told when a frame of `setGesture` cannot be drawn. */
	gestureRefused: (() => void) | null = null;
	private facts: Record<string, VideoFacts> | null = null;
	private copies: Record<string, string> | null = null;
	private pages = 0;
	private current: PreviewDoc | null = null;
	private transport: Extract<ToWorker, { type: 'seek' | 'play' | 'pause' }> | null = null;
	private readonly listeners = new Set<() => void>();
	private readonly reads = new Map<number, (r: ReadReply) => void>();
	private readonly shownListeners = new Set<(frame: number, exact: boolean) => void>();
	private readonly lateListeners = new Set<(frames: number) => void>();
	private readonly views = new Map<number, { want: ViewRequest; told(r: ViewReply): void }>();
	private nextRead = 1;
	private pings = 0;
	private heard = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	private restarts = 0;
	private started = 0;
	/** The last frame that is really on the canvas. */
	shown: { frame: number; exact: boolean } | null = null;
	stats: PreviewStats | null = null;

	constructor(private readonly o: PreviewEngineOptions) {
		this.state = {
			status: 'starting',
			reason: null,
			refused: [],
			waiting: false,
			canvas: document.createElement('canvas'),
		};
		this.start();
	}

	getState = (): PreviewState => this.state;
	subscribe = (l: () => void): (() => void) => {
		this.listeners.add(l);
		return () => this.listeners.delete(l);
	};

	/** Told of every frame that comes on screen. */
	onShown(l: (frame: number, exact: boolean) => void): () => void {
		this.shownListeners.add(l);
		return () => this.shownListeners.delete(l);
	}

	/** Told now and then how many more frames that were due while playing did not come on screen. */
	onLate(l: (frames: number) => void): () => void {
		this.lateListeners.add(l);
		return () => this.lateListeners.delete(l);
	}

	private set(s: Partial<PreviewState>): void {
		this.state = { ...this.state, ...s };
		for (const l of [...this.listeners]) l();
	}

	private start(): void {
		const { canvas } = this.state;
		try {
			const w = this.o.worker();
			this.worker = w;
			w.onmessage = (e: MessageEvent<FromWorker>) => {
				if (this.worker === w) this.receive(e.data);
			};
			w.onerror = (e) => {
				if (this.worker === w) this.lost(e.message || 'the preview worker did not start');
			};
			const off = canvas.transferControlToOffscreen();
			const cache = this.o.cache ?? CACHE_BYTES;
			w.postMessage({ type: 'open', canvas: off, origin: this.o.origin, cache } satisfies ToWorker, [off]);
		} catch (e) {
			this.fail(String((e as Error)?.message ?? e));
			return;
		}
		this.heard = this.started = performance.now();
		this.timer = setInterval(() => this.watch(), PING_MS);
		if (this.current) this.setDoc(this.current);
		if (this.transport) this.send(this.transport);
		for (const [id, { want }] of this.views) this.send({ type: 'view', id, view: want });
	}

	private watch(): void {
		const silent = performance.now() - this.heard;
		// A page in the background or one that was busy itself hears late: messages come before the next turn.
		if (document.visibilityState === 'hidden') this.heard = performance.now();
		else if (silent > SILENCE_MS && this.pings > 0) {
			const at = this.heard;
			setTimeout(() => {
				if (this.heard === at) this.lost('the preview stopped answering');
			}, 200);
			return;
		}
		this.pings++;
		this.send({ type: 'ping', id: this.pings });
	}

	private receive(m: FromWorker): void {
		this.heard = performance.now();
		switch (m.type) {
			case 'opened':
				break;
			case 'unavailable':
				this.lost(m.reason);
				break;
			case 'shown':
				this.shown = { frame: m.frame, exact: m.exact };
				if (this.state.status === 'starting') this.set({ status: 'running' });
				for (const l of this.shownListeners) l(m.frame, m.exact);
				break;
			case 'refused':
				this.set({ refused: m.spans });
				break;
			case 'gesture-refused':
				this.gestureRefused?.();
				break;
			case 'waiting':
				this.set({ waiting: m.waiting });
				break;
			case 'stats': {
				// (the count starts again with every playback)
				const before = this.stats && this.stats.late <= m.stats.late ? this.stats.late : 0;
				this.stats = m.stats;
				if (m.stats.late > before) for (const l of this.lateListeners) l(m.stats.late - before);
				break;
			}
			case 'read':
				this.reads.get(m.id)?.(m.reply);
				this.reads.delete(m.id);
				break;
			case 'view':
				this.views.get(m.id)?.told(m.reply);
				break;
			case 'problem':
				this.o.log?.(m.message);
		}
	}

	private stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.worker?.terminate();
		this.worker = null;
		for (const done of this.reads.values()) done(null);
		this.reads.clear();
		this.pings = 0;
		this.shown = null;
	}

	private lost(reason: string): void {
		this.o.log?.(`preview: ${reason}`);
		const ran = this.state.status === 'running';
		this.stop();
		if (performance.now() - this.started > STEADY_MS) this.restarts = 0;
		if (!ran || this.restarts >= RESTARTS) {
			this.fail(reason);
			return;
		}
		this.restarts++;
		// The new worker knows nothing.
		this.sender = new SnapshotSender();
		this.gesture = null;
		this.facts = null;
		this.copies = null;
		this.set({ status: 'starting', waiting: false, canvas: document.createElement('canvas') });
		this.start();
	}

	private fail(reason: string): void {
		this.stop();
		this.set({ status: 'failed', reason, waiting: false, refused: [] });
		for (const v of this.views.values()) v.told({ refused: reason });
	}

	private send(m: ToWorker): void {
		this.worker?.postMessage(m);
	}

	setDoc(d: PreviewDoc): void {
		this.current = d;
		if (!this.worker) return;
		const facts = d.facts === this.facts ? null : d.facts;
		this.facts = d.facts;
		const given = d.copies ?? NONE;
		const copies = given === this.copies ? null : given;
		this.copies = given;
		this.send({
			type: 'doc',
			delta: this.sender.delta(d.doc),
			facts,
			copies,
			pages: (d.pages ?? 0) !== this.pages,
			held: d.held ?? {},
			left: d.left ?? [],
			view: d.view,
		});
		this.pages = d.pages ?? 0;
	}

	/**
	 * What a gesture makes of one frame, ahead of the document it will end in: `doc` holds nothing but that frame. Null
	 * when the gesture is over and `setDoc` was given its result.
	 */
	setGesture(frame: number, doc: RenderSnapshot | null): void {
		if (!doc && !this.gesture) return;
		const first = !this.gesture;
		this.gesture = doc ? (this.gesture ?? new SnapshotSender()) : null;
		const delta = doc && this.gesture!.delta(doc);
		this.send({ type: 'gesture', frame, doc: delta && { delta, first } });
	}

	seek(frame: number, moving = false): void {
		this.transport = { type: 'seek', frame, moving };
		this.send(this.transport);
	}

	/** Call at the start and with every frame the transport reports while it plays. */
	play(frame: number, fps: number): void {
		this.transport = { type: 'play', frame, at: performance.timeOrigin + performance.now(), fps };
		this.send(this.transport);
	}

	pause(frame: number): void {
		this.transport = { type: 'pause', frame };
		this.send(this.transport);
	}

	fontsChanged(): void {
		this.send({ type: 'fonts' });
	}

	read(what: ReadRequest): Promise<ReadReply> {
		if (!this.worker) return Promise.resolve(null);
		const id = this.nextRead++;
		return new Promise((done) => {
			this.reads.set(id, done);
			this.send({ type: 'read', id, what });
		});
	}

	/** The sequence it draws. */
	get sequenceId(): string | null {
		return this.current?.doc.sequenceId ?? null;
	}

	/**
	 * Another picture of the document, kept up to date while nothing plays: `told` with every new one. The result ends it.
	 */
	view(want: ViewRequest, told: (r: ViewReply) => void): () => void {
		const id = this.nextRead++;
		this.views.set(id, { want, told });
		this.send({ type: 'view', id, view: want });
		if (this.state.status === 'failed') told({ refused: this.state.reason ?? '' });
		return () => {
			this.views.delete(id);
			this.send({ type: 'view', id, view: null });
		};
	}

	/** The page draws this frame itself. */
	refusedAt(frame: number): Refused | null {
		if (this.state.status === 'failed')
			return { start: 0, end: Number.MAX_SAFE_INTEGER, reason: this.state.reason ?? '' };
		return this.state.refused.find((s) => frame >= s.start && frame < s.end) ?? null;
	}

	dispose(): void {
		this.stop();
		this.listeners.clear();
		this.shownListeners.clear();
		this.views.clear();
	}
}
