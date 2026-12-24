// The style suite: one clip per thing the rasteriser draws. Only bundled fonts, so the pictures are the same everywhere.
import {
	buildPresetAnimators,
	buildShapeItems,
	defaultCaptionStyle,
	defaultTextStyle,
	getTextAnimatorPreset,
	LATEST_TEXT_ANIMATION_SPECS,
	latestTextAnimationSpec,
	type RenderSnapshot,
	TEXT_ANIMATOR_PRESETS,
	type TextStyle,
} from '@jasper/project';
import type { OracleCase } from './chrome.ts';

type Style = Partial<TextStyle>;
type Stroke = TextStyle['strokes'][number];

const WHITE = [1, 1, 1, 1] as [number, number, number, number];
const BLACK = [0, 0, 0, 1] as [number, number, number, number];
const RED = [0.9, 0.1, 0.2, 1] as [number, number, number, number];
const YELLOW = [1, 0.85, 0, 1] as [number, number, number, number];

const FAMILIES = ['inter', 'lato', 'oswald', 'source-sans-3', 'playfair-display'];

/** Families whose one file has every weight. */
const VARIABLE: Record<string, string> = {
	orbitron: 'orbitron/orbitron.ttf',
	'inter-variable': 'inter-variable/inter-latin-standard-normal.woff2',
};

