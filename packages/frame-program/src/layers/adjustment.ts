// crop-order: what the crops of an adjustment layer do to its chain and to the region it replaces.
import { type CropInsets, defaultEffectRegistry, type ResolvedEffect, stackCrops } from '@jasper/project';

const CROP = 'jasper.crop';

/** Effects that commute with a crop on an adjustment layer (pointwise colour, flips, other crops, the layer map). */
function commutesWithCrop(fx: ResolvedEffect): boolean {
	if (
		fx.effectId === CROP ||
		fx.effectId === 'jasper.flip-horizontal' ||
		fx.effectId === 'jasper.flip-vertical'
	)
		return true;
	if (fx.effectId === 'jasper.corner-pin') return true;
	const spec = defaultEffectRegistry.get(fx.effectId, fx.effectVersion);
	return spec?.appliesTo !== 'video' || (!!spec.color && !spec.gpu);
}

/**
 * crop-order: the effects an adjustment layer's canvas chain runs: its stack without crops (the `mix` region applies
 * them), except that a crop placed before an effect that mixes pixels stays at its place as a hard cut (feather 0,
 * id suffixed so it never takes the feathered path: the feather is the region's).
 */
export function adjustmentChainEffects(effects: readonly ResolvedEffect[]): ResolvedEffect[] {
	const out: ResolvedEffect[] = [];
	effects.forEach((fx, i) => {
		if (fx.effectId !== CROP) {
			out.push(fx);
			return;
		}
		if (!fx.enabled) return;
		if (effects.slice(i + 1).some((e) => e.enabled && !commutesWithCrop(e)))
			out.push({ ...fx, id: `${fx.id}:cut`, params: { ...fx.params, feather: 0 } });
	});
	return out;
}

/**
 * crop-order: the region an adjustment layer replaces — the intersection of its hard crops' windows and the
 * feathered crops' windows with their Edge Feather (each window mirrored by the flips after its crop).
 */
export function adjustmentCropRegion(effects: readonly ResolvedEffect[]): {
	insets: CropInsets | null;
	feather: { insets: CropInsets; feather: number }[];
} {
	let insets: CropInsets | null = null;
	const feather: { insets: CropInsets; feather: number }[] = [];
	for (const c of stackCrops(effects)) {
		if (c.feather > 0) feather.push({ insets: c.insets, feather: c.feather });
		else insets = insets ? (insets.map((v, i) => Math.max(v, c.insets[i]!)) as CropInsets) : c.insets;
	}
	return { insets, feather };
}
