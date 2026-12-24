// In and Out animations of plain text (`AnimatedText` in `packages/compositions/src/layers/TextLayer.tsx`): the text is
// cut into characters, words or lines, laid out once, and every piece is drawn as its own box on whole pixels.
// anime-allow: pure functions of the frame number, the same ones the layer components draw with
import {
	type ActiveTextAnimation,
	activeTextAnimation,
	hash32,
	REST_UNIT_VALUES,
	segmentText,
	type TextAnimationImpl,
	textAnimationImpl,
	textAnimationUnit,
	type UnitValues,
	valuesAt,
} from '@jasper/motion/text';
import type { RenderTextAnimation, TextBox, TextContent } from '@jasper/project';
import { type FaceList, FontTable } from './fonts.ts';
import type { MeasureScene } from './measure.ts';
import type { Box4, FillBox, PieceScene, StyleScene, TextScene, UnitScene, UnitsScene } from './scene.ts';
import { rgba, StyleTable, styledPieces, styleScene, tidy } from './style.ts';
import { backgroundOf, textScene } from './text.ts';

type Side = 'in' | 'out';
type Box = { left: number; top: number; right: number; bottom: number };

/** Part of a unit in one style, in its measured box (whole pixels). */
type Piece = {
	text: string;
	style: number;
	/** Characters, for the letter spacing an animation adds. */
	count: number;
	rtl: boolean;
	box: Box;
	/** Below the top of the box. */
	ascent: number;
};

type Cut = {
	unit: 'char' | 'word' | 'line';
	/** Pieces of every character or word. */
	units: Piece[][];
	lineOf: number[];
	lines: number;
};

export type LegacyPayload = {
	kind: 'animation';
	rest: TextScene;
	fonts: string[];
	/** As drawn, with the size and tracking the document has. */
	styles: { drawn: StyleScene; size: number; tracking: number }[];
	cuts: { in?: Cut; out?: Cut };
	animation: RenderTextAnimation;
	seeds: { in: number; out: number };
	box: { width: number; height: number };
	duration: number;
	fps: number;
	caret: [number, number, number, number];
	background?: FillBox;
};

const PARAGRAPH = /\r\n|[\n\r\u0085\u2029]/g;
/** First strong character (UAX #9, P2): group 1 = right-to-left. */
const STRONG =
	/(\u200F|\u061C|(?=\p{L})[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}])|\u200E|\p{L}/u;

function directions(text: string): { end: number; rtl: boolean }[] {
	const out: { end: number; rtl: boolean }[] = [];
	let from = 0;
	const add = (to: number, end: number) => out.push({ end, rtl: !!STRONG.exec(text.slice(from, to))?.[1] });
	for (const m of text.matchAll(PARAGRAPH)) {
		add(m.index, m.index + m[0].length);
		from = m.index + m[0].length;
	}
	add(text.length, Number.POSITIVE_INFINITY);
	return out;
}

const union = (list: readonly Box[]): Box => ({
	left: Math.min(...list.map((b) => b.left)),
	top: Math.min(...list.map((b) => b.top)),
	right: Math.max(...list.map((b) => b.right)),
	bottom: Math.max(...list.map((b) => b.bottom)),
});

async function cut(
	impl: TextAnimationImpl,
	params: Record<string, unknown>,
	rest: TextScene,
	direction: TextContent['style']['direction'],
	measure: MeasureScene,
): Promise<Cut> {
	const block = rest.blocks[0]!;
	const { text } = block;
	const spans = block.spans ?? [{ from: 0, to: text.length, style: block.style }];
	const paragraphs = direction === 'auto' ? directions(text) : [];
	const rtlAt = (at: number) =>
		direction === 'auto' ? !!paragraphs.find((p) => at < p.end)?.rtl : direction === 'rtl';
	const unit = textAnimationUnit(impl, params, text);
	const found: { unit: number; from: number; to: number; style: number }[] = [];
	let at = 0;
	for (const seg of segmentText(text, unit === 'line' ? 'word' : unit)) {
		const end = at + seg.text.length;
		if (seg.unitIndex >= 0)
			for (const s of spans) {
				const [from, to] = [Math.max(at, s.from), Math.min(end, s.to)];
				if (from < to) found.push({ unit: seg.unitIndex, from, to, style: s.style });
			}
		at = end;
	}
	const flow: TextScene = { ...rest, blocks: [{ ...block, apart: true }] };
	const m = await measure(flow, [found.map((f) => [f.from, f.to])]);
	const units: Piece[][] = [];
	found.forEach((f, i) => {
		const c = m.cells[i];
		units[f.unit] ??= [];
		if (!c) return;
		const [ascent, descent] = m.metrics[f.style]!;
		const top = Math.round(c[2] - ascent);
		const piece = text.slice(f.from, f.to);
		units[f.unit]!.push({
			text: piece,
			style: f.style,
			count: segmentText(piece, 'char').length,
			rtl: rtlAt(f.from),
			box: { left: Math.round(c[0]), top, right: Math.round(c[0] + c[1]), bottom: top + ascent + descent },
			ascent,
		});
	});
	// Lines as the first pieces lie: a new one starts where a middle is below everything of the line before.
	const lineOf: number[] = [];
	let line = -1;
	let bottom = Number.NEGATIVE_INFINITY;
	for (const u of units) {
		const b = u?.[0]?.box;
		if (b && (line < 0 || (b.top + b.bottom) / 2 > bottom)) {
			line++;
			bottom = b.bottom;
		} else if (b) bottom = Math.max(bottom, b.bottom);
		lineOf.push(Math.max(0, line));
	}
	return { unit, units: Array.from(units, (u) => u ?? []), lineOf, lines: line + 1 };
}

