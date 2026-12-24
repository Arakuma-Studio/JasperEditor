// Extended typography without a renderer: the sizes and offsets of character settings, which settings need every character
// placed by itself, and In/Out animations as animators. Shared by the browser's text layer and the native raster.
import type { TextContent, TextStyle } from './schema/sequence.ts';
import type { TextAnimatorGroup, TextPathOptions } from './schema/text-animators.ts';
import type { ResolvedTextAnimator } from './text-animations.ts';
import { buildPresetAnimators, presetForLegacy } from './text-animators/presets.ts';
import { FLICKS_PER_SECOND } from './time.ts';

export const SCRIPT_SIZE = 0.583;
export const SCRIPT_OFFSET = 0.333;
/** Faux italic shear (x += 0.21 · height above the baseline). */
export const FAUX_ITALIC_SLANT = 0.21;

/** Skia's fake-bold outline width for a text size (SkScalerContext kStdFakeBoldInterp keys/values). */
export function fauxBoldWidth(sizePx: number): number {
	const k = sizePx <= 9 ? 1 / 24 : sizePx >= 36 ? 1 / 32 : 1 / 24 + ((sizePx - 9) / 27) * (1 / 32 - 1 / 24);
	return sizePx * k;
}

/** Fields of the base style a paragraph override may change. */
export const PARAGRAPH_FIELDS = [
	'align',
	'justifyLast',
	'direction',
	'indentLeftPx',
	'indentRightPx',
	'indentFirstLinePx',
	'spaceBeforePx',
	'spaceAfterPx',
] as const;

/** Non-default values in these fields require the typeset renderer. */
const TYPOGRAPHY_FIELDS = [
	'kerning',
	'baselineShiftPx',
	'tsume',
	'fauxBold',
	'fauxItalic',
	'smallCaps',
	'script',
	'ligatures',
	'openType',
	'fontVariations',
	'justifyLast',
	'indentLeftPx',
	'indentRightPx',
	'indentFirstLinePx',
	'spaceBeforePx',
	'spaceAfterPx',
] as const;

/** True when a style uses a typography field with a non-default value. */
export function usesTypography(s: Partial<TextStyle> | undefined): boolean {
	if (!s) return false;
	return TYPOGRAPHY_FIELDS.some((f) => {
		const v = s[f];
		if (v === undefined) return false;
		switch (f) {
			case 'kerning':
				return v !== 'metrics';
			case 'ligatures':
				return v !== true;
			case 'script':
				return v !== 'normal';
			case 'justifyLast':
				return v !== 'left';
			case 'openType':
			case 'fontVariations':
				return Object.keys(v as object).length > 0;
			case 'fauxBold':
			case 'fauxItalic':
			case 'smallCaps':
				return v === true;
			default:
				return v !== 0;
		}
	});
}

/** The parts of a text layer source the typeset renderer reads. */
export type TypesetSource = {
	text: TextContent;
	animators?: readonly TextAnimatorGroup[];
	pathOptions?: TextPathOptions;
};

/**
 * True when the clip needs the typeset renderer: it has animators, a text path, paragraph overrides or uses a
 * typography field. Clips without any keep the plain text block (and the In/Out preset renderer) unchanged, so
 * documents from before render byte-identically.
 */
export function needsTypeset(src: TypesetSource): boolean {
	if ((src.animators?.length ?? 0) > 0 || src.pathOptions) return true;
	const c = src.text;
	if (c.paragraphs?.length) return true;
	return usesTypography(c.style) || (c.runs ?? []).some((r) => usesTypography(r.style));
}

/** Size a run is drawn at (superscript / subscript are smaller). */
export function glyphSize(s: Pick<TextStyle, 'sizePx' | 'script'>): number {
	return s.script && s.script !== 'normal' ? s.sizePx * SCRIPT_SIZE : s.sizePx;
}

/** Upward offset of a run: baseline shift plus the superscript / subscript rise. */
export function rise(s: Pick<TextStyle, 'sizePx' | 'script' | 'baselineShiftPx'>): number {
	const script =
		s.script === 'superscript'
			? s.sizePx * SCRIPT_OFFSET
			: s.script === 'subscript'
				? -s.sizePx * SCRIPT_OFFSET
				: 0;
	return (s.baselineShiftPx ?? 0) + script;
}

/**
 * Legacy In/Out text animations on a typeset clip are drawn in their animator form (the same conversion as the
 * `textAnimator.convertLegacy` command), windows anchored like the presets (In at the clip start, Out at its end).
 */
export function legacyAnimators(
	clip: { clipId: string; duration: number; sourceIn: number; speed: { rate: number; reverse: boolean } },
	animation: { in?: ResolvedTextAnimator; out?: ResolvedTextAnimator } | undefined,
	fps: number,
): TextAnimatorGroup[] {
	if (!animation) return [];
	const out: TextAnimatorGroup[] = [];
	let n = 0;
	const F = FLICKS_PER_SECOND / fps;
	for (const side of ['in', 'out'] as const) {
		const a = animation[side];
		if (!a || a.frames < 1) continue;
		const preset = presetForLegacy(a.preset, side);
		if (!preset) continue;
		const startFrame = side === 'in' ? 0 : clip.duration - 1 - a.frames;
		const time = (f: number) =>
			clip.sourceIn + (clip.speed.reverse ? clip.duration - 1 - f : f) * F * clip.speed.rate;
		const groups = buildPresetAnimators(preset, {
			newId: (p) => `${p}_legacy_${n++}`,
			start: time(startFrame),
			flicksPerSecond:
				(((clip.speed.reverse ? -1 : 1) * (FLICKS_PER_SECOND * (a.frames / fps))) / preset.duration) *
				clip.speed.rate,
			snap: (t) => Math.round(t),
			threeD: false,
		});
		const unit = a.params.unit;
		const based =
			unit === 'char' ? 'characters' : unit === 'word' ? 'words' : unit === 'line' ? 'lines' : undefined;
		if (based) for (const g of groups) for (const s of g.selectors) s.basedOn = based;
		out.push(...groups);
	}
	return out;
}
