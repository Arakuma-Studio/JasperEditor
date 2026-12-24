// Which stretches of a sequence the engine cannot draw. Most follow from what a clip is, so one frame of each kind of clip
// is planned ahead of time; what only shows at a certain frame is added when that frame is planned. A verdict stays with
// the clip object: an edit elsewhere neither forgets it nor asks again.
import type { FrameRecord } from '@jasper/frame-program';
import type { RenderSnapshot, RenderTransition, RenderVisualClip } from '@jasper/project';
import type { Refused } from './protocol.ts';

type Item = RenderVisualClip | RenderTransition;
/** Null = nothing against it. */
export type Verdicts = WeakMap<Item, string | null>;

const headOf = (x: Item) => ('headHandle' in x ? (x.headHandle ?? 0) : 0);
const tailOf = (x: Item) => ('tailHandle' in x ? (x.tailHandle ?? 0) : 0);

/** What decides whether a clip can be drawn, as far as it can be told without planning it. */
function kindOf(x: Item): string {
	if (!('source' in x)) return `transition|${x.effectId}`;
	const s = x.source;
	const own =
		'mediaId' in s
			? s.mediaId
			: // What a text, a shape, a page or a nest needs differs from one to the next.
				'text' in s || 'shape' in s || 'captions' in s || 'nest' in s || 'composition' in s
				? x.clipId
				: '';
	return [
		x.kind,
		own,
		!!x.threeD,
		x.blendMode,
		x.retime?.interpolation ?? '',
		!!x.masks?.length,
		...x.effects.filter((e) => e.enabled).map((e) => e.effectId),
	].join('|');
}

export type Probe = { frame: number; items: Item[] };

export class Refusals {
	private readonly spans = new Map<string, Refused>();
	private readonly owner = new Map<string, RenderVisualClip>();
	private readonly transitions: RenderTransition[] = [];
	private readonly probes: Probe[];

	constructor(
		doc: RenderSnapshot,
		private readonly verdicts: Verdicts,
		held: Record<string, string>,
		near: number,
	) {
		const walk = (d: RenderSnapshot, outer: RenderVisualClip | null) => {
			for (const t of [...d.videoTracks, ...(d.matteTracks ?? [])])
				for (const c of t.clips) {
					this.owner.set(c.clipId, outer ?? c);
					if ('nest' in c.source) walk(c.source.nest.snapshot, outer ?? c);
				}
		};
		walk(doc, null);
		const kinds = new Map<string, Probe>();
		const middle = (x: Item) => x.start + (x.duration >> 1);
		for (const t of doc.videoTracks) {
			for (const x of [...t.clips, ...(t.transitions ?? [])]) {
				if (!('source' in x)) this.transitions.push(x);
				const v = verdicts.get(x);
				if (v) this.span(x, v);
				if (v !== undefined) continue;
				const k = kindOf(x);
				const p = kinds.get(k);
				if (p) p.items.push(x);
				else kinds.set(k, { frame: middle(x), items: [x] });
			}
		}
		this.probes = [...kinds.values()].sort((a, b) => Math.abs(b.frame - near) - Math.abs(a.frame - near));
		for (const [clipId, reason] of Object.entries(held)) {
			const c = this.owner.get(clipId);
			if (c) this.span(c, reason);
		}
	}

	private span(x: Item, reason: string): void {
		this.add(x.start - headOf(x), x.start + x.duration + tailOf(x), reason);
	}

	add(start: number, end: number, reason: string): void {
		const key = `${start}:${end}`;
		if (!this.spans.has(key)) this.spans.set(key, { start, end, reason });
	}

	/** The next frame worth planning only to see whether it can be drawn; undefined = all were. */
	next(): Probe | undefined {
		return this.probes.pop();
	}

	again(p: Probe): void {
		this.probes.unshift(p);
	}

	/** A planned frame says what it cannot draw. */
	learn(frame: number, rec: FrameRecord, probe?: Probe): void {
		for (const r of rec.unsupported) {
			const x =
				(r.clipId ? this.owner.get(r.clipId) : undefined) ??
				this.transitions.find((t) => frame >= t.start && frame < t.start + t.duration);
			const reason = r.detail ? `${r.feature}: ${r.detail}` : r.feature;
			if (x) this.refuse(x, reason);
			else this.add(frame, frame + 1, reason);
		}
		if (!probe) return;
		const [first, ...rest] = probe.items;
		if (!this.verdicts.get(first!)) for (const x of probe.items) this.verdicts.set(x, null);
		// Clips of a kind that fails are looked at one by one.
		else for (const x of rest) this.probes.push({ frame: x.start + (x.duration >> 1), items: [x] });
	}

	/** A clip or a transition is left to the browser. */
	refuse(x: Item, reason: string): void {
		this.verdicts.set(x, reason);
		this.span(x, reason);
	}

	at(frame: number): Refused | null {
		for (const s of this.spans.values()) if (frame >= s.start && frame < s.end) return s;
		return null;
	}

	list(): Refused[] {
		return [...this.spans.values()].sort((a, b) => a.start - b.start || a.end - b.end);
	}
}