export async function legacyPayload(
	clip: { clipId: string; duration: number },
	source: { text: TextContent; box: TextBox; animation: RenderTextAnimation },
	fps: number,
	faces: FaceList,
	measure: MeasureScene,
): Promise<LegacyPayload | null> {
	const { text, box, animation } = source;
	const rest = textScene({ text, box }, faces);
	const cuts: LegacyPayload['cuts'] = {};
	for (const side of ['in', 'out'] as const) {
		const a = animation[side];
		const impl = a && a.frames > 0 ? textAnimationImpl(a) : undefined;
		if (impl) cuts[side] = await cut(impl, a!.params, rest, text.style.direction, measure);
	}
	if (!cuts.in && !cuts.out) return null;
	// The scene's styles in the order `textScene` made them, with the numbers an animation needs.
	const fonts = new FontTable(faces);
	const table = new StyleTable();
	const styles: LegacyPayload['styles'] = [];
	const known = (s: TextContent['style'], drawn: StyleScene) => {
		const i = table.add(drawn);
		styles[i] ??= { drawn, size: s.sizePx, tracking: s.trackingEm || 0 };
	};
	known(text.style, styleScene(text.style, fonts));
	const inherited = tidy((text.style.trackingEm || 0) * text.style.sizePx);
	for (const p of styledPieces(text))
		known(p.style, { ...styleScene(p.style, fonts), ...(p.tracks ? {} : { spacing: inherited }) });
	const background = backgroundOf(text, box);
	return {
		kind: 'animation',
		rest,
		fonts: rest.fonts,
		styles,
		cuts,
		animation,
		seeds: { in: hash32(clip.clipId, 'text-anim', 'in'), out: hash32(clip.clipId, 'text-anim', 'out') },
		box: { width: box.width, height: box.height },
		duration: clip.duration,
		fps,
		caret: rgba(text.style.fill),
		...(background ? { background } : {}),
	};
}

type Played = {
	active: ActiveTextAnimation;
	impl: TextAnimationImpl;
	cut: Cut;
	values: readonly UnitValues[];
};

/** Builds by payload and side: a timeline is made once and asked for every frame. */
const builds = new WeakMap<LegacyPayload, Partial<Record<Side, ReturnType<TextAnimationImpl['build']>>>>();

/** The animation playing at a clip-local frame; null = the text rests. */
function playing(p: LegacyPayload, local: number): Played | null {
	const active = activeTextAnimation(p.animation, local, p.duration, p.fps);
	const cut = active && p.cuts[active.side];
	const impl = active && textAnimationImpl(active.animator);
	if (!cut || !impl) return null;
	const made = builds.get(p) ?? {};
	builds.set(p, made);
	made[active.side] ??= impl.build({
		units: cut.unit === 'line' ? cut.lines : cut.units.length,
		lineOf: cut.lineOf,
		side: active.side,
		durationMs: active.durationMs,
		params: active.animator.params,
		seed: p.seeds[active.side],
		box: p.box,
	});
	return { active, impl, cut, values: valuesAt(made[active.side]!, active.ms) };
}

type Moved = {
	pieces: Piece[];
	box: Box;
	values: UnitValues;
	matrix: number[];
	clip?: Box4;
	hidden: boolean;
};

