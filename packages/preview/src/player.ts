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
import { BakePlans, NotMeasured } from './bake-plan.ts';
import { PictureClock } from './clock.ts';
import { type CachedFrame, type Choice, FrameCache } from './decode/frames.ts';
import { DecodePool, type Want } from './decode/pool.ts';
import { Uploader } from './decode/upload.ts';
import { SnapshotReceiver } from './delta.ts';
import { Display } from './gl/display.ts';
import { Executor, RangeState } from './gl/executor.ts';
import type { Tex } from './gl/textures.ts';
import { Drawings, type Fetch, Stills } from './pictures.ts';
import type { FromWorker, PreviewStats, ReadReply, ReadRequest, ToWorker, ViewOptions } from './protocol.ts';
import { Refusals, type Verdicts } from './refusals.ts';

const FLICKS_PER_US = 705.6;
/** Frames decoded ahead while playing, and while standing still. */
const AHEAD = 40;
/** Milliseconds of one turn spent on work that is not due yet. */
const SPARE_MS = 4;
/** Planned frames kept. */
const PLANS = 600;
/** Table bytes after which a range is prepared anew (tables only grow). */
const TABLES = 64 * 1024 * 1024;
/** While scrubbing, a decoded picture this near stands in for the right one (µs). */
const STAND_IN = 1_500_000;
const PICTURE_BYTES = 256 * 1024 * 1024;

