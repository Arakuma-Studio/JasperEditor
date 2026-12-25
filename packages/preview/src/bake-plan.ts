// What the planner asks about texts, captions and shapes, answered at once from sizes measured before.
import type { BakePicture, BakePlanner } from '@jasper/frame-program';
import type { RenderSnapshot, RenderVisualClip } from '@jasper/project';
import {
	type MeasureScene,
	type RasterFrame,
	type RasterPayload,
	type RasterRequest,
	rasterKey,
	rasterPicture,
	scenesOf,
} from '@jasper/raster';
import { NotReady } from './assets.ts';
import { isPage, type Pages, showsPage } from './pages.ts';

type Known = BakePicture | { refused: string };
const drawn = (c: RenderVisualClip) => 'text' in c.source || 'captions' in c.source || 'shape' in c.source;

/** Clips the engine draws pictures of, with those of nested sequences; `span` = frames of the outer sequence they may show in. */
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
			if (drawn(clip) || isPage(clip)) yield { clip, doc, span: at };
			if ('nest' in clip.source) yield* clipsOf(clip.source.nest.snapshot, at);
		}
}

export class BakePlans {
	/** By clip object: an edit makes a new one, and clips it does not touch keep theirs. */
	private known = new WeakMap<RenderVisualClip, Known>();
	private round = 0;

	constructor(
		private readonly measure: MeasureScene,
		private readonly pages: Pages,
		private readonly on: { ready(): void; error(message: string): void },
	) {}

	/** More pages may have been captured. */
	pagesChanged(): void {
		this.pages.refresh();
		this.known = new WeakMap();
	}

	/** Measures what a new snapshot added, the clips around `frame` first. `aside`: of another document than the last. */
	async prepare(doc: RenderSnapshot, frame: number, aside = false): Promise<void> {
		const round = aside ? 0 : ++this.round;
		const { known } = this;
		const away = ([a, b]: [number, number]) => (frame < a ? a - frame : frame >= b ? frame - b + 1 : 0);
		const list = [...clipsOf(doc)].filter((c) => !known.has(c.clip));
		list.sort((a, b) => away(a.span) - away(b.span));
		// A few at first so that the frame on screen waits for little.
		for (let i = 0, n = 32; i < list.length && (aside || round === this.round); i += n, n = 512) {
			const part = list.slice(i, i + n);
			try {
				await Promise.all(
					part.map(async ({ clip, doc: d }) => {
						const { fps, width, height } = d.settings;
						if (isPage(clip)) {
							known.set(clip, await this.pages.picture(clip, d));
							return;
						}
						// (binding the snapshot's expressions has loaded their engine)
						const host = d.expressions && (await import('@jasper/expressions')).textSelectorExpressionHost;
						const p = await rasterPicture(clip, {
							fonts: d.fonts,
							fps,
							frame: { width, height },
							measure: this.measure,
							expressions: (id) => (host ? host(d.expressions!, id) : null),
						});
						known.set(clip, 'refused' in p ? { refused: `${p.refused}: ${p.detail}` } : p);
					}),
				);
			} catch (e) {
				const detail = String((e as Error)?.message ?? e);
				for (const { clip } of part) if (!known.has(clip)) known.set(clip, { refused: detail });
				this.on.error(detail);
			}
			this.on.ready();
		}
	}

	readonly planner: BakePlanner = {
		picture: (clip): BakePicture | { refused: string } => {
			if (!drawn(clip) && !isPage(clip)) return { refused: 'drawn by the browser' };
			const p = this.known.get(clip);
			if (!p) throw new NotReady(clip.clipId);
			return p;
		},
		// Font names stand for the files: the memory is emptied when the fonts change.
		key: (r) => (showsPage(r) ? this.pages.key(r) : rasterKey(r as RasterRequest, (name) => name)),
		distinct: (payload, frames) => {
			const shown = this.pages.distinct(payload, frames);
			if (shown) return shown;
			const { at } = scenesOf(payload as RasterPayload, frames as RasterFrame[], 1);
			const first = new Map<number, number>();
			return at.map((s, i) => {
				if (!first.has(s)) first.set(s, i);
				return first.get(s)!;
			});
		},
	};
}
