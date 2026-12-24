// The name of a picture: everything that decides its pixels and nothing else. Two clips with the same text in the same
// style share one picture, and moving, fading or grading a clip does not make a new one.
import { canonicalJson, hash128 } from '@jasper/project';
import type { RasterFrame, RasterPayload } from './payload.ts';
import type { Box4, Scene } from './scene.ts';

/** Bump together with `native/raster/src/lib.rs` when any picture may change. */
export const RASTER_VERSION = 1;

/** The part of a `BakeRequest` that names its pictures. */
export type RasterRequest = {
	width: number;
	height: number;
	rect: Box4;
	scale: number;
	frames: null | RasterFrame[];
	payload: RasterPayload;
};

/** Every font file a payload's pictures may use. */
export function payloadFonts(p: RasterPayload): string[] {
	if (p.kind === 'still') return 'fonts' in p.scene ? p.scene.fonts : [];
	if (p.kind === 'frames') return [...new Set(p.scenes.flatMap((s) => ('fonts' in s ? s.fonts : [])))];
	return 'fonts' in p ? p.fonts : [];
}

export type FontId = (name: string) => string | null;

/** `font`: what is in a font file, so a replaced file makes new pictures. */
export function rasterKey(r: RasterRequest, font: FontId): string {
	const p = r.payload;
	return hash128(
		canonicalJson([
			RASTER_VERSION,
			r.width,
			r.height,
			r.rect,
			r.scale,
			r.frames,
			p,
			payloadFonts(p).map(font),
		]),
	);
}

/** The name of one picture alone: a drawn scene. Frames of an animation that look the same share it. */
export function sceneKey(r: Omit<RasterRequest, 'frames' | 'payload'>, scene: Scene, font: FontId): string {
	const names = 'fonts' in scene ? scene.fonts : [];
	return hash128(
		canonicalJson(['scene', RASTER_VERSION, r.width, r.height, r.rect, r.scale, scene, names.map(font)]),
	);
}
