// A text style in the rasteriser's terms, and what the rasteriser refuses. Mirrors the CSS of
// `packages/compositions/src/layers/text/typography.ts`: one setting there is one field here.
import {
	drawnStrokes,
	FAUX_ITALIC_SLANT,
	fauxBoldWidth,
	glyphSize,
	resolveTextShadow,
	rise,
	type TextContent,
	type TextStyle,
} from '@jasper/project';
import type { FontTable } from './fonts.ts';
import { RasterRefusal } from './refusal.ts';
import type { Rgba, StyleScene } from './scene.ts';

/** Keeps payloads free of float noise (and `-0`). */
export const tidy = (v: number) => (Number.isFinite(v) ? Math.round(v * 1e5) / 1e5 + 0 : 0);
export const rgba = (c: readonly number[]): Rgba => [
	tidy(c[0] ?? 0),
	tidy(c[1] ?? 0),
	tidy(c[2] ?? 0),
	tidy(Math.min(1, Math.max(0, c[3] ?? 1))),
];

function features(s: TextStyle): Record<string, number> {
	const f: Record<string, number> = {};
	if ((s.kerning ?? 'metrics') !== 'metrics') f.kern = 0;
	if (s.ligatures === false) Object.assign(f, { liga: 0, clig: 0 });
	const o = s.openType ?? {};
	if (o.discretionaryLigatures) f.dlig = 1;
	if (o.contextualAlternates === false) f.calt = 0;
	if (o.stylisticAlternates) f.salt = 1;
	if (o.swash) f.swsh = 1;
	if (o.titling) f.titl = 1;
	if (o.ordinals) f.ordn = 1;
	if (o.fractions) f.frac = 1;
	if (o.figureStyle === 'lining') f.lnum = 1;
	if (o.figureStyle === 'oldStyle') f.onum = 1;
	if (o.figureWidth === 'proportional') f.pnum = 1;
	if (o.figureWidth === 'tabular') f.tnum = 1;
	for (const n of o.stylisticSets ?? []) f[`ss${String(n).padStart(2, '0')}`] = 1;
	return f;
}

/** Refuses the settings the rasteriser does not draw like a browser. */
function refuse(s: TextStyle): void {
	if (s.kerning === 'optical') throw new RasterRefusal('optical-kerning', 'optical kerning');
	if (typeof s.kerning === 'number' && s.kerning !== 0)
		throw new RasterRefusal('manual-kerning', 'manual kerning');
	if (s.tsume) throw new RasterRefusal('tsume', 'tsume spacing');
}

export const strokesOf = (s: Partial<Pick<TextStyle, 'strokes'>>) =>
	drawnStrokes(s).map((k) => ({
		slot: k.slot,
		width: tidy(k.widthPx),
		position: k.position,
		color: rgba(k.color),
	}));

export function styleScene(s: TextStyle, fonts: FontTable): StyleScene {
	refuse(s);
	const size = glyphSize(s);
	const up = rise(s);
	const strokes = strokesOf(s);
	const shadow = resolveTextShadow(s.shadow);
	const f = features(s);
	const axes = Object.fromEntries(
		Object.entries(s.fontVariations ?? {})
			.map(([k, v]) => [k, tidy(v)] as const)
			.sort(([a], [b]) => (a < b ? -1 : 1)),
	);
	return {
		fonts: fonts.list(s.fontId, s.weight, s.italic),
		weight: s.weight,
		size: tidy(size),
		spacing: tidy((s.trackingEm || 0) * s.sizePx),
		lineHeight: tidy(s.lineHeight),
		fill: rgba(s.fill),
		...(strokes.length ? { strokes } : {}),
		...(shadow
			? {
					shadow: {
						dx: tidy(shadow.dx),
						dy: tidy(shadow.dy),
						sigma: tidy(shadow.sigma),
						spread: tidy(shadow.spreadPx),
						color: rgba(shadow.color),
					},
				}
			: {}),
		...(Object.keys(f).length ? { features: f } : {}),
		...(Object.keys(axes).length ? { axes } : {}),
		...(up ? { rise: tidy(up) } : {}),
		...(s.fauxBold ? { embolden: tidy(fauxBoldWidth(size)) } : {}),
		...(s.fauxItalic ? { slant: FAUX_ITALIC_SLANT } : {}),
		...(s.openType?.allSmallCaps
			? { caps: 'allSmall' as const }
			: s.smallCaps
				? { caps: 'small' as const }
				: {}),
	};
}

/** Text between run boundaries with the merged style of the runs over it (later runs win), capitals applied. */
export type StyledPiece = {
	from: number;
	to: number;
	text: string;
	style: TextStyle;
	/** A run sets the tracking itself. */
	tracks: boolean;
};

export function styledPieces(content: Pick<TextContent, 'text' | 'style' | 'runs'>): StyledPiece[] {
	const { text, style: base, runs } = content;
	const clamp = (i: number) => Math.min(text.length, Math.max(0, i));
	const cuts = [
		...new Set([0, text.length, ...(runs ?? []).flatMap((r) => [clamp(r.from), clamp(r.to)])]),
	].sort((a, b) => a - b);
	const out: StyledPiece[] = [];
	for (let i = 0; i + 1 < cuts.length; i++) {
		const [from, to] = [cuts[i]!, cuts[i + 1]!];
		const over = (runs ?? []).filter((r) => r.from <= from && r.to >= to && r.to > r.from);
		const style = (over.length ? Object.assign({}, base, ...over.map((r) => r.style)) : base) as TextStyle;
		const tracks = over.some((r) => r.style.trackingEm !== undefined);
		out.push({ from, to, text: text.slice(from, to), style, tracks });
	}
	return out;
}

/** Styles of a scene without repeats. */
export class StyleTable {
	readonly list: StyleScene[] = [];
	private readonly seen = new Map<string, number>();

	add(scene: StyleScene): number {
		const key = JSON.stringify(scene);
		let at = this.seen.get(key);
		if (at === undefined) {
			at = this.list.push(scene) - 1;
			this.seen.set(key, at);
		}
		return at;
	}
}
