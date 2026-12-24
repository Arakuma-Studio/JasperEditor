// Text with animators, a path, paragraph settings or extended typography: every character is drawn at its own place, as
// `packages/compositions/src/layers/text/TypesetText.tsx` does it. The text is measured once; a frame is arithmetic.
import {
	charTransforms,
	clipLayerId,
	evaluate,
	glyphSize,
	type LaidGlyph,
	type Mask,
	maskPathInPixels,
	PARAGRAPH_FIELDS,
	PathMeasure,
	type PlacedGlyph,
	placeGlyphs,
	type RGBA,
	resolveMask,
	substituteCharacter,
	type TextAnimatorGroup,
	type TextContent,
	type TextMoreOptions,
	type TextPathOptions,
	type TextSelectorExpressionHost,
	type TextStyle,
	textAnimatorsSeeded,
} from '@jasper/project';
import { type FaceList, FontTable } from './fonts.ts';
import type { MeasureScene } from './measure.ts';
import { RasterRefusal } from './refusal.ts';
import type {
	BlockScene,
	FillBox,
	Measured,
	PieceScene,
	StyleScene,
	UnitScene,
	UnitsScene,
} from './scene.ts';
import { rgba, StyleTable, strokesOf, styledPieces, styleScene, tidy } from './style.ts';
import { backgroundOf } from './text.ts';

/** A character of the laid-out text, text box px. */
export type Letter = {
	text: string;
	/** UTF-16 offset in the source text. */
	offset: number;
	style: number;
	space: boolean;
	word: number;
	line: number;
	/** Left edge, width and baseline; null = not laid out (a line break). */
	at: [x: number, width: number, baseline: number] | null;
	/** What its glyphs fill: left, top, right, bottom. */
	ink: [number, number, number, number] | null;
};

/** One text of the clip, measured. */
type State = {
	/** Shown from this content time on (null = from the start). */
	from: number | null;
	letters: Letter[];
	/** The document's styles, for what animators change, and the same as drawn. */
	styles: TextStyle[];
	drawn: StyleScene[];
	lines: [x: number, baseline: number, width: number][];
	align: 0 | 1 | 2;
};

export type TypesetPayload = {
	kind: 'typeset';
	fonts: string[];
	states: State[];
	animators: TextAnimatorGroup[];
	/** Seeds of random orders and wiggles. */
	seed?: string;
	path?: { options: TextPathOptions; mask: Mask; box: { width: number; height: number } };
	more?: TextMoreOptions;
	background?: FillBox;
	/** Widths of characters that Character Offset or Value puts in: `<style>:<character>`. */
	widths: Record<string, number>;
};

type Source = {
	text: TextContent;
	box: { width: number; height: number; autoSize: 'none' | 'width' | 'height' };
	pathOptions?: TextPathOptions;
	moreOptions?: TextMoreOptions;
	perCharacter3d?: boolean;
	sourceTextKeyframes?: { time: number; value: TextContent }[];
};

const PARAGRAPH_BREAK = /\r\n|[\n\r\u2029]/g;
const JOINING =
	/[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\u0700-\u074f\u07c0-\u07ff\u1820-\u18af\ufb50-\ufdff\ufe70-\ufeff]/u;
