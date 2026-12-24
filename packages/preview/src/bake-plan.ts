// What the planner asks about texts, captions and shapes, answered at once from sizes measured before.
import type { BakePicture, BakePlanner } from '@jasper/frame-program';
import type { RenderSnapshot, RenderVisualClip } from '@jasper/project';
import {
	type MeasureScene,
	type RasterFrame,
	type RasterPayload,
	type RasterPicture,
	type RasterRefused,
	type RasterRequest,
	rasterKey,
	rasterPicture,
	scenesOf,
} from '@jasper/raster';

/** Thrown while a text's size is on its way: the frame is planned again when it is here. */
export class NotMeasured extends Error {}

type Known = RasterPicture | RasterRefused;
const drawn = (c: RenderVisualClip) => 'text' in c.source || 'captions' in c.source || 'shape' in c.source;

/** Clips the rasteriser draws, with those of nested sequences; `span` = frames of the outer sequence they may show in. */
function* clipsOf(
	doc: RenderSnapshot,
	span?: [number, number],
): Generator<{ clip: RenderVisualClip; doc: RenderSnapshot; span: [number, number] }> {
	for (const t of [...doc.videoTracks, ...(doc.matteTracks ?? [])])
		for (const clip of t.clips) {
			const at: [number, number] = span ?? [
				clip.start - (clip.headHandle ?? 0),
				clip.start + clip.duration + (clip.tailHandle ?? 0),
			];
			if (drawn(clip)) yield { clip, doc, span: at };
			if ('nest' in clip.source) yield* clipsOf(clip.source.nest.snapshot, at);
		}
}

export class BakePlans {
	/** By clip object: an edit makes a new one, and clips it does not touch keep theirs. */
	private readonly known = new WeakMap<RenderVisualClip, Known>();
	private round = 0;

	constructor(
		private readonly measure: MeasureScene,
		private readonly on: { ready(): void; error(message: string): void },
	) {}

	/** Measures what a new snapshot added, the clips around `frame` first. */
	async prepare(doc: RenderSnapshot, frame: number): Promise<void> {
		const round = ++this.round;
		const away = ([a, b]: [number, number]) => (frame < a ? a - frame : frame >= b ? frame - b + 1 : 0);
		const list = [...clipsOf(doc)].filter((c) => !this.known.has(c.clip));
		list.sort((a, b) => away(a.span) - away(b.span));
		// A few at first so that the frame on screen waits for little.
		for (let i = 0, n = 32; i < list.length && round === this.round; i += n, n = 512) {
			const part = list.slice(i, i + n);
			try {
				await Promise.all(
					part.map(async ({ clip, doc: d }) => {
						const p = await rasterPicture(clip, {
							fonts: d.fonts,
							fps: d.settings.fps,
							measure: this.measure,
						});
						this.known.set(clip, p);
					}),
				);
			} catch (e) {
				const detail = String((e as Error)?.message ?? e);
				for (const { clip } of part)
					if (!this.known.has(clip)) this.known.set(clip, { refused: 'raster', detail });
				this.on.error(detail);
			}
			this.on.ready();
		}
	}

	readonly planner: BakePlanner = {
		picture: (clip): BakePicture | { refused: string } => {
			if (!drawn(clip)) return { refused: 'drawn by the browser' };
			const p = this.known.get(clip);
			if (!p) throw new NotMeasured(clip.clipId);
			return 'refused' in p ? { refused: `${p.refused}: ${p.detail}` } : p;
		},
		// Font names stand for the files: the memory is emptied when the fonts change.
		key: (r) => rasterKey(r as RasterRequest, (name) => name),
		distinct(payload, frames) {
			const { at } = scenesOf(payload as RasterPayload, frames as RasterFrame[], 1);
			const first = new Map<number, number>();
			return at.map((s, i) => {
				if (!first.has(s)) first.set(s, i);
				return first.get(s)!;
			});
		},
	};
}
