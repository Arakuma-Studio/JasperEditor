// The packed geometry of a layer's masks, cached by content (the data texture of `MASK_FRAGMENT_SHADER`).
import { boxToCanvas, type MaskPack, packMasks, prepareMasks, type ResolvedMask } from '@jasper/project';

export type FxMaskGeometry = {
	masks: readonly ResolvedMask[];
	/** The layer box inside the chain canvas (canvas px). */
	box: { x: number; y: number; w: number; h: number };
	/** Canvas px per layer px. */
	pxScale: number;
};

const PACK_CACHE_LIMIT = 32;

const packCache = new Map<string, MaskPack | null>();

/** Identity of a mask geometry on a canvas (the descriptor key and the pack cache key). */
export function maskGeometryKey(g: FxMaskGeometry, width: number, height: number): string {
	return `${width}x${height}|${g.box.x},${g.box.y},${g.box.w},${g.box.h}|${g.pxScale}|${JSON.stringify(g.masks)}`;
}

/** The packed masks of a geometry on a `width × height` canvas (null: no active mask), cached. */
export function packedMasks(
	g: FxMaskGeometry,
	width: number,
	height: number,
): { pack: MaskPack | null; key: string } {
	const key = maskGeometryKey(g, width, height);
	if (packCache.has(key)) {
		const v = packCache.get(key)!;
		packCache.delete(key);
		packCache.set(key, v);
		return { pack: v, key };
	}
	const pack = packMasks(prepareMasks(g.masks, boxToCanvas(g.box), g.pxScale), width, height);
	packCache.set(key, pack);
	while (packCache.size > PACK_CACHE_LIMIT) packCache.delete(packCache.keys().next().value!);
	return { pack, key };
}