const SPACE = /^\p{White_Space}+$/u;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** A paragraph's block: its words in the runs' styles, its spacing from the paragraph's. */
function paragraphs(content: TextContent, box: Source['box'], table: StyleTable, fonts: FontTable) {
	const pieces = styledPieces(content);
	const styles = pieces.map((p) => p.style);
	const flow = styles.map((s) => table.add({ ...styleScene(s, fonts), rise: 0 }));
	const point = box.autoSize === 'width';
	const breaks = [...content.text.matchAll(PARAGRAPH_BREAK)].map(
		(m) => [m.index, m.index + m[0].length] as const,
	);
	const bounds = [...breaks, [content.text.length, content.text.length] as const].map(([end, next], i) => ({
		start: i ? breaks[i - 1]![1] : 0,
		end,
		next,
	}));
	const strut = table.add({ ...styleScene(content.style, fonts), size: tidy(content.style.sizePx), rise: 0 });
	const letters: Letter[] = [];
	const asked: [number, number][][] = [];
	let words = 0;
	let inWord = false;
	const own = bounds.map((_, i) => {
		const over = content.paragraphs?.find((p) => p.index === i)?.style;
		const set = PARAGRAPH_FIELDS.filter((f) => over?.[f] !== undefined).map((f) => [f, over![f]]);
		return { ...content.style, ...Object.fromEntries(set) } as TextStyle;
	});
	const blocks = bounds.map(({ start, end, next }, i): BlockScene => {
		const s = own[i]!;
		const justify = s.align === 'justify';
		let last = s.justifyLast ?? 'left';
		if (point && justify && last === 'justify') last = 'left';
		let text = '';
		const spans: NonNullable<BlockScene['spans']> = [];
		const ranges: [number, number][] = [];
		for (const g of segmenter.segment(content.text.slice(start, next))) {
			const offset = start + g.index;
			const style = Math.max(
				0,
				pieces.findIndex((p) => offset >= p.from && offset < p.to),
			);
			const space = SPACE.test(g.segment);
			if (!space && !inWord) words++;
			inWord = !space;
			letters.push({
				text: g.segment,
				offset,
				style,
				space,
				word: Math.max(0, words - 1),
				line: 0,
				at: null,
				ink: null,
			});
			if (offset >= end) continue;
			const from = text.length;
			text += styles[style]!.allCaps ? g.segment.toUpperCase() : g.segment;
			ranges.push([from, text.length]);
			const tail = spans.at(-1);
			if (tail?.style === flow[style]) tail.to = text.length;
			else spans.push({ from, to: text.length, style: flow[style]! });
		}
		asked.push(ranges);
		return {
			text,
			...(spans.length ? { spans } : {}),
			style: strut,
			width: tidy(box.width),
			wrap: !point,
			align: justify && point ? last : s.align,
			direction: s.direction,
			...(justify && !point ? { justifyLast: last } : {}),
			pad: [
				i ? tidy(s.spaceBeforePx ?? 0) : 0,
				i < bounds.length - 1 ? tidy(s.spaceAfterPx ?? 0) : 0,
				tidy(s.indentLeftPx ?? 0),
				tidy(s.indentRightPx ?? 0),
			],
			...(s.indentFirstLinePx ? { indent: tidy(s.indentFirstLinePx) } : {}),
		};
	});
	const paragraphOf = (offset: number) => bounds.findIndex((b) => offset < b.next);
	return { blocks, asked, letters, styles, first: own[0]!, paragraphOf };
}

async function measured(
	content: TextContent,
	from: number | null,
	box: Source['box'],
	fonts: FontTable,
	measure: MeasureScene,
): Promise<State> {
	const table = new StyleTable();
	const { blocks, asked, letters, styles, first, paragraphOf } = paragraphs(content, box, table, fonts);
	const m: Measured = await measure({ type: 'text', fonts: fonts.names, styles: table.list, blocks }, asked);
	const rise = styles.map((s) => styleScene(s, fonts).rise ?? 0);
	// Cells come in the order they were asked; a line break was not asked.
	const spoken = letters.filter((l) => !/^[\n\r\u2029]/.test(l.text));
	spoken.forEach((l, i) => {
		const c = m.cells[i];
		if (!c) return;
		const up = rise[l.style]!;
		l.at = [tidy(c[0]), tidy(c[1]), tidy(c[2] - up)];
		if (c[6] > c[4] && c[7] > c[5]) l.ink = [tidy(c[4]), tidy(c[5] - up), tidy(c[6]), tidy(c[7] - up)];
	});
	const lines = numberLines(letters, rise, paragraphOf);
	return {
		from,
		letters,
		styles,
		// A character alone: nothing beside it to space or kern to.
		drawn: styles.map((s) => {
			const { rise: _, ...drawn } = styleScene(s, fonts);
			return { ...drawn, spacing: 0, features: { ...drawn.features, kern: 0 } };
		}),
		lines,
		align: first.align === 'center' ? 1 : first.align === 'right' ? 2 : 0,
	};
}