/** The faces a document would list for a style: the first alphabet of the exact file. */
export function face(fontId: string, weight: number, italic: boolean): RenderSnapshot['fonts'][number] {
	const style = italic ? 'italic' : 'normal';
	return {
		fontId,
		family: `t-${fontId}`,
		weight,
		style,
		url: `/fonts/${VARIABLE[fontId] ?? `${fontId}/${fontId}-latin-${weight}-${style}.woff2`}`,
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

const FLICKS = 705_600_000;
const FPS = 30;
/** A clip-local frame of a 120-frame clip that starts at the beginning of its content. */
const at = (local: number) => ({ local, content: (local * FLICKS) / FPS });

function legacyCase(
	name: string,
	preset: string,
	local: number,
	params: Record<string, unknown> = {},
	style: Style = {},
	text = 'Animated title, two lines',
): OracleCase {
	const spec = latestTextAnimationSpec(preset)!;
	const animator = {
		preset,
		version: spec.version,
		params: { ...spec.defaults, ...params },
		frames: 24,
	};
	return {
		...textCase(
			name,
			text,
			{ sizePx: 80, ...style },
			{ width: 700, source: { animation: { in: animator } } },
		),
		...at(local),
	};
}

export const animations: OracleCase[] = [
	...LATEST_TEXT_ANIMATION_SPECS.flatMap((s) => [
		legacyCase(`${s.id}-6`, s.id, 6),
		legacyCase(`${s.id}-15`, s.id, 15, {}, { strokes: [outline(6)], shadow: shadow(8, 45, 8) }),
	]),
	legacyCase('blur-line', 'blur', 9, { unit: 'line' }),
	legacyCase('mask-char', 'mask-reveal', 9, { unit: 'char' }, { fontId: 'playfair-display' }),
	legacyCase('at-rest', 'fade', 60),
];

function animatorCase(
	name: string,
	preset: string,
	seconds: number,
	style: Style = {},
	text = 'Characters fly, one by one',
	source: Record<string, unknown> = {},
	axes?: Record<string, unknown>,
) {
	let n = 0;
	const p = getTextAnimatorPreset(preset)!;
	const animators = buildPresetAnimators(p, {
		newId: (k) => `${k}_${n++}`,
		start: 0,
		flicksPerSecond: FLICKS,
		snap: Math.round,
		threeD: !!source.perCharacter3d,
	} as Parameters<typeof buildPresetAnimators>[1]);
	if (axes) Object.assign(animators[0]!.properties, { axes });
	return {
		...textCase(name, text, { sizePx: 80, ...style }, { width: 700, source: { animators, ...source } }),
		...at(Math.round(seconds * FPS)),
	};
}

export const animators: OracleCase[] = [
	...TEXT_ANIMATOR_PRESETS.map((p) => animatorCase(p.id, p.id, p.duration * 0.4)),
	animatorCase('bounce-stroked', 'bounce-in-words', 0.4, {
		strokes: [outline(8)],
		shadow: shadow(10, 60, 10),
	}),
	animatorCase('camera-3d', 'flip-in-3d', 0.5, { strokes: [outline(4)] }, undefined, {
		perCharacter3d: true,
	}),
	animatorCase('flown-3d', 'fly-in-3d', 0.6, { fill: RED }, undefined, { perCharacter3d: true }),
	animatorCase('blended', 'bounce-in-words', 0.4, { trackingEm: -0.2, fill: RED }, undefined, {
		moreOptions: {
			anchorPointGrouping: 'character',
			groupingAlignment: { value: [0, 0], keyframes: [] },
			fillAndStroke: 'perCharacter',
			interCharacterBlending: 'multiply',
		},
	}),
	animatorCase(
		'moved-axes',
		'fade-up-characters',
		0.5,
		{ fontId: 'inter-variable', weight: 300 },
		undefined,
		{},
		{
			wght: { value: 500, keyframes: [] },
		},
	),
	animatorCase('fade-inside', 'fade-up-characters', 0.5, {
		fill: [1, 1, 1, 0.5],
		strokes: [outline(5, RED)],
	}),
];

export const typography: OracleCase[] = [
	textCase(
		'shifted',
		'E = mc2 and H2O',
		{},
		{
			runs: [
				{ from: 6, to: 7, style: { script: 'superscript' } },
				{ from: 13, to: 14, style: { script: 'subscript' } },
			],
		},
	),
	textCase('faux', 'Faux bold and italic', { weight: 400, fauxBold: true, fauxItalic: true }),
	textCase('variable-weight', 'Variable 900', { fontId: 'orbitron', weight: 900 }),
	textCase(
		'variable-axes',
		'Axes of a font',
		{ fontId: 'inter-variable', weight: 300 },
		{ runs: [{ from: 5, to: 7, style: { fontVariations: { wght: 850, opsz: 14 } } }] },
	),
	textCase('small-caps', 'Small Caps über 47 lines', {
		fontId: 'lato',
		weight: 700,
		sizePx: 81,
		smallCaps: true,
	}),
	textCase('all-small-caps', 'All Small Caps 47', {
		openType: { allSmallCaps: true },
		strokes: [outline(6)],
	}),
	textCase('no-ligatures', 'office affine', { fontId: 'lato', weight: 400, ligatures: false }),
	textCase(
		'paragraphs',
		'First paragraph with an indent on both sides\nSecond one, right\nThird',
		{ sizePx: 44, weight: 400, align: 'left', spaceAfterPx: 20, indentLeftPx: 60, indentRightPx: 40 },
		{ width: 620 },
	),
	textCase(
		'justified',
		'Justified text fills the whole width of its box, all lines but the last one',
		{ sizePx: 44, weight: 400, align: 'justify', justifyLast: 'center' },
		{ width: 620 },
	),
	textCase('baseline', 'Up and down', {}, { runs: [{ from: 3, to: 6, style: { baselineShiftPx: 24 } }] }),
];

function captionCase(
	name: string,
	local: number,
	style: Record<string, unknown>,
	lines: string[],
): OracleCase {
	const s = { ...defaultCaptionStyle('inter', 1080), ...style } as unknown as TextStyle;
	let f = 0;
	const words = lines.map((l) =>
		l.split(' ').map((text, i) => ({ text, start: f, end: (f += 10), space: i > 0 })),
	);
	return {
		name,
		clip: {
			clipId: `clp_${name}`,
			kind: 'captions',
			duration: f,
			source: {
				captions: { style: s, pages: [{ start: 0, end: f, lines: words, speaker: null, overflow: false }] },
			},
			intrinsicBox: { width: 1920, height: 1080 },
		} as unknown as OracleCase['clip'],
		fonts: [face(s.fontId, s.weight, s.italic)],
		...at(local),
	};
}

export const captions: OracleCase[] = [
	captionCase('caption-box', 0, {}, ['Two lines of a caption', 'on a dark box']),
	captionCase(
		'caption-karaoke',
		25,
		{ background: null, strokes: [outline(8)], allCaps: true, highlight: { mode: 'karaoke', color: YELLOW } },
		['Every word that was', 'said is yellow'],
	),
	captionCase(
		'caption-word',
		25,
		{ placement: 'top', align: 'left', shadow: shadow(4, 45, 6), highlight: { mode: 'word', color: RED } },
		['Only the word', 'being said &amp; no other'],
	),
	captionCase(
		'caption-wraps',
		0,
		{ boxWidthPct: 30, background: { color: BLACK, paddingPx: 20, radiusPx: 12 } },
		['A line that is much too long for its box wraps'],
	),
];

const still = <T>(value: T) => ({ value, keyframes: [] });

function shapeCase(name: string, shape: Record<string, unknown>): OracleCase {
	return {
		name,
		clip: {
			clipId: `clp_${name}`,
			kind: 'shape',
			duration: 60,
			source: { shape },
			intrinsicBox: { width: 600, height: 400 },
		} as unknown as OracleCase['clip'],
		fonts: [],
	};
}
const RAINBOW = {
	colors: [
		{ position: 0, color: [1, 0.2, 0.1], midpoint: 0.3 },
		{ position: 0.45, color: [1, 0.9, 0.2], midpoint: 0.5 },
		{ position: 1, color: [0.1, 0.4, 1] },
	],
	opacities: [
		{ position: 0, opacity: 1 },
		{ position: 1, opacity: 0.4 },
	],
};
function vector(name: string, inputs: unknown[]): OracleCase {
	let id = 0;
	const next = () => `itm_${++id}`;
	return shapeCase(name, {
		type: 'vector',
		contents: buildShapeItems(inputs, { item: next, keyframe: next }),
	});
}
const simpleShape = (type: string, position: string, extra = {}) => ({
	type,
	size: still([420, 260]),
	fill: still([0.2, 0.5, 0.9, 0.7]),
	stroke: { color: still([1, 0.8, 0, 0.8]), width: still(24), position },
	...(type === 'rect' ? { cornerRadius: still(40) } : {}),
	...extra,
});

export const shapes: OracleCase[] = [
	shapeCase('rect-center', simpleShape('rect', 'center')),
	shapeCase('rect-outside', simpleShape('rect', 'outside')),
	shapeCase('rect-inside', simpleShape('rect', 'inside', { cornerRadius: still(0) })),
	shapeCase('ellipse-outside', simpleShape('ellipse', 'outside')),
	shapeCase('ellipse-inside', simpleShape('ellipse', 'inside', { size: still([333.5, 211.3]) })),
	vector('vector-fills', [
		{ type: 'polystar', points: 5, outerRadius: 150, innerRadius: 70, rotation: 10 },
		{
			type: 'gradientFill',
			gradientType: 'linear',
			startPoint: [-120, -80],
			endPoint: [140, 60],
			colors: RAINBOW,
		},
		{ type: 'stroke', color: '#102040', width: 14, lineJoin: 'miter', miterLimit: 6 },
	]),
	vector('vector-radial', [
		{ type: 'ellipse', size: [380, 260] },
		{
			type: 'gradientFill',
			gradientType: 'radial',
			startPoint: [0, 0],
			endPoint: [190, 0],
			highlightLength: 60,
			highlightAngle: 40,
			colors: RAINBOW,
		},
	]),
	vector('vector-dashes', [
		{ type: 'path', path: 'M-220 80 C-120 -160 -20 160 80 -60 S200 -80 230 90' },
		{
			type: 'stroke',
			color: '#E03070',
			width: 18,
			lineCap: 'round',
			lineJoin: 'round',
			dashes: [40, 30, 2, 30],
		},
	]),
	vector('vector-positions', [
		{ type: 'rect', size: [200, 160], position: [-130, 0], roundness: 30 },
		{ type: 'ellipse', size: [180, 180], position: [140, 0] },
		{ type: 'fill', color: '#3388DD', opacity: 60 },
		{ type: 'stroke', color: '#FFCC00', width: 12, position: 'outside' },
		{ type: 'stroke', color: '#AA0033', width: 10, position: 'inside', opacity: 70 },
	]),
	vector('vector-blends', [
		{
			type: 'group',
			blendMode: 'multiply',
			contents: [
				{ type: 'ellipse', size: [220, 220], position: [-70, 0] },
				{ type: 'fill', color: '#E0B020' },
			],
		},
		{
			type: 'group',
			blendMode: 'screen',
			contents: [
				{ type: 'ellipse', size: [220, 220], position: [70, 0] },
				{ type: 'fill', color: '#2060C0' },
			],
		},
		{
			type: 'group',
			transform: { rotation: 20, scale: [80, 60], opacity: 80 },
			contents: [
				{ type: 'rect', size: [500, 300] },
				{ type: 'fill', color: '#A04040' },
			],
		},
	]),
	vector('vector-operators', [
		{ type: 'path', path: 'M-60 -60H60V60H-60Z M-25 -25V25H25V-25Z' },
		{ type: 'roundCorners', radius: 14 },
		{ type: 'fill', color: '#20B080', fillRule: 'evenodd' },
		{
			type: 'repeater',
			copies: 3,
			transform: { position: [120, 30], rotation: 25, scale: [85, 85], startOpacity: 100, endOpacity: 40 },
		},
	]),
];
