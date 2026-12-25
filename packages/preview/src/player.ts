// The preview inside its worker: plans frames of the current snapshot, has their pictures decoded and drawn ahead of time,
// and puts the frame that is due on the canvas.
import {
	EMPTY,
	type FrameRecord,
	type PreparedRange,
	prepareRange,
	type SourceDef,
	type SourceUse,
	type VideoFacts,
} from '@jasper/frame-program';
import type { MediaHandle, RenderSnapshot, RenderVisualClip } from '@jasper/project';
import { Assets, NotReady } from './assets.ts';
import { BakePlans } from './bake-plan.ts';
import { PictureClock } from './clock.ts';
import { type CachedFrame, type Choice, FrameCache } from './decode/frames.ts';
import { DecodePool, type Want } from './decode/pool.ts';
import { Uploader } from './decode/upload.ts';
import { SnapshotReceiver } from './delta.ts';
import { Display } from './gl/display.ts';
import { Executor, RangeState } from './gl/executor.ts';
import type { Tex } from './gl/textures.ts';
import { Pages, showsPage } from './pages.ts';
import { Drawings, Stills } from './pictures.ts';
import type {
	FromWorker,
	PreviewStats,
	ReadReply,
	ReadRequest,
	ToWorker,
	ViewOptions,
	ViewRequest,
} from './protocol.ts';
import { Refusals, type Verdicts } from './refusals.ts';
import type { Fetch } from './shelf.ts';
import { clipsAt, type Solo, soloDoc } from './solo.ts';

const FLICKS_PER_US = 705.6;
/** Frames decoded ahead while playing, and while standing still. */
const AHEAD = 40;
/** The same of copies, while the originals are late. */
const AHEAD_COPY = 12;
/** Pictures shown late or from copies, more than on time, after which playback goes on with copies alone. */
const STRAINED = 45;
/** Playing, a finished frame this many frames old is better than none. */
const OLD = 30;
/** Milliseconds of one turn spent on work that is not due yet. */
const SPARE_MS = 4;
/** Planned frames kept. */
const PLANS = 600;
/** Table bytes after which a range is prepared anew (tables only grow). */
const TABLES = 64 * 1024 * 1024;
/** While scrubbing, a decoded picture this near stands in for the right one (µs). */
const STAND_IN = 1_500_000;
const PICTURE_BYTES = 256 * 1024 * 1024;
const PAGE_BYTES = 512 * 1024 * 1024;
/** Whole pages kept ready ahead: they are large, and the engine sends them faster than they are shown. */
const AHEAD_PAGES = 24;

/** The frame a gesture is changing. */
type Gesture = { frame: number; alone: Alone };

type VideoUse = { file: string; copy: string | null; time: number; pick: Choice };

/** What may stand in for a picture that is not decoded: the same one of a small copy, or one close to it. */
type StandIn = 'none' | 'copy' | 'near';

/** One clip of the document planned alone. */
type Alone = { key: string; range: PreparedRange; state: RangeState; record: FrameRecord | null };
/** Another picture somebody looks at. `sent`: what they have of it. */
type View = { want: ViewRequest; alone: Alone | null; sent: 'nothing' | 'stand-in' | 'done' };

/** The sequence is set to a transparent background: the page shows its grid through the picture. */
const hasNoBackground = (doc: RenderSnapshot) => doc.settings.backgroundColor[3] === 0;

export type PlayerHost = {
	fetch: Fetch;
	post(m: FromWorker, transfer?: Transferable[]): void;
	/** Loads the engine of expressions and binds a snapshot's. */
	bind(doc: RenderSnapshot): RenderSnapshot | Promise<RenderSnapshot>;
};

export class Player {
	private readonly x: Executor;
	private readonly display: Display;
	private readonly frames: FrameCache;
	private readonly pool: DecodePool;
	private readonly stills: Stills;
	private readonly drawings: Drawings;
	private readonly pages: Pages;
	private readonly plans: BakePlans;
	private readonly assets: Assets;
	private readonly receiver = new SnapshotReceiver();