/** Lines as the characters lie: a new one where the baseline moves down or a paragraph starts. */
function numberLines(letters: Letter[], rise: number[], paragraphOf: (offset: number) => number) {
	const lines: [number, number, number][] = [];
	let line = -1;
	let current = Number.NEGATIVE_INFINITY;
	let paragraph = -1;
	for (const l of letters) {
		if (!l.at) {
			l.line = Math.max(0, line);
			continue;
		}
		const base = l.at[2] + rise[l.style]!;
		const p = paragraphOf(l.offset);
		if (line < 0 || base > current + 0.5 || p !== paragraph) {
			line++;
			current = base;
			lines.push([l.at[0], base, l.at[0] + l.at[1]]);
		} else current = Math.max(current, base);
		paragraph = p;
		l.line = line;
		const b = lines[line]!;
		b[0] = Math.min(b[0], l.at[0]);
		b[1] = Math.max(b[1], base);
		b[2] = Math.max(b[2], l.at[0] + l.at[1]);
	}
	return lines.map(([x, y, right]): [number, number, number] => [x, y, tidy(right - x)]);
}

export async function typesetPayload(
	clip: { clipId: string; masks?: Mask[]; intrinsicBox: { width: number; height: number } },
	source: Source,
	animators: TextAnimatorGroup[],
	faces: FaceList,
	measure: MeasureScene,
): Promise<TypesetPayload> {
	const fonts = new FontTable(faces);
	const keys = source.sourceTextKeyframes ?? [];
	const texts: [number | null, TextContent][] = keys.length
		? keys.map((k, i) => [i ? k.time : null, k.value])
		: [[null, source.text]];
	const states = await Promise.all(texts.map(([from, t]) => measured(t, from, source.box, fonts, measure)));
	const mask = clip.masks?.find((m) => m.id === source.pathOptions?.maskId);
	const background = backgroundOf(source.text, source.box);
	return {
		kind: 'typeset',
		fonts: fonts.names,
		states,
		animators,
		...(textAnimatorsSeeded({ animators }) ? { seed: String(clipLayerId(clip.clipId)) } : {}),
		...(source.pathOptions && mask
			? { path: { options: source.pathOptions, mask, box: clip.intrinsicBox } }
			: {}),
		...(source.moreOptions ? { more: source.moreOptions } : {}),
		...(background ? { background } : {}),
		widths: {},
	};
}

/** The drawn text of a character: joining scripts keep their forms with a joiner on joined sides. */
function drawnText(letters: readonly Letter[], i: number, text: string): string {
	if (!JOINING.test(text)) return text;
	const joins = (l: Letter | undefined) =>
		!!l && !l.space && l.line === letters[i]!.line && JOINING.test(l.text);
	return `${joins(letters[i - 1]) ? '\u200d' : ''}${text}${joins(letters[i + 1]) ? '\u200d' : ''}`;
}

/** What a frame needs that is not in the payload. */
export type Live = {
	expressions?: TextSelectorExpressionHost;
	/** Characters turn in 3D before this camera. */
	camera?(time: number): { distance: number; at: [x: number, y: number] };
};

export type Missing = { style: StyleScene; text: string; name: string };

