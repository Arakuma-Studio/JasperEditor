// three-d: the solid of a text / shape layer for Advanced 3D, from its delivered picture (extrude.ts traces the
// picture's alpha). Pictures are frame-sized canvases: only the bounding box of the drawn pixels is traced. Pictures
// arrive every frame, new versions of the same pixels when nothing moved, so a solid is keyed by what shapes it: a hash
// of the alpha and the Geometry Options. A frame that animates only the camera, lights or materials reuses the mesh,
// and the renderer its GPU buffers (spec 19 TL-070: geometry rebuilds are cached).
import { advanced3d } from '@jasper/frame-program';
import {
	invertMat3,
	type Mat3,
	type Mesh,
	type RenderVisualClip,
	type SolidGeometry,
	solidGeometryAt,
} from '@jasper/project';

type Entry = { key: string; mesh: Mesh | null };
/** Solids per clip: an animated title may come back to an earlier state, a scrub back and forth surely does. */
const PER_CLIP = 4;
const cache = new Map<string, Entry[]>();
let builds = 0;

/** How many solids were built (tests: a moving camera builds none). */
export const solidBuilds = (): number => builds;

/** Geometry Options at content time `t`, or null when the layer is not a solid. */
export function geometryAt(clip: Pick<RenderVisualClip, 'kind' | 'threeD'>, t: number): SolidGeometry | null {
	return solidGeometryAt(clip, t);
}

/** FNV-1a of the alpha bytes, with the bounds of the drawn pixels. */
function alphaHash(data: Uint8ClampedArray, width: number, height: number) {
	let h = 0x811c9dc5;
	const bounds = advanced3d.inkBounds(data, width, height, (a, x, y) => {
		h = Math.imul(h ^ a ^ (x * 31 + y), 0x01000193);
	});
	return { hash: h >>> 0, bounds };
}

/** The solid (layer px) of a layer's picture, or null when nothing is drawn. */
export function extrudedMesh(
	clipId: string,
	picture: { canvas: HTMLCanvasElement; version: number; width: number; height: number },
	layerToPicture: Mat3,
	g: SolidGeometry,
	outputScale = 1,
): Mesh | null {
	const ctx = picture.canvas.getContext('2d', { willReadFrequently: true });
	if (!ctx) return null;
	const { width, height } = picture;
	const data = ctx.getImageData(0, 0, width, height).data;
	const { hash, bounds } = alphaHash(data, width, height);
	const key = `${hash}|${width}x${height}|${layerToPicture.join(',')}|${outputScale}|${JSON.stringify(g)}`;
	const list = cache.get(clipId) ?? [];
	const hit = list.find((e) => e.key === key);
	if (hit) return hit.mesh;
	builds++;
	const inv = invertMat3(layerToPicture);
	const mesh = bounds && inv ? advanced3d.tracedSolid(data, width, bounds, inv, g, outputScale) : null;
	list.push({ key, mesh });
	if (list.length > PER_CLIP) list.shift();
	cache.delete(clipId);
	cache.set(clipId, list);
	if (cache.size > 256) cache.delete(cache.keys().next().value!);
	return mesh;
}