	private doc: RenderSnapshot | null = null;
	private facts: Record<string, VideoFacts> = {};
	private copies: Record<string, string> = {};
	private view: ViewOptions = { scale: 1, proxies: false, display: null };
	private range: PreparedRange | null = null;
	private state: RangeState | null = null;
	private planned = new Map<number, FrameRecord>();
	private lastRecord: FrameRecord | null = null;
	/** The clip read last, planned alone. */
	private solo: Alone | null = null;
	private readonly views = new Map<number, View>();
	private gesture: Gesture | null = null;
	private gestures = new SnapshotReceiver();
	private media = new Map<string, MediaHandle>();
	private refusals: Refusals | null = null;
	private verdicts: Verdicts = new WeakMap();
	private told = '';

	private target = 0;
	private moving = false;
	private clock: PictureClock | null = null;
	/** The frame on the canvas; null = it is out of date. */
	private shown: number | null = null;
	private exact = false;
	/** What stood in for pictures of it. */
	private stood: StandIn = 'none';
	private wantKey = '';
	private frameRequest = 0;
	private waiting = false;
	/** Playing: where it began, how often the originals came too late, and whether they are given up until it stops. */
	private began = 0;
	private strain = 0;
	private copyOnly = false;
	private readonly counts = { shown: 0, late: 0, workMs: 0 };

	constructor(
		private readonly canvas: OffscreenCanvas,
		private readonly host: PlayerHost,
		cacheBytes: number,
	) {
		const gl = canvas.getContext('webgl2', {
			alpha: true,
			premultipliedAlpha: true,
			antialias: false,
			depth: false,
			stencil: false,
			powerPreference: 'high-performance',
		});
		if (!gl) throw new Error('this browser has no WebGL2');
		this.x = new Executor(gl);
		this.display = new Display(this.x);
		this.frames = new FrameCache(this.x, cacheBytes);
		const ready = { ready: () => this.wake() };
		this.pool = new DecodePool(this.frames, new Uploader(this.x), {
			frame: () => this.wake(),
			error: (file, message) => {
				host.post({ type: 'problem', message: `${message} (${file})` });
				this.wake();
			},
		});
		this.stills = new Stills(this.x, host.fetch, ready, PICTURE_BYTES);
		this.drawings = new Drawings(this.x, host.fetch, ready, PICTURE_BYTES);
		this.pages = new Pages(this.x, host.fetch, ready, PAGE_BYTES);
		this.assets = new Assets(
			host.fetch,
			(id) => this.media.get(id)?.url ?? null,
			(b, index) => this.drawings.pixels(b, index),
			{ ready: () => this.wake(), error: (message) => host.post({ type: 'problem', message }) },
		);
		this.plans = new BakePlans(this.drawings.measure, this.pages, {
			ready: () => this.wake(),
			error: (message) => host.post({ type: 'problem', message }),
		});
	}

	// --- what the page says -----------------------------------------------------------------------------------------

	private round = 0;
	/** Files whose headers are still to be read, the next one last. */
	private unopened: string[] = [];

	async setDoc({
		delta,
		facts,
		copies,
		pages,
		held,
		left,
		view,
	}: Extract<ToWorker, { type: 'doc' }>): Promise<void> {
		const raw = this.receiver.apply(delta);
		if (copies) this.copies = copies;
		if (facts) this.facts = facts;
		if (pages) this.plans.pagesChanged();
		if (facts || pages || 'media' in delta.fields) this.verdicts = new WeakMap();
		const round = ++this.round;
		const bound = this.host.bind(raw);
		const doc = bound instanceof Promise ? await bound : bound;
		if (round !== this.round) return;
		this.doc = doc;
		this.view = view;
		this.media = new Map();
		const walk = (d: RenderSnapshot) => {
			for (const [id, m] of Object.entries(d.media)) if (m) this.media.set(id, m);
			for (const t of [...d.videoTracks, ...(d.matteTracks ?? [])])
				for (const c of t.clips) if ('nest' in c.source) walk(c.source.nest.snapshot);
		};
		walk(doc);
		this.prepare();
		const files = new Set<string>();
		// (the copies' headers are read first: they are what a jump shows at once)
		for (const m of this.media.values()) if (m.kind === 'video') files.add(this.fileOf(m));
		for (const [id, url] of Object.entries(this.copies)) if (this.media.has(id)) files.add(url);
		this.pool.retain(files);
		this.unopened = [...files];
		this.refusals = new Refusals(doc, this.verdicts, held, this.target);
		for (const s of left) this.refusals.add(s.start, s.end, s.reason);
		this.tell();
		void this.plans.prepare(doc, this.target);
		this.shown = null;
		this.wake();
	}

