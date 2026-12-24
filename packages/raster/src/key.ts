// The name of a picture: everything that decides its pixels and nothing else. Two clips with the same text in the same
// style share one picture, and moving, fading or grading a clip does not make a new one.
import type { BakeRequest } from '@jasper/frame-program';
import { canonicalJson, hash128 } from '@jasper/project';
import type { RasterPayload } from './payload.ts';

/** Bump together with `native/raster/src/lib.rs` when any picture may change. */
export const RASTER_VERSION = 1;

export type RasterRequest = Omit<BakeRequest, 'payload'> & { payload: RasterPayload };

export function rasterKey(req: Omit<BakeRequest, 'key' | 'clipId'>): string {
	return hash128(
		canonicalJson([RASTER_VERSION, req.width, req.height, req.rect, req.scale, req.frames, req.payload]),
	);
}