/** Where the characters are at a content time, and what replaces them. */
function placedAt(p: TypesetPayload, time: number, live: Live = {}, missing?: Map<string, Missing>) {
	let state = p.states[0]!;
	for (const s of p.states) if (s.from !== null && s.from <= time) state = s;
	const { letters, styles } = state;
	const glyphs = letters.map((l, i) => ({
		charIndex: i,
		charIndexNoSpace: 0,
		wordIndex: l.word,
		lineIndex: l.line,
		isSpace: l.space,
	}));
	let marks = 0;
	for (const g of glyphs) {
		g.charIndexNoSpace = marks;
		if (!g.isSpace) marks++;
	}
	const counts = {
		chars: letters.length,
		charsNoSpace: marks,
		words: letters.reduce((m, l) => (l.space ? m : Math.max(m, l.word + 1)), 0),
		lines: state.lines.length,
	};
	const context = {
		time,
		layerId: BigInt(p.seed ?? 0),
		...(live.expressions ? { expressions: live.expressions } : {}),
	};
	const xfs = charTransforms(p.animators, glyphs, counts, context, !!live.camera);
	const subs = letters.map((l, i) => {
		const x = xfs[i]!;
		if (l.space || !(x.charValue || x.charOffset)) return null;
		const s = substituteCharacter(l.text, x);
		if (s !== null && x.charAlign === 'adjustKerning')
			throw new RasterRefusal('adjusted-kerning', 'replaced characters that push the others');
		return s;
	});
	const widths = subs.map((s, i) => {
		if (s === null) return null;
		const style = letters[i]!.style;
		const name = `${p.states.indexOf(state)}.${style}:${s}`;
		const w = p.widths[name];
		if (w === undefined)
			missing?.set(name, {
				name,
				text: styles[style]!.allCaps ? s.toUpperCase() : s,
				style: state.drawn[style]!,
			});
		return w ?? 0;
	});
	// A moved axis changes the width of its character, which moves the ones after it.
	const grown = letters.map((l, i) => {
		const { axes } = xfs[i]!;
		if (l.space || !l.at || subs[i] !== null || !Object.values(axes).some((v) => v !== 0)) return 0;
		const s = styles[l.style]!;
		const text = s.allCaps ? l.text.toUpperCase() : l.text;
		const wide = (style: StyleScene) => {
			const name = `${p.states.indexOf(state)}.${l.style}${JSON.stringify(style.axes ?? {})}:${text}`;
			if (p.widths[name] === undefined) missing?.set(name, { name, text, style });
			return p.widths[name] ?? 0;
		};
		return wide(atAxes(state.drawn[l.style]!, s, axes)) - wide(state.drawn[l.style]!);
	});
	const laid = letters.map((l, i): LaidGlyph => {
		const s = styles[l.style]!;
		const k = s.strokes?.[0];
		return {
			origin: [l.at?.[0] ?? 0, l.at?.[2] ?? 0],
			advance: l.at?.[1] ?? 0,
			size: s.sizePx,
			lineIndex: l.line,
			wordIndex: l.word,
			charIndex: i,
			isSpace: l.space || !l.at,
			fill: s.fill as RGBA,
			stroke: (k?.color ?? [0, 0, 0, 0]) as RGBA,
			strokeWidth: k && k.widthPx > 0 ? k.widthPx : 0,
		};
	});
	let path: Parameters<typeof placeGlyphs>[2]['path'];
	if (p.path) {
		const { options: o, mask, box } = p.path;
		const measure = new PathMeasure(maskPathInPixels(resolveMask(mask, time).path, box), o.reversePath);
		if (!measure.isEmpty)
			path = {
				measure,
				perpendicular: o.perpendicularToPath,
				force: o.forceAlignment,
				firstMargin: evaluate(o.firstMargin, time),
				lastMargin: evaluate(o.lastMargin, time),
			};
	}
	const placed = placeGlyphs(laid, xfs, {
		...(p.more
			? {
					moreOptions: {
						anchorPointGrouping: p.more.anchorPointGrouping,
						groupingAlignment: evaluate(p.more.groupingAlignment, time),
					},
				}
			: {}),
		threeD: !!live.camera,
		...(path ? { path } : {}),
		lineBoxes: state.lines,
		align: state.align,
		substitutedAdvance: widths,
		variableAdvance: grown,
	}).filter((g) => g.xf.opacity > 0);
	return { state, subs, widths, laid, placed, matrixOf: matrixFor(live.camera?.(time)) };
}

/** A character's plane → the text box, through the camera (`typesetSpans` in compositions has the same arithmetic). */
const matrixFor =
	(eye?: { distance: number; at: [number, number] }) =>
	({ m }: PlacedGlyph): number[] => {
		const flat = [m[0]!, m[1]!, m[3]!, m[4]!, m[5]!, m[7]!];
		if (!eye) return [...flat, 0, 0, 1];
		const z = [m[8]!, m[9]!, m[11]!].map((v) => v / eye.distance);
		return [...flat.map((v, i) => v + eye.at[i < 3 ? 0 : 1]! * z[i % 3]!), z[0]!, z[1]!, 1 + z[2]!];
	};