	async setGesture({ frame, doc }: Extract<ToWorker, { type: 'gesture' }>): Promise<void> {
		if (doc?.first) this.gestures = new SnapshotReceiver();
		const raw = doc && this.gestures.apply(doc.delta);
		const round = ++this.gestureRound;
		const bound = raw && this.host.bind(raw);
		const now = bound instanceof Promise ? await bound : bound;
		if (round !== this.gestureRound || !this.doc) return;
		if (this.gesture) this.x.close(this.gesture.alone.state);
		this.gesture = null;
		if (now) {
			for (const [id, m] of Object.entries(now.media)) if (m && !this.media.has(id)) this.media.set(id, m);
			void this.plans.prepare(now, frame, true);
			const range = this.rangeOf(now);
			const alone = { key: '', range, state: new RangeState(range.tables), record: null };
			this.gesture = { frame, alone };
		}
		this.shown = null;
		this.wantKey = '';
		this.wake();
	}
	private gestureRound = 0;

	/** The gesture's frame, when it is the one to show. */
	private changing(): Gesture | null {
		return this.gesture?.frame === this.target && !this.clock?.running ? this.gesture : null;
	}

	/** A frame in the middle of a gesture, with what is decoded near it until the right pictures are. */
	private showGesture(g: Gesture): void {
		const { range, state } = g.alone;
		const rec = this.planAlone(g.alone, g.frame);
		if (!rec) return;
		// Not drawn here: the last document stays until the one with the change is refused as a whole.
		if (
			rec.unsupported.length ||
			rec.sources.some((use) => this.failure(range.tables.sources[use.source]!, use, range))
		) {
			this.x.close(state);
			this.gesture = null;
			this.host.post({ type: 'gesture-refused' });
			this.wake();
			return;
		}
		const there = this.pictures(rec, 'near', range);
		if (there === 'missing' || (there === 'close' && this.shown === g.frame)) return;
		const { width, height } = range.header;
		const tex = this.render(state, rec, 'near', range);
		this.display.show(this.canvas, tex, {
			width,
			height,
			lut: this.view.display,
			open: hasNoBackground(this.doc!),
		});
		this.showing(g.frame, there === 'ready' ? 'none' : 'near');
	}

	private prepare(): void {
		if (this.state) this.x.close(this.state);
		if (this.solo) this.x.close(this.solo.state);
		this.solo = null;
		for (const v of this.views.values()) this.reset(v);
		this.range = this.rangeOf(this.doc!);
		this.state = new RangeState(this.range.tables);
		this.planned = new Map();
		this.lastRecord = null;
		this.wantKey = '';
	}

	private rangeOf(doc: RenderSnapshot, transparent = hasNoBackground(doc)): PreparedRange {
		return prepareRange(doc, {
			scale: this.view.scale,
			facts: (id) => this.facts[id] ?? null,
			bakes: this.plans.planner,
			assets: this.assets.forPlanner,
			preview: true,
			transparent,
		});
	}

	seek(frame: number, moving: boolean): void {
		this.clock = null;
		this.target = frame;
		this.moving = moving;
		this.wantKey = '';
		// A scrub goes back over what it decoded on the way.
		this.pool.keepBefore = moving ? 1_000_000 : 0;
		this.wake();
	}

	play(frame: number, at: number, fps: number): void {
		if (!this.clock || this.clock.fps !== fps) {
			this.clock = new PictureClock(fps);
			this.counts.shown = 0;
			this.counts.late = 0;
			this.moving = false;
			this.began = frame;
			this.strain = 0;
			this.copyOnly = false;
			// What comes late is still shown (`OLD`).
			this.pool.keepBefore = 500_000;
			this.wantKey = '';
		}
		this.clock.report(frame, at - performance.timeOrigin);
		this.wake();
	}

	pause(frame: number): void {
		this.setWaiting(false);
		this.seek(frame, false);
	}

