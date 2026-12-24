// The style suite: one clip per thing the rasteriser draws. Only bundled fonts, so the pictures are the same everywhere.
import { defaultTextStyle, type RenderSnapshot, type TextStyle } from '@jasper/project';
import type { OracleCase } from './chrome.ts';

type Style = Partial<TextStyle>;
type Stroke = TextStyle['strokes'][number];

const WHITE = [1, 1, 1, 1] as [number, number, number, number];
const BLACK = [0, 0, 0, 1] as [number, number, number, number];
const RED = [0.9, 0.1, 0.2, 1] as [number, number, number, number];
const YELLOW = [1, 0.85, 0, 1] as [number, number, number, number];

const FAMILIES = ['inter', 'lato', 'oswald', 'source-sans-3', 'playfair-display'];

/** The faces a document would list for a style: the first alphabet of the exact file. */
export function face(fontId: string, weight: number, italic: boolean): RenderSnapshot['fonts'][number] {
	const style = italic ? 'italic' : 'normal';
	return {
		fontId,
		family: `t-${fontId}`,
		weight,
		style,
		url: `/fonts/${fontId}/${fontId}-latin-${weight}-${style}.woff2`,
	};
}

const outline = (widthPx: number, color = BLACK, position: Stroke['position'] = 'outside'): Stroke => ({
	color,
	widthPx,
	position,
});
const shadow = (distancePx: number, angleDeg: number, blurPx: number, spreadPx = 0, color = BLACK) => ({
	color,
	angleDeg,
	distancePx,
	blurPx,
	spreadPx,
});

export type TextOptions = {
	width?: number;
	runs?: { from: number; to: number; style: Style }[];
	autoSize?: 'none' | 'width' | 'height';
	source?: Record<string, unknown>;
};

export function textCase(name: string, text: string, style: Style = {}, o: TextOptions = {}): OracleCase {
	const base = { ...defaultTextStyle('inter'), sizePx: 72, weight: 700, ...style };
	const styles = [base, ...(o.runs ?? []).map((r) => ({ ...base, ...r.style }))];
	const faces = new Map(styles.map((s) => [`${s.fontId} ${s.weight} ${s.italic}`, s]));
	const box = { width: o.width ?? 1300, height: 200, autoSize: o.autoSize ?? 'height' };
	return {
		name,
		clip: {
			clipId: `clp_${name}`,
			kind: 'text',
			duration: 120,
			source: {
				text: { text, style: base, ...(o.runs ? { runs: o.runs } : {}) },
				box,
				...o.source,
			},
			intrinsicBox: { width: box.width, height: box.height },
		} as OracleCase['clip'],
		fonts: [...faces.values()].map((s) => face(s.fontId, s.weight, s.italic)),
	};
}

export const plainText: OracleCase[] = [
	textCase('plain', 'The quick brown fox'),
	textCase('tracking', 'Letter spacing', { trackingEm: 0.08 }),
	textCase('tight-tracking', 'Tight tracking AVATAR', { trackingEm: -0.04, weight: 400, sizePx: 64 }),
	textCase(
		'wrapped-left',
		'A paragraph that wraps over several lines, with commas, dashes – and a very long word: incomprehensibilities.',
		{ fontId: 'lato', weight: 400, sizePx: 44, align: 'left', lineHeight: 1.3 },
		{ width: 620 },
	),
	textCase(
		'wrapped-centred-tight',
		'Centred text with a tight line height wraps here too',
		{ fontId: 'lato', weight: 900, sizePx: 60, lineHeight: 0.95, strokes: [outline(6)] },
		{ width: 640 },
	),
	textCase('caps-stroke-shadow', 'Caps with stroke ß', {
		fontId: 'lato',
		weight: 900,
		sizePx: 90,
		allCaps: true,
		fill: YELLOW,
		strokes: [outline(8)],
		shadow: shadow(10, 53, 10),
	}),
	textCase('inside-stroke', 'Inside stroke', {
		fontId: 'lato',
		weight: 900,
		sizePx: 110,
		fill: YELLOW,
		strokes: [outline(4, RED, 'inside')],
	}),
	textCase('translucent-fill', 'Translucent', {
		fontId: 'lato',
		weight: 900,
		sizePx: 110,
		fill: [1, 1, 1, 0.4],
		strokes: [outline(6, RED)],
	}),
	textCase('three-strokes', 'Three strokes', {
		fontId: 'lato',
		weight: 900,
		sizePx: 100,
		strokes: [outline(3, RED, 'center'), outline(8), outline(16, WHITE)],
	}),
	textCase(
		'runs',
		'One big RED word',
		{ weight: 400, sizePx: 60 },
		{
			runs: [
				{ from: 4, to: 7, style: { sizePx: 96, weight: 700 } },
				{ from: 8, to: 11, style: { fill: RED, weight: 700 } },
			],
		},
	),
	textCase(
		'run-stroke',
		'Karaoke highlight here',
		{ fontId: 'lato', weight: 900, sizePx: 80, strokes: [outline(7)] },
		{
			runs: [{ from: 8, to: 17, style: { fill: YELLOW, strokes: [outline(10, RED)] } }],
		},
	),
	textCase('kerning', 'AVATAR To. office affine', { fontId: 'lato', weight: 400, sizePx: 80 }),
	textCase('small', 'Small text at twenty two pixels, kerning Ty. fi', { weight: 400, sizePx: 22 }),
	textCase(
		'newlines-right',
		'First line\nsecond\n\nfourth',
		{ weight: 400, sizePx: 50, align: 'right' },
		{ width: 600 },
	),
	textCase('italic', 'Italic overhang fff', {
		fontId: 'playfair-display',
		weight: 400,
		italic: true,
		sizePx: 80,
	}),
	textCase('miters', 'MWNVAK 47', { fontId: 'oswald', weight: 400, sizePx: 130, strokes: [outline(14)] }),
	textCase('accents', 'Ñandú, pingüino, àéîõü ¿qué? «sí»', { sizePx: 64 }),
	textCase('wide-glow', 'Glow', { fontId: 'lato', weight: 900, sizePx: 160, shadow: shadow(0, 0, 80, 10) }),
	textCase(
		'background',
		'On a box',
		{
			background: { color: [0.1, 0.2, 0.6, 0.8], paddingPx: 24, radiusPx: 18 },
		},
		{ width: 500 },
	),
];

export { BLACK, FAMILIES, outline, RED, shadow, WHITE, YELLOW };
