// The name of a picture: everything that decides its pixels and nothing else. Two clips with the same text in the same
// style share one picture, and moving, fading or grading a clip does not make a new one.
import { canonicalJson, hash128 } from '@jasper/project';
import type { RasterFrame, RasterPayload } from './payload.ts';
import { type Box4, filesOf, type Scene } from './scene.ts';

/** Bump together with `native/raster/src/lib.rs` when any picture may change. */
export const RASTER_VERSION = 2;

/** The part of a `BakeRequest` that names its pictures. */
export type RasterRequest = {
	width: number;
	height: number;
	rect: Box4;
	scale: number;
	frames: null | RasterFrame[];
	payload: RasterPayload;
};

/** Every file a payload's pictures may use. */
export function payloadFiles(p: RasterPayload): string[] {
	if (p.kind === 'still') return filesOf(p.scene);
	if (p.kind === 'frames') return [...new Set(p.scenes.flatMap(filesOf))];
	return p.kind === 'lottie' ? [p.file] : 'fonts' in p ? p.fonts : [];
}

export type FileId = (name: string) => string | null;

/** `file`: what is in a file, so a replaced one makes new pictures. */
export function rasterKey(r: RasterRequest, file: FileId): string {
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
			payloadFiles(p).map(file),
		]),
	);
}

/** The name of one picture alone: a drawn scene. Frames of an animation that look the same share it. */
export function sceneKey(r: Omit<RasterRequest, 'frames' | 'payload'>, scene: Scene, file: FileId): string {
	return hash128(
		canonicalJson([
			'scene',
			RASTER_VERSION,
			r.width,
			r.height,
			r.rect,
			r.scale,
			scene,
			filesOf(scene).map(file),
		]),
	);
}