	/** The fonts of the engine changed: measures and pictures may be others. */
	fontsChanged(): void {
		this.drawings.clear();
		if (!this.doc) return;
		this.prepare();
		this.shown = null;
		void this.plans.prepare(this.doc, this.target);
	}

	stats(): PreviewStats {
		return {
			shown: this.counts.shown,
			late: this.counts.late,
			decoded: this.pool.stats.decoded,
			restarts: this.pool.stats.restarts,
			decoders: this.pool.stats.decoders,
			cachedFrames: this.frames.size,
			cachedBytes: this.frames.bytes,
			workMs: this.counts.workMs,
			drawnPasses: this.x.drawn,
		};
	}

	// --- pictures ---------------------------------------------------------------------------------------------------

	private fileOf(m: MediaHandle): string {
		const proxy = m.browserDecodable === false || this.view.proxies ? m.proxyUrl : null;
		return proxy ?? m.url;
	}

	private videoUse(def: SourceDef, use: SourceUse): VideoUse | null {
		if (def.kind !== 'video') return null;
		const m = this.media.get(def.mediaId);
		if (!m) return null;
		return {
			file: this.fileOf(m),
			copy: this.copies[def.mediaId] ?? null,
			time: Math.round(use.time / FLICKS_PER_US),
			pick: use.pick,
		};
	}

	/** The texture of a source. */
	private picture(
		def: SourceDef,
		use: SourceUse,
		standIn: StandIn = 'none',
		range = this.range!,
	): Tex | null {
		if (def.kind === 'baked') {
			const b = range.tables.bakes[def.bake]!;
			return (showsPage(b) ? this.pages : this.drawings).get(b, use.index);
		}
		if (def.kind === 'image') {
			const m = this.media.get(def.mediaId);
			return m ? this.stills.get(m.url) : null;
		}
		const v = this.videoUse(def, use);
		if (!v || def.kind !== 'video') return null;
		let f: CachedFrame | null = this.frames.find(v.file, v.time, v.pick);
		if (!f && standIn !== 'none' && v.copy) f = this.frames.find(v.copy, v.time, v.pick);
		if (!f && standIn === 'near')
			f =
				(v.copy ? this.frames.near(v.copy, v.time, STAND_IN) : null) ??
				this.frames.near(v.file, v.time, STAND_IN);
		return f
			? this.frames.picture(f, def.color, def.rotation, { alpha: def.alpha, invert: !!def.invertAlpha })
			: null;
	}

	/** Why a source will never come: the frame is left to the browser. */
	private failure(def: SourceDef, use: SourceUse, range = this.range!): string | null {
		if (def.kind === 'baked') {
			const b = range.tables.bakes[def.bake]!;
			return (showsPage(b) ? this.pages : this.drawings).error(b, use.index);
		}
		if (def.kind === 'image') return this.stills.error(this.media.get(def.mediaId)?.url ?? '');
		if (def.kind !== 'video') return null;
		if (def.deinterlace) return 'interlaced footage';
		if (def.file) return 'a rendered file';
		const m = this.media.get(def.mediaId);
		if (!m) return 'offline media';
		if (m.browserDecodable === false && !m.proxyUrl) return 'waiting for a proxy';
		return this.pool.broken(this.fileOf(m));
	}

	// --- planning ---------------------------------------------------------------------------------------------------

	/** The record of a frame; null = a text in it is not measured yet. */
	private plan(frame: number): FrameRecord | null {
		const hit = this.planned.get(frame);
		if (hit) return hit;
		const { range } = this;
		if (!range) return null;
		let rec: FrameRecord;
		try {
			rec = range.frame(frame);
		} catch (e) {
			// The planner's memory of the frame before is not to be trusted after this.
			this.lastRecord = null;
			if (e instanceof NotReady) return null;
			const detail = String((e as Error)?.message ?? e);
			this.host.post({ type: 'problem', message: `frame ${frame}: ${detail}` });
			rec = {
				frame,
				same: false,
				sources: [],
				passes: [],
				output: EMPTY,
				unsupported: [{ clipId: null, feature: 'planning', detail }],
			};
		}
		if (rec.same) {
			if (!this.lastRecord) return this.replan(frame);
			rec = this.lastRecord;
		} else this.lastRecord = rec;
		if (this.planned.size >= PLANS) {
			for (const k of this.planned.keys()) {
				this.planned.delete(k);
				if (this.planned.size < PLANS * 0.75) break;
			}
		}
		this.planned.set(frame, rec);
		return rec;
	}

