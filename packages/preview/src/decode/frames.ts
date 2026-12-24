// Decoded frames of the project's videos, as planes on the GPU, within a budget of bytes. Times are microseconds from the
// first picture of the file.

import type { VideoColor } from '@jasper/frame-program';
import type { Executor } from '../gl/executor.ts';
import type { Tex } from '../gl/textures.ts';
import { type Opacity, type Planes, toRgb } from '../gl/yuv.ts';

/** How a picture is chosen: see `SourceUse`. */
export type Choice = 'nearest' | 'at';

export type CachedFrame = {
	file: string;
	ts: number;
	/** Until the next picture. */
	dur: number;
	/** `dur` was measured from the next picture, not taken from the container. */
	exact: boolean;
	last: boolean;
	planes: Planes;
	used: number;
};

/** Timestamps closer than this are the same picture (containers round). */
const GAP = 2;

type Timed = Pick<CachedFrame, 'ts' | 'dur' | 'exact' | 'last'>;

/** The frames of one file in presentation order. */
class Strip {
	readonly list: CachedFrame[] = [];

	/** The number of frames at or before `ts`. */
	after(ts: number): number {
		let [lo, hi] = [0, this.list.length];
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (this.list[mid]!.ts <= ts) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	}
}

/** The frame a use asks for among neighbours in order, or null when the right one may be missing. */
export function choose<F extends Timed>(
	list: readonly F[],
	after: number,
	time: number,
	pick: Choice,
): F | null {
	const a = list[after - 1];
	const b = list[after];
	if (!a) {
		// Before the first picture of the file: the first picture.
		return b && b.ts <= GAP ? b : b && pick === 'nearest' && b.ts - time < b.dur / 2 ? b : null;
	}
	if (pick === 'at') return (a.exact && time < a.ts + a.dur) || a.last ? a : null;
	const past = time - a.ts;
	if (past <= a.dur / 2 || a.last) return a;
	return b && b.ts - time <= past && b.ts - time <= a.dur / 2 + GAP ? b : null;
}

export class FrameCache {
	private readonly strips = new Map<string, Strip>();
	bytes = 0;
	private clock = 0;
	private wanted: (f: CachedFrame) => boolean = () => false;
	/** RGB copies, few: a frame is drawn once or twice. */
	private readonly rgb = new Map<string, { of: Planes; tex: Tex }>();

	constructor(
		private readonly x: Executor,
		private readonly budget: number,
		private readonly copies = 8,
	) {}

	get size(): number {
		let n = 0;
		for (const s of this.strips.values()) n += s.list.length;
		return n;
	}

	find(file: string, time: number, pick: Choice): CachedFrame | null {
		const s = this.strips.get(file);
		const f = s ? choose(s.list, s.after(time), time, pick) : null;
		if (f) f.used = ++this.clock;
		return f;
	}

	/** The cached frame of a file nearest to `time`, while the right one is on its way. */
	near(file: string, time: number, reach: number): CachedFrame | null {
		const s = this.strips.get(file);
		if (!s) return null;
		const i = s.after(time);
		const [a, b] = [s.list[i - 1], s.list[i]];
		const best = !a ? b : !b ? a : time - a.ts <= b.ts - time ? a : b;
		if (!best || Math.abs(best.ts - time) > reach) return null;
		best.used = ++this.clock;
		return best;
	}

	has(file: string, ts: number): boolean {
		const s = this.strips.get(file);
		const f = s?.list[s.after(ts + GAP) - 1];
		return !!f && f.ts >= ts - GAP;
	}

	/** Frames `keep` names stay when room is made. */
	protect(keep: (f: CachedFrame) => boolean): void {
		this.wanted = keep;
	}

	/** The next picture after `ts` is at `next` (null: there is none). */
	settle(file: string, ts: number, next: number | null): void {
		const s = this.strips.get(file);
		const f = s?.list[s.after(ts + GAP) - 1];
		if (!f || Math.abs(f.ts - ts) > GAP) return;
		if (next === null) f.last = true;
		else f.dur = next - f.ts;
		f.exact = true;
	}

	add(f: Omit<CachedFrame, 'used' | 'exact' | 'last'>): void {
		let s = this.strips.get(f.file);
		if (!s) {
			s = new Strip();
			this.strips.set(f.file, s);
		}
		if (this.has(f.file, f.ts)) {
			this.release(f.planes);
			return;
		}
		s.list.splice(s.after(f.ts), 0, { ...f, used: ++this.clock, exact: false, last: false });
		this.bytes += f.planes.bytes;
		if (this.bytes > this.budget) this.trim();
	}

	/** Frees the frames used longest ago, a tenth of the budget at a time. */
	private trim(): void {
		const all = [...this.strips.values()].flatMap((s) => s.list.filter((f) => !this.wanted(f)));
		all.sort((a, b) => a.used - b.used);
		const goal = this.budget * 0.9;
		for (const f of all) {
			if (this.bytes <= goal) break;
			this.drop(f);
		}
	}

	private drop(f: CachedFrame): void {
		const { list } = this.strips.get(f.file)!;
		list.splice(list.indexOf(f), 1);
		this.bytes -= f.planes.bytes;
		this.release(f.planes);
	}

	private release(p: Planes): void {
		for (const [key, c] of this.rgb)
			if (c.of === p) {
				this.rgb.delete(key);
				this.x.textures.give(c.tex);
			}
		for (const t of [p.luma, p.chroma, p.alpha]) if (t) this.x.textures.give(t);
	}

	/** Forgets a file (its content changed or it is no longer in the project). */
	forget(file: string): void {
		for (const f of [...(this.strips.get(file)?.list ?? [])]) this.drop(f);
		this.strips.delete(file);
	}

	files(): string[] {
		return [...this.strips.keys()];
	}

	/** The upright RGB picture of a frame. */
	picture(f: CachedFrame, color: VideoColor, rotation: 0 | 90 | 180 | 270, opacity: Opacity): Tex {
		const mode = f.planes.alpha ? `${opacity.alpha}:${opacity.invert}` : '';
		const key = `${f.ts}:${rotation}:${mode}:${JSON.stringify(color)}:${f.file}`;
		let c = this.rgb.get(key);
		if (c) this.rgb.delete(key);
		else c = { of: f.planes, tex: toRgb(this.x, f.planes, color, rotation, opacity) };
		this.rgb.set(key, c);
		return c.tex;
	}

	/** Drops RGB copies beyond a few: called when nothing being drawn reads them. */
	tidy(): void {
		for (const [key, c] of this.rgb) {
			if (this.rgb.size <= this.copies) break;
			this.rgb.delete(key);
			this.x.textures.give(c.tex);
		}
	}
}