/** What moves as one: a line, or each character or word; with where it goes. */
function movedAt(p: LegacyPayload, { impl, cut, values }: Played): Moved[] {
	const sizeOf = (x: Piece) => p.styles[x.style]!.size;
	const masks = !!impl.lineMasks;
	const stroke = Math.max(
		0,
		...p.styles.flatMap((s) =>
			(s.drawn.strokes ?? []).map((k) =>
				k.position === 'outside' ? k.width : k.position === 'center' ? k.width / 2 : 0,
			),
		),
	);
	const out: Moved[] = [];
	for (let line = 0; line < cut.lines; line++) {
		const units = cut.units.flatMap((u, i) => (u.length && cut.lineOf[i] === line ? [i] : []));
		if (!units.length) continue;
		const all = units.flatMap((u) => cut.units[u]!);
		const size = Math.max(...all.map(sizeOf));
		const whole = union(all.map((x) => x.box));
		const [bx, by] = [Math.ceil(size + stroke), Math.ceil(size * 0.2 + stroke)];
		const height = whole.bottom - whole.top + 2 * by;
		const clip: Box4 = [whole.left - bx, whole.top - by, whole.right - whole.left + 2 * bx, height];
		const groups =
			cut.unit === 'line' ? [{ pieces: all, v: line }] : units.map((u) => ({ pieces: cut.units[u]!, v: u }));
		for (const { pieces, v } of groups) {
			const val = values[v] ?? REST_UNIT_VALUES;
			const box = union(pieces.map((x) => x.box));
			const spread = pieces.reduce((s, x) => s + val.letterSpacing * sizeOf(x) * x.count, 0) / 2;
			const angle = (val.rotate * Math.PI) / 180;
			const [c, s] = [Math.cos(angle) * val.scale, Math.sin(angle) * val.scale];
			const [cx, cy] = [(box.left + box.right) / 2, (box.top + box.bottom) / 2];
			const x = val.x - spread;
			const y = val.y + (masks ? (1 - val.reveal) * height : 0);
			out.push({
				pieces,
				box,
				values: val,
				matrix: [c, -s, cx + x - c * cx + s * cy, s, c, cy + y - s * cx - c * cy, 0, 0, 1],
				...(masks ? { clip } : {}),
				hidden: val.opacity <= 0 || (!masks && val.reveal < 1),
			});
		}
	}
	return out;
}

/** The scene at a clip-local frame. */
export function legacyAt(p: LegacyPayload, local: number): TextScene | UnitsScene {
	const now = playing(p, local);
	if (!now) return p.rest;
	const { active, impl, cut, values } = now;
	const table = new StyleTable();
	const units: UnitScene[] = [];
	for (const m of movedAt(p, now)) {
		if (m.hidden) continue;
		const em = m.values.letterSpacing;
		units.push({
			pieces: m.pieces.map((x): PieceScene => {
				const s = p.styles[x.style]!;
				const drawn = em ? { ...s.drawn, spacing: tidy((s.tracking + em) * s.size) } : s.drawn;
				return {
					text: x.text,
					style: table.add(drawn),
					x: x.box.left,
					y: x.box.top + x.ascent,
					...(x.rtl ? { rtl: true } : {}),
				};
			}),
			matrix: m.matrix.map(tidy),
			opacity: tidy(Math.min(1, Math.max(0, m.values.opacity))),
			// The browser blurs before it scales.
			...(m.values.blur > 0
				? {
						blur: [
							tidy(m.values.blur * Math.abs(m.values.scale)),
							tidy(m.values.blur * Math.abs(m.values.scale)),
						],
					}
				: {}),
			...(m.clip ? { clip: m.clip } : {}),
		});
	}
	const boxes = caretOf(p, active, impl, cut, values);
	return {
		type: 'units',
		fonts: p.fonts,
		styles: table.list.length ? table.list : [p.styles[0]!.drawn],
		units,
		order: 'apart',
		...(boxes ? { boxes } : {}),
		...(p.background ? { background: p.background } : {}),
	};
}

/** The typewriter's caret: after the last shown unit, or before the first one. */
function caretOf(
	p: LegacyPayload,
	active: ActiveTextAnimation,
	impl: TextAnimationImpl,
	cut: Cut,
	values: readonly UnitValues[],
): FillBox[] | undefined {
	const { params } = active.animator;
	const placed = cut.units.flatMap((u, i) => (u.length ? [i] : []));
	if (cut.unit === 'line' || !placed.length || !impl.caret?.(params)) return undefined;
	const lit = impl.caretVisible?.({
		params,
		side: active.side,
		ms: active.ms,
		durationMs: active.durationMs,
		fps: p.fps,
		units: cut.units.length,
		shown: values.filter((v) => v.reveal >= 1).length,
	});
	if (lit === false) return undefined;
	const last = placed.filter((u) => (values[u] ?? REST_UNIT_VALUES).reveal >= 1).at(-1);
	const anchor = cut.units[last ?? placed[0]!]!;
	const box = union(anchor.map((x) => x.box));
	const width = Math.max(2, Math.round(p.styles[0]!.size * 0.06));
	const right = (last !== undefined) !== anchor[0]!.rtl;
	const x = right ? box.right : box.left - width;
	return [{ rect: [x, box.top, width, box.bottom - box.top], color: p.caret, radius: 0 }];
}

/** Where the animation puts what lies in each box at rest (null = not drawn); null = the text rests. */
export function legacyBoxes(
	p: LegacyPayload,
	local: number,
): { box: Box; toDrawn: number[] | null }[] | null {
	const now = playing(p, local);
	return now && movedAt(p, now).map((m) => ({ box: m.box, toDrawn: m.hidden ? null : m.matrix }));
}