	/** "Same as before" where the frame before is unknown: asked again after another one. */
	private replan(frame: number): FrameRecord | null {
		this.prepare();
		return this.plan(frame);
	}

	/** Looks for reasons not to draw a planned frame. */
	private check(frame: number, rec: FrameRecord): void {
		const { refusals, range } = this;
		if (!refusals || !range) return;
		if (rec.unsupported.length) refusals.learn(frame, rec);
		for (const use of rec.sources) {
			const def = range.tables.sources[use.source]!;
			const why = this.failure(def, use);
			if (why) this.refuseSource(def, frame, why);
		}
	}

	/** Every clip that shows a source is left to the browser. */
	private refuseSource(def: SourceDef, frame: number, why: string): void {
		const { refusals, doc } = this;
		const shows = (c: RenderVisualClip): boolean =>
			def.kind === 'baked'
				? c.clipId === this.range!.tables.bakes[def.bake]!.clipId
				: 'nest' in c.source
					? c.source.nest.snapshot.videoTracks.some((t) => t.clips.some(shows))
					: 'mediaId' in def && 'mediaId' in c.source && c.source.mediaId === def.mediaId;
		let found = false;
		for (const t of doc!.videoTracks)
			for (const c of t.clips)
				if (shows(c)) {
					found = true;
					refusals!.refuse(c, why);
				}
		if (!found) refusals!.add(frame, frame + 1, why);
	}

	private tell(): void {
		const spans = this.refusals?.list() ?? [];
		const key = JSON.stringify(spans);
		if (key === this.told) return;
		this.told = key;
		this.host.post({ type: 'refused', spans });
	}

	// --- the loop ---------------------------------------------------------------------------------------------------

	private wake(): void {
		if (!this.frameRequest) this.frameRequest = requestAnimationFrame(this.turn);
	}

	private readonly turn = (now: number): void => {
		this.frameRequest = 0;
		if (!this.doc) return;
		const t0 = performance.now();
		const playing = this.clock?.running ?? false;
		if (playing) {
			const last = this.shown ?? null;
			this.target = Math.min(this.doc.durationFrames, this.clock!.frameAt(now, last));
		}
		if (this.target !== this.shown || !this.exact) this.show(playing);
		this.counts.workMs = performance.now() - t0;
		const more = this.ahead(t0);
		this.frames.tidy();
		if (!playing && this.exact && this.shown === this.target)
			for (const [id, v] of this.views) if (v.sent !== 'done') this.look(id, v);
		this.stills.tidy();
		this.drawings.tidy();
		this.pages.tidy();
		this.tell();
		if (playing || more) this.wake();
	};

	private show(playing: boolean): void {
		const frame = this.target;
		const changing = this.changing();
		if (changing) {
			this.showGesture(changing);
			return;
		}
		if (frame >= this.doc!.durationFrames) {
			this.blank(frame);
			return;
		}
		const rec = this.plan(frame);
		if (!rec) {
			this.late(playing);
			return;
		}
		this.check(frame, rec);
		if (this.refusals!.at(frame)) {
			this.blank(frame);
			return;
		}
		const standIn = this.moving ? 'near' : 'copy';
		const state = this.pictures(rec, standIn);
		if (state === 'missing') {
			this.late(playing);
			if (playing) this.showOlder(frame);
			return;
		}
		// (it is there already, and nothing better)
		if (state === 'close' && standIn === 'copy' && this.shown === frame && this.stood === 'copy') return;
		this.put(frame, rec, state === 'ready' ? 'none' : standIn, playing);
	}

	private pictures(rec: FrameRecord, standIn: StandIn, range = this.range!): 'ready' | 'close' | 'missing' {
		const { sources } = range.tables;
		let ready = true;
		let close = true;
		for (const use of rec.sources) {
			const def = sources[use.source]!;
			if (def.kind === 'solid' || def.kind === 'texels' || def.kind === 'lut3d') continue;
			if (this.picture(def, use, 'none', range)) continue;
			ready = false;
			if (!this.picture(def, use, standIn, range)) close = false;
		}
		return ready ? 'ready' : close ? 'close' : 'missing';
	}

