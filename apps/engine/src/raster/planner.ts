// What the rasteriser is asked for: the baked pictures of a snapshot's texts, captions and shapes, planned with sizes
// measured before. Without a process of its own, so that planning threads can use it too.
import type { BakePlanner, BakeRequest } from '@jasper/frame-program';
import type { RenderSnapshot, RenderVisualClip } from '@jasper/project';
import {
	type FileId,
	isDrawnMedia,
	payloadFiles,
	type RasterFrame,
	type RasterPayload,
	type RasterPicture,
	type RasterRefused,
	rasterKey,
	type Scene,
	sceneKey,
	scenesOf,
} from '@jasper/raster';
import type { FontFiles } from './process.ts';

/** One request of an animated clip as pictures: frame `i` shows `pictures[at[i]]`. */
export type Expanded = { pictures: { key: string; scene: Scene }[]; at: number[] };
export type BakedScenes = Pick<BakeRequest, 'width' | 'height' | 'rect' | 'scale' | 'frames' | 'payload'>;

/** A planner of baked pictures that has measured every text of a snapshot. */
export type RasterPlanner = BakePlanner & {
	/** What the rasteriser does not draw, by clip: another producer has to. */
	refused: ReadonlyMap<string, RasterRefused>;
	/** Fonts of this computer that draw letters the document's fonts lack, by clip: elsewhere they look different. */
	installed: ReadonlyMap<string, readonly string[]>;
	/** Files of every font the pictures use. */
	fonts: FontFiles;
};

type Host = {
	picture(clip: RenderVisualClip, doc: RenderSnapshot): Promise<RasterPicture | RasterRefused>;
	fonts: { load(names: Iterable<string>): Promise<FontFiles>; id: FileId };
};

/** Clips of a snapshot and of the sequences nested in it. */
export function* clipsOf(doc: RenderSnapshot): Generator<{ clip: RenderVisualClip; doc: RenderSnapshot }> {
	for (const t of [...doc.videoTracks, ...(doc.matteTracks ?? [])])
		for (const clip of t.clips) {
			yield { clip, doc };
			if ('nest' in clip.source) yield* clipsOf(clip.source.nest.snapshot);
		}
}

/** Measures the texts, captions and shapes of a snapshot. The planner answers at once from then on. */
export async function planRaster(doc: RenderSnapshot, host: Host): Promise<RasterPlanner> {
	const found = new Map<RenderVisualClip, RasterPicture | RasterRefused>();
	const refused = new Map<string, RasterRefused>();
	const installed = new Map<string, readonly string[]>();
	await Promise.all(
		[...clipsOf(doc)].map(async ({ clip, doc }) => {
			const s = clip.source;
			const drawn = 'mediaId' in s && isDrawnMedia(doc.media[s.mediaId]);
			if (!('text' in s || 'captions' in s || 'shape' in s || drawn)) return;
			const p = await host.picture(clip, doc);
			found.set(clip, p);
			if ('refused' in p) refused.set(clip.clipId, p);
			else if (p.payload.installed) installed.set(clip.clipId, p.payload.installed);
		}),
	);
	const names = new Set<string>();
	for (const p of found.values()) if ('payload' in p) for (const f of payloadFiles(p.payload)) names.add(f);
	const fonts = await host.fonts.load(names);
	return {
		refused,
		installed,
		fonts,
		picture(clip) {
			const p = found.get(clip);
			if (!p) return { refused: `${clip.kind} clips are not drawn by the rasteriser` };
			return 'refused' in p ? { refused: `${p.refused}: ${p.detail}` } : p;
		},
		key: (r) => rasterKey({ ...r, payload: r.payload as RasterPayload }, host.fonts.id),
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

/** The scenes of a baked request with the names their pictures are stored under. */
export function expandBake(r: BakedScenes, font: FileId): Expanded {
	const { scenes, at } = scenesOf(r.payload as RasterPayload, r.frames, r.scale);
	return { pictures: scenes.map((scene) => ({ scene, key: sceneKey(r, scene, font) })), at };
}