/** The style with its axes moved (`variationSettings` in compositions). */
function atAxes(drawn: StyleScene, s: TextStyle, delta: Readonly<Record<string, number>>): StyleScene {
	const moved = Object.entries(delta).filter(([, d]) => d !== 0);
	if (!moved.length) return drawn;
	const rest: Record<string, number> = { wght: 400, wdth: 100 };
	const axes: Record<string, number> = { ...drawn.axes };
	for (const [tag, d] of moved) axes[tag] = tidy((s.fontVariations?.[tag] ?? rest[tag] ?? 0) + d);
	return { ...drawn, axes: Object.fromEntries(Object.entries(axes).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

/** The scene at a content time. `missing` collects replaced characters whose width is not known yet. */
export function typesetAt(
	p: TypesetPayload,
	time: number,
	live?: Live,
	missing?: Map<string, Missing>,
): UnitsScene {
	const { state, subs, widths, placed, matrixOf } = placedAt(p, time, live, missing);
	const table = new StyleTable();
	const styleIds = new Map<string, number>();
	const units = placed.map((g): UnitScene => {
		const l = state.letters[g.index]!;
		const s = state.styles[l.style]!;
		const id = `${l.style} ${g.fill} ${g.stroke} ${g.strokeWidth} ${JSON.stringify(g.xf.axes)}`;
		let style = styleIds.get(id);
		if (style === undefined) {
			const strokes = [...(s.strokes ?? [])];
			const first = strokes[0];
			if (g.strokeWidth > 0 && g.stroke[3] > 0)
				strokes[0] = { color: g.stroke, widthPx: g.strokeWidth, position: first?.position ?? 'outside' };
			else if (first) strokes[0] = { ...first, widthPx: 0 };
			const { strokes: _, ...base } = atAxes(state.drawn[l.style]!, s, g.xf.axes);
			const drawn = strokesOf({ strokes });
			style = table.add({ ...base, fill: rgba(g.fill), ...(drawn.length ? { strokes: drawn } : {}) });
			styleIds.set(id, style);
		}
		const sub = subs[g.index];
		const free = sub ? l.at![1] - widths[g.index]! : 0;
		const align = g.xf.charAlign;
		const dx = align === 'left' ? 0 : align === 'right' ? free : free / 2;
		const piece: PieceScene = {
			text: drawnText(state.letters, g.index, s.allCaps ? (sub ?? l.text).toUpperCase() : (sub ?? l.text)),
			style,
			// The browser puts a slanted letter's box on whole pixels.
			x: s.fauxItalic ? Math.round(g.local[0] + dx) : tidy(g.local[0] + dx),
			y: s.fauxItalic ? Math.round(g.local[1]) : tidy(g.local[1]),
		};
		const [bx, by] = g.xf.blur;
		return {
			pieces: [piece],
			matrix: matrixOf(g).map((v, i) => (i < 6 ? tidy(v) : Math.round(v * 1e9) / 1e9)),
			opacity: tidy(Math.min(1, Math.max(0, g.xf.opacity / 100))),
			...(bx > 0.05 || by > 0.05 ? { blur: [tidy(bx / 2), tidy(by / 2)] } : {}),
		};
	});
	const order = p.more?.fillAndStroke ?? 'perCharacter';
	const blend = p.more?.interCharacterBlending ?? 'normal';
	return {
		type: 'units',
		fonts: p.fonts,
		styles: table.list.length ? table.list : [state.drawn[0]!],
		units,
		order:
			order === 'allFillsOverAllStrokes'
				? 'fillsOverStrokes'
				: order === 'allStrokesOverAllFills'
					? 'strokesOverFills'
					: 'perCharacter',
		...(blend !== 'normal' ? { blend } : {}),
		...(p.background ? { background: p.background } : {}),
	};
}

/** What a look reads of the letters at a content time: ink at rest, and where the animators put it. */
export function typesetLetters(p: TypesetPayload, time: number, live?: Live) {
	const { state, laid, placed, matrixOf } = placedAt(p, time, live);
	return placed.flatMap((g) => {
		const l = state.letters[g.index]!;
		if (!l.at) return [];
		const m = matrixOf(g);
		const o = laid[g.index]!.origin;
		const [tx, ty] = [g.local[0] - o[0], g.local[1] - o[1]];
		const drawn = [
			m[0]!,
			m[1]!,
			m[0]! * tx + m[1]! * ty + m[2]!,
			m[3]!,
			m[4]!,
			m[3]! * tx + m[4]! * ty + m[5]!,
			m[6]!,
			m[7]!,
			m[6]! * tx + m[7]! * ty + m[8]!,
		];
		const size = glyphSize(state.styles[l.style]!);
		const box = l.ink ?? ([l.at[0], l.at[2] - size, l.at[0] + l.at[1], l.at[2]] as const);
		return [{ box, line: l.line, toDrawn: drawn, offset: l.offset }];
	});
}