	/** The decoder is behind: the last finished frame before the one that is due. */
	private showOlder(due: number): void {
		const from = Math.max(due - OLD, this.began, (this.shown ?? -1) + 1);
		for (let f = due - 1; f >= from; f--) {
			const rec = this.planned.get(f);
			if (!rec || this.refusals!.at(f) || this.pictures(rec, 'copy') === 'missing') continue;
			this.strain += 2;
			this.put(f, rec, 'copy', true);
			return;
		}
	}

	private put(frame: number, rec: FrameRecord, standIn: StandIn, playing: boolean): void {
		this.draw(rec, standIn);
		if (this.shown !== frame && playing) {
			this.counts.shown++;
			if (this.shown !== null && frame > this.shown + 1) this.counts.late += frame - this.shown - 1;
			this.strain = Math.max(0, this.strain + (standIn === 'none' ? -1 : 1));
			if (this.strain > STRAINED) this.copyOnly = true;
		}
		this.showing(frame, standIn);
	}

	private showing(frame: number, standIn: StandIn): void {
		this.shown = frame;
		this.exact = standIn === 'none';
		this.stood = standIn;
		this.setWaiting(false);
		this.host.post({ type: 'shown', frame, exact: this.exact });
	}

	/** Nothing of ours at this frame: the page's own layers show through. */
	private blank(frame: number): void {
		this.display.clear(this.canvas);
		this.shown = frame;
		this.exact = true;
		this.setWaiting(false);
		this.host.post({ type: 'shown', frame, exact: true });
	}

	private lateSince = 0;

	private late(playing: boolean): void {
		if (!playing) return;
		const now = performance.now();
		if (!this.lateSince) this.lateSince = now;
		// A held frame or two is not worth a word.
		if (now - this.lateSince > 150) this.setWaiting(true);
	}

	private setWaiting(on: boolean): void {
		if (!on) this.lateSince = 0;
		if (this.waiting === on) return;
		this.waiting = on;
		this.host.post({ type: 'waiting', waiting: on });
	}

	private render(state: RangeState, rec: FrameRecord, standIn: StandIn, range = this.range!): Tex | null {
		const pictures = {
			loose: false,
			get: (def: SourceDef, use: SourceUse) => {
				const exact = this.picture(def, use, 'none', range);
				pictures.loose ||= !exact;
				return exact ?? this.picture(def, use, standIn, range);
			},
		};
		return this.x.draw(state, rec, pictures);
	}

	private draw(rec: FrameRecord, standIn: StandIn): void {
		const tex = this.render(this.state!, rec, standIn);
		const { width, height } = this.range!.header;
		this.display.show(this.canvas, tex, {
			width,
			height,
			lut: this.view.display,
			open: hasNoBackground(this.doc!),
		});
	}