type VideoUse = { file: string; time: number; pick: Choice };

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
	private readonly plans: BakePlans;
	private readonly receiver = new SnapshotReceiver();

	private doc: RenderSnapshot | null = null;
	private facts: Record<string, VideoFacts> = {};
	private view: ViewOptions = { scale: 1, proxies: false, display: null };
	private range: PreparedRange | null = null;
	private state: RangeState | null = null;
	private planned = new Map<number, FrameRecord>();
	private lastRecord: FrameRecord | null = null;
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
	private wantKey = '';
	private frameRequest = 0;
	private waiting = false;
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
		this.plans = new BakePlans(this.drawings.measure, {
			ready: () => this.wake(),
			error: (message) => host.post({ type: 'problem', message }),
		});
	}

	// --- what the page says -----------------------------------------------------------------------------------------

	private round = 0;

	async setDoc({ delta, facts, held, left, view }: Extract<ToWorker, { type: 'doc' }>): Promise<void> {
		const raw = this.receiver.apply(delta);
		if (facts) this.facts = facts;
		if (facts || 'media' in delta.fields) this.verdicts = new WeakMap();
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
		for (const m of this.media.values()) if (m.kind === 'video') files.add(this.fileOf(m));
		this.pool.retain(files);
		this.refusals = new Refusals(doc, this.verdicts, held, this.target);
		for (const s of left) this.refusals.add(s.start, s.end, s.reason);
		this.tell();
		void this.plans.prepare(doc, this.target);
		this.shown = null;
		this.wake();
	}

	private prepare(): void {
		if (this.state) this.x.close(this.state);
		this.range = prepareRange(this.doc!, {
			scale: this.view.scale,
			facts: (id) => this.facts[id] ?? null,
			bakes: this.plans.planner,
		});
		this.state = new RangeState(this.range.tables);
		this.planned = new Map();
		this.lastRecord = null;
		this.wantKey = '';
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
			this.pool.keepBefore = 0;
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
		return { file: this.fileOf(m), time: Math.round(use.time / FLICKS_PER_US), pick: use.pick };
	}

	/** The texture of a source; `near`: any picture close to the right one will do. */
	private picture(def: SourceDef, use: SourceUse, near = false): Tex | null {
		if (def.kind === 'baked') return this.drawings.get(this.range!.tables.bakes[def.bake]!, use.index);
		if (def.kind === 'image') {
			const m = this.media.get(def.mediaId);
			return m ? this.stills.get(m.url) : null;
		}
		const v = this.videoUse(def, use);
		if (!v || def.kind !== 'video') return null;
		const f: CachedFrame | null =
			this.frames.find(v.file, v.time, v.pick) ?? (near ? this.frames.near(v.file, v.time, STAND_IN) : null);
		return f ? this.frames.picture(f, def.color, def.rotation) : null;
	}

	/** Why a source will never come: the frame is left to the browser. */
	private failure(def: SourceDef, use: SourceUse): string | null {
		if (def.kind === 'baked') return this.drawings.error(this.range!.tables.bakes[def.bake]!, use.index);
		if (def.kind === 'image') return this.stills.error(this.media.get(def.mediaId)?.url ?? '');
		if (def.kind !== 'video') return null;
		if (def.alpha !== 'none' || def.invertAlpha) return 'video with transparency';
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
			if (e instanceof NotMeasured) return null;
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
		this.stills.tidy();
		this.drawings.tidy();
		this.tell();
		if (playing || more) this.wake();
	};

	private show(playing: boolean): void {
		const frame = this.target;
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
		const { sources } = this.range!.tables;
		let ready = true;
		let close = true;
		for (const use of rec.sources) {
			const def = sources[use.source]!;
			if (def.kind === 'solid' || def.kind === 'texels' || def.kind === 'lut3d') continue;
			if (this.picture(def, use)) continue;
			ready = false;
			if (!this.moving || !this.picture(def, use, true)) close = false;
		}
		if (!ready && !close) {
			this.late(playing);
			return;
		}
		this.draw(rec, !ready);
		if (this.shown !== frame && playing) {
			this.counts.shown++;
			if (this.shown !== null && frame > this.shown + 1) this.counts.late += frame - this.shown - 1;
		}
		this.shown = frame;
		this.exact = ready;
		this.setWaiting(false);
		this.host.post({ type: 'shown', frame, exact: ready });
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

	private draw(rec: FrameRecord, near: boolean): void {
		const tex = this.x.draw(this.state!, rec, { get: (def, use) => this.picture(def, use, near) });
		const { width, height } = this.range!.header;
		this.display.show(this.canvas, tex, { width, height, lut: this.view.display });
	}

	/** Prepares what comes next. True when there is more to do soon. */
	private ahead(t0: number): boolean {
		const { doc } = this;
		if (!doc || !this.range) return false;
		const playing = this.clock?.running ?? false;
		const end = doc.durationFrames;
		const still = !playing && !this.exact;
		// The picture on screen first: look ahead only when it is there.
		const count = still ? 0 : this.moving ? 8 : AHEAD;
		const open = new Map<string, Want>();
		const wants: Want[] = [];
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
					if (def.kind === 'baked' || def.kind === 'image') this.picture(def, use);
					continue;
				}
				const w = open.get(v.file);
				const last = w?.times.at(-1);
				if (w && last !== undefined && v.time >= last && v.time - last < 250_000) {
					if (v.time > last) w.times.push(v.time);
				} else {
					if (w) wants.push(w);
					open.set(v.file, {
						file: v.file,
						times: [v.time],
						pick: v.pick,
						due: i,
						...(still ? { single: !this.moving } : {}),
					});
				}
			}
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
		if (more || playing || still) return more;
		return this.probe(t0);
	}

	/** Idle: looks for frames that cannot be drawn before they are reached. */
	private probe(t0: number): boolean {
		while (performance.now() - t0 < 2 * SPARE_MS) {
			const p = this.refusals!.next();
			if (!p) return false;
			if (p.frame >= this.doc!.durationFrames || p.frame < 0) continue;
			const rec = this.plan(p.frame);
			if (!rec) continue;
			this.refusals!.learn(p.frame, rec, p);
			this.check(p.frame, rec);
		}
		return true;
	}

	// --- reading back -----------------------------------------------------------------------------------------------

	read(what: ReadRequest): ReadReply {
		if (!this.doc || !this.range || this.shown === null || !this.exact) return null;
		const rec = this.planned.get(this.shown);
		if (!rec || this.refusals!.at(this.shown)) return null;
		if (what.kind === 'frame') {
			const tex = this.x.draw(this.state!, rec, { get: (def, use) => this.picture(def, use) });
			return tex ? this.display.read(tex, what.max) : null;
		}
		return null;
	}
}