	/** Prepares what comes next. True when there is more to do soon. */
	private ahead(t0: number): boolean {
		const { doc } = this;
		if (!doc || !this.range) return false;
		const playing = this.clock?.running ?? false;
		const end = doc.durationFrames;
		const there = this.exact && this.shown === this.target;
		const still = !playing && !there;
		const changing = this.changing();
		// The picture on screen first: look ahead only when it is there.
		const count = changing ? -1 : this.moving ? 8 : still ? 0 : AHEAD;
		const open = new Map<string, Want>();
		const wants: Want[] = [];
		const want = (file: string, { time, pick }: VideoUse, due: number, single: boolean) => {
			const w = open.get(file);
			const last = w?.times.at(-1);
			if (w && last !== undefined && time >= last && time - last < 250_000) {
				if (time > last) w.times.push(time);
				return;
			}
			if (w) wants.push(w);
			open.set(file, { file, times: [time], pick, due, ...(single ? { single } : {}) });
		};
		const soon = ({ file, time, pick }: VideoUse): Want => ({
			file,
			times: [time],
			pick,
			due: 0,
			single: true,
		});
		let more = false;
		for (let i = 0; i <= count && this.target + i < end; i++) {
			const frame = this.target + i;
			if (this.refusals!.at(frame)) continue;
			if (!this.planned.has(frame)) {
				if (i > 0 && performance.now() - t0 > SPARE_MS + this.counts.workMs) {
					more = true;
					break;
				}
			}
			const rec = this.plan(frame);
			if (!rec) break;
			this.check(frame, rec);
			if (this.refusals!.at(frame)) continue;
			this.x.warm(this.state!, rec);
			for (const use of rec.sources) {
				const def = this.range!.tables.sources[use.source]!;
				const v = this.videoUse(def, use);
				if (!v) {
					// Asking is enough: it is loaded.
					const far =
						i > AHEAD_PAGES && def.kind === 'baked' && showsPage(this.range!.tables.bakes[def.bake]!);
					if ((def.kind === 'baked' && !far) || def.kind === 'image') this.picture(def, use);
					continue;
				}
				const alone = !!v.copy && (this.moving || (playing && this.copyOnly));
				if (v.copy && (alone || (!there && i < (playing ? AHEAD_COPY : 1))))
					want(v.copy, v, i, still && !this.moving);
				// While the playhead is on the move the copy has to do: the original would come too late.
				if (!alone) want(v.file, v, i, still && !this.moving);
			}
		}
		const once = (rec: FrameRecord, range: PreparedRange) => {
			for (const use of rec.sources) {
				const def = range.tables.sources[use.source]!;
				const video = this.videoUse(def, use);
				if (!video) {
					if (def.kind === 'baked' || def.kind === 'image') this.picture(def, use, 'none', range);
					continue;
				}
				if (video.copy) wants.push({ ...soon(video), file: video.copy });
				wants.push(soon(video));
			}
		};
		const changed = changing && this.planAlone(changing.alone, changing.frame);
		if (changed) once(changed, changing.alone.range);
		if (there && !playing)
			for (const v of this.views.values()) {
				const p = v.sent === 'done' ? null : this.planView(v);
				if (p && typeof p !== 'string') once(p.rec, p.range);
			}
		wants.push(...open.values());
		const key = JSON.stringify(wants.map((w) => [w.file, w.times[0], w.times.at(-1), w.single]));
		if (key !== this.wantKey) {
			this.wantKey = key;
			const spans = new Map<string, [number, number][]>();
			for (const w of wants) {
				const list = spans.get(w.file) ?? [];
				list.push([w.times[0]! - 100_000, w.times.at(-1)! + 100_000]);
				spans.set(w.file, list);
			}
			this.frames.protect((f) => !!spans.get(f.file)?.some(([a, b]) => f.ts >= a && f.ts <= b));
			this.pool.want(wants);
		}
		if (this.range!.tables.data.reduce((n, d) => n + d.bytes.length, 0) > TABLES) this.prepare();
		if (more || playing || still || changing) return more;
		if (this.probe(t0)) return true;
		this.pool.warm(this.unopened);
		return false;
	}

	/** Idle: looks for frames that cannot be drawn before they are reached. */
	private probe(t0: number): boolean {
		while (performance.now() - t0 < 2 * SPARE_MS) {
			// (looking asks for the pictures: a seek is not to wait behind those of the whole sequence)
			if (this.drawings.waiting) return false;
			const p = this.refusals!.next();
			if (!p) return false;
			if (p.frame >= this.doc!.durationFrames || p.frame < 0) continue;
			const rec = this.plan(p.frame);
			if (!rec) {
				// Asked again when what it waits for is here.
				this.refusals!.again(p);
				return false;
			}
			this.refusals!.learn(p.frame, rec, p);
			this.check(p.frame, rec);
		}
		return true;
	}

	// --- reading back -----------------------------------------------------------------------------------------------

	read(what: ReadRequest): ReadReply {
		const { doc, shown } = this;
		if (!doc || !this.range || shown === null || this.refusals!.at(shown)) return null;
		if (what.kind === 'frame') {
			const rec = this.planned.get(shown);
			if (!rec || !this.exact) return null;
			const tex = this.render(this.state!, rec, 'none');
			return tex ? this.display.read(tex, what.max, null, hasNoBackground(doc)) : null;
		}
		const clips = clipsAt(doc, shown);
		const asked = clips.find((c) => c.clipId === what.clipId);
		if (what.kind === 'layer') {
			const tex = asked ? this.alone(asked, shown, 'whole') : null;
			return tex ? this.display.read(tex, what.max) : null;
		}
		for (const c of asked ? [asked, ...clips.filter((o) => o !== asked)] : clips) {
			const tex = this.alone(c, shown, 'placed');
			const px = tex ? this.display.block(tex, what, doc.settings) : null;
			if (px?.data.some((v, i) => i % 4 === 3 && v > 0)) return px;
		}
		return null;
	}

	private prepareAlone(clip: RenderVisualClip, how: Solo): Alone {
		// What only a look at pixels asks for keeps its own opacity; a view stands on the background like the frame.
		const alone = soloDoc(this.doc!, clip, how);
		const range = this.rangeOf(alone, how !== 'as-is' || hasNoBackground(alone));
		return { key: `${clip.clipId} ${how}`, range, state: new RangeState(range.tables), record: null };
	}

	/** The plan of a clip alone; null = something is not measured yet. */
	private planAlone(a: Alone, frame: number): FrameRecord | null {
		try {
			const rec = a.range.frame(frame);
			if (!rec.same) a.record = rec;
		} catch (e) {
			a.record = null;
			if (e instanceof NotReady) return null;
			throw e;
		}
		return a.record;
	}

	/** One clip's picture; null while something of it is missing. */
	private alone(clip: RenderVisualClip, frame: number, how: Solo): Tex | null {
		if (this.solo?.key !== `${clip.clipId} ${how}`) {
			if (this.solo) this.x.close(this.solo.state);
			this.solo = this.prepareAlone(clip, how);
		}
		const { range, state } = this.solo;
		const rec = this.planAlone(this.solo, frame);
		if (!rec || rec.unsupported.length || this.pictures(rec, 'near', range) === 'missing') return null;
		return this.render(state, rec, 'near', range);
	}

	// --- other pictures of the document -----------------------------------------------------------------------------

	setView(id: number, want: ViewRequest | null): void {
		const v = this.views.get(id);
		if (v) this.reset(v);
		if (!want) this.views.delete(id);
		else if (v) v.want = want;
		else this.views.set(id, { want, alone: null, sent: 'nothing' });
		this.wantKey = '';
		this.wake();
	}

	private reset(v: View): void {
		if (v.alone) this.x.close(v.alone.state);
		v.alone = null;
		v.sent = 'nothing';
	}

	/** The plan of a view and what it is planned with; a text = why the page has to draw it. */
	private planView(v: View): { rec: FrameRecord; range: PreparedRange; state: RangeState } | string | null {
		const { frame, clipId } = v.want;
		let from = { range: this.range!, state: this.state! };
		let rec: FrameRecord | null;
		if (clipId === null) {
			rec = this.plan(frame);
			const why = this.refusals!.at(frame);
			if (why) return why.reason;
		} else {
			const clip = this.doc!.videoTracks.flatMap((t) => t.clips).find((c) => c.clipId === clipId);
			if (!clip) return 'the clip is not in the sequence';
			v.alone ??= this.prepareAlone(clip, 'as-is');
			from = v.alone;
			rec = this.planAlone(v.alone, frame);
		}
		if (!rec) return null;
		const { sources } = from.range.tables;
		const why =
			rec.unsupported[0]?.feature ??
			rec.sources.map((use) => this.failure(sources[use.source]!, use, from.range)).find(Boolean);
		return why ?? { rec, ...from };
	}

	/** Draws and sends a view as far as its pictures are there. */
	private look(id: number, v: View): void {
		const p = this.planView(v);
		if (p === null) return;
		if (typeof p === 'string') {
			v.sent = 'done';
			this.host.post({ type: 'view', id, reply: { refused: p } });
			return;
		}
		const { rec, range, state } = p;
		const there = this.pictures(rec, 'copy', range);
		if (there === 'missing' || (there === 'close' && v.sent === 'stand-in')) return;
		const exact = there === 'ready';
		const tex = this.render(state, rec, 'copy', range);
		const picture = tex
			? this.display.read(tex, v.want.max, this.view.display, hasNoBackground(this.doc!))
			: { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, hasNoBackground(this.doc!) ? 0 : 255]) };
		v.sent = exact ? 'done' : 'stand-in';
		this.host.post({ type: 'view', id, reply: { picture, exact } }, [picture.data.buffer]);
	}
}
