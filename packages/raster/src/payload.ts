// A clip as the rasteriser's work: a payload that says what its picture shows (without its place in the frame, its opacity
// or its effects), the rectangle everything it ever paints lies in, and the scenes of any of its frames.
import {
	appearanceWantsTextSpans,
	buildTextSpans,
	clipPictureTime,
	expressionBindingOf,
	type FxTextSpans,
	fpsOf,
	hasActiveExpression,
	legacyAnimators,
	needsTypeset,
	type Rational,
	type RenderVisualClip,
	type TextRun,
	TITLE_LOOK_EFFECT_ID,
	textRunAt,
} from '@jasper/project';
import { type CaptionsPayload, captionsAt, captionsPayload } from './captions.ts';
import type { FaceList } from './fonts.ts';
import { type LegacyPayload, legacyAt, legacyBoxes, legacyPayload } from './legacy.ts';
import type { MeasureScene } from './measure.ts';
import { RasterRefusal } from './refusal.ts';
import type { Box4, Measured, Scene } from './scene.ts';
import { type ShapePayload, shapeAt } from './shapes.ts';

import { textScene } from './text.ts';
import {
	type Letter,
	type Missing,
	type TypesetPayload,
	typesetAt,
	typesetLetters,
	typesetPayload,
} from './typeset.ts';

export type RasterPayload =
	/** The picture does not change with time. */
	{ kind: 'still'; scene: Scene } | TypesetPayload | LegacyPayload | CaptionsPayload | ShapePayload;

/** A clip-local frame and the content time (flicks) it shows. */
export type RasterFrame = { local: number; content: number };

export type RasterContext = { fonts: FaceList; fps: Rational; measure: MeasureScene };

export type RasterPicture = {
	producer: 'text' | 'captions' | 'shape';
	payload: RasterPayload;
	/** Whole layer pixels that hold everything of every frame. */
	rect: Box4;
	animated: boolean;
	/** The letters of the text at a clip-local frame, for a look that reads them. */
	spans?: (local: number) => FxTextSpans | undefined;
};
export type RasterRefused = { refused: string; detail: string };

/** Longest clip, in frames, whose every frame is laid out to find what it covers. */
const MAX_FRAMES = 20_000;

/** The scene of a payload at a frame. `scale`: picture pixels per layer pixel. */
export function sceneAt(p: RasterPayload, f: RasterFrame, scale: number): Scene {
	switch (p.kind) {
		case 'still':
			return p.scene;
		case 'typeset':
			return typesetAt(p, f.content);
		case 'animation':
			return legacyAt(p, f.local);
		case 'captions':
			return captionsAt(p, f.local);
		case 'shape':
			return shapeAt(p, f.content, scale);
	}
}

/** The scenes of several frames, equal ones once: frame `i` shows `scenes[at[i]]`. */
export function scenesOf(
	p: RasterPayload,
	frames: readonly RasterFrame[] | null,
	scale: number,
): { scenes: Scene[]; at: number[] } {
	if (!frames || p.kind === 'still') {
		const scene = sceneAt(p, { local: 0, content: 0 }, scale);
		return { scenes: [scene], at: (frames ?? [0]).map(() => 0) };
	}
	const scenes: Scene[] = [];
	const seen = new Map<string, number>();
	const at = frames.map((f) => {
		const scene = sceneAt(p, f, scale);
		const key = JSON.stringify(scene);
		let i = seen.get(key);
		if (i === undefined) {
			i = scenes.push(scene) - 1;
			seen.set(key, i);
		}
		return i;
	});
	return { scenes, at };
}

/** The clip as a picture of the rasteriser, or why the caller must draw it another way. */
export async function rasterPicture(
	clip: RenderVisualClip,
	ctx: RasterContext,
): Promise<RasterPicture | RasterRefused> {
	try {
		return await pictureOf(clip, ctx);
	} catch (e) {
		if (e instanceof RasterRefusal) return { refused: e.code, detail: e.message };
		throw e;
	}
}

/** An expression decides values only its own engine can compute. */
function refuseExpressions(v: unknown): void {
	if (!v || typeof v !== 'object') return;
	if (expressionBindingOf(v) || hasActiveExpression(v as Parameters<typeof hasActiveExpression>[0]))
		throw new RasterRefusal('expression', 'a value driven by an expression');
	for (const x of Object.values(v)) refuseExpressions(x);
}

async function pictureOf(clip: RenderVisualClip, ctx: RasterContext): Promise<RasterPicture> {
	const { source } = clip;
	let list: RasterFrame[] | undefined;
	const frames = () => (list ??= framesOf(clip, ctx.fps));
	if ('text' in source) {
		refuseExpressions([source.text, source.animators, source.pathOptions, source.moreOptions]);
		const fps = fpsOf(ctx.fps);
		const animated = (source.animation?.in?.frames ?? 0) > 0 || (source.animation?.out?.frames ?? 0) > 0;
		let payload: RasterPayload | null = null;
		if (needsTypeset(source) || source.sourceTextKeyframes?.length) {
			const animators = [
				...legacyAnimators(clip as Parameters<typeof legacyAnimators>[0], source.animation, fps),
				...(source.animators ?? []),
			];
			refuseExpressions(clip.masks);
			payload = await withWidths(
				await typesetPayload(clip, source, animators, ctx.fonts, ctx.measure),
				frames(),
				ctx.measure,
			);
		} else if (animated)
			payload = await legacyPayload(
				clip,
				{ text: source.text, box: source.box, animation: source.animation! },
				fps,
				ctx.fonts,
				ctx.measure,
			);
		payload ??= { kind: 'still', scene: textScene(source, ctx.fonts) };
		const look = clip.effects.find((fx) => fx.effectId === TITLE_LOOK_EFFECT_ID)?.appearance;
		const wants = appearanceWantsTextSpans(look, source.text.runs);
		const spans = wants ? await spansOf(payload, clip, source, ctx) : undefined;
		return {
			producer: 'text',
			...(await covered(payload, frames, ctx.measure)),
			...(spans ? { spans } : {}),
		};
	}
	if ('captions' in source) {
		const payload = captionsPayload(source.captions, clip.intrinsicBox, ctx.fonts);
		return { producer: 'captions', ...(await covered(payload, frames, ctx.measure)) };
	}
	if ('shape' in source) {
		refuseExpressions(source.shape);
		const { width, height } = clip.intrinsicBox;
		const payload: ShapePayload = { kind: 'shape', shape: source.shape, box: { width, height } };
		return { producer: 'shape', ...(await covered(payload, frames, ctx.measure)) };
	}
	throw new RasterRefusal('unsupported-kind', `${clip.kind} clips`);
}

/** Every frame the clip can show, handles included. */
function framesOf(clip: RenderVisualClip, fps: Rational): RasterFrame[] {
	const first = -(clip.headHandle ?? 0);
	const last = clip.duration + (clip.tailHandle ?? 0);
	if (last - first > MAX_FRAMES) return [];
	return Array.from({ length: Math.max(1, last - first) }, (_, i) => ({
		local: first + i,
		content: clipPictureTime(clip, clip.start + first + i, fps),
	}));
}

/** The whole pixels that hold everything painted. */
export function rectAround(inks: readonly Pick<Measured, 'ink'>[]): Box4 {
	let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
	for (const { ink } of inks) {
		if (!ink) continue;
		x0 = Math.min(x0, ink[0]);
		y0 = Math.min(y0, ink[1]);
		x1 = Math.max(x1, ink[0] + ink[2]);
		y1 = Math.max(y1, ink[1] + ink[3]);
	}
	if (x0 > x1) return [0, 0, 1, 1];
	// A pixel of room for soft edges, and one for hinting.
	const [x, y] = [Math.floor(x0) - 2, Math.floor(y0) - 2];
	return [x, y, Math.ceil(x1) + 2 - x, Math.ceil(y1) + 2 - y];
}

/** What the frames paint, all together, and whether they differ. A picture that never changes becomes a still one. */
async function covered(
	payload: RasterPayload,
	all: () => readonly RasterFrame[],
	measure: MeasureScene,
): Promise<{ payload: RasterPayload; rect: Box4; animated: boolean }> {
	const frames = payload.kind === 'still' ? null : all();
	if (frames && !frames.length)
		throw new RasterRefusal('too-long', `an animated clip of more than ${MAX_FRAMES} frames`);
	const { scenes } = scenesOf(payload, frames, 1);
	const inks = await Promise.all(scenes.map((s) => measure(s)));
	const rect = rectAround(inks);
	// A tapered stroke is sampled for the scale it is drawn at: its scene is made then.
	const still = payload.kind === 'still' || (scenes.length === 1 && payload.kind !== 'shape');
	return {
		payload: still ? { kind: 'still', scene: scenes[0]! } : payload,
		rect,
		animated: scenes.length > 1,
	};
}

/** Measures the characters that animators put in place of others. */
async function withWidths(
	p: TypesetPayload,
	frames: readonly RasterFrame[],
	measure: MeasureScene,
): Promise<TypesetPayload> {
	const missing = new Map<string, Missing>();
	for (const f of frames) typesetAt(p, f.content, missing);
	await Promise.all(
		[...missing.values()].map(async ({ name, style, text }) => {
			const m = await measure({
				type: 'text',
				fonts: p.fonts,
				styles: [style],
				blocks: [{ text, style: 0, width: 0, wrap: false, align: 'left', direction: 'ltr' }],
			});
			p.widths[name] = m.width;
		}),
	);
	return p;
}

/** The letters of a text for its look (`packages/compositions/src/layers/text/spans.ts`). */
async function spansOf(
	payload: RasterPayload,
	clip: RenderVisualClip,
	source: Extract<RenderVisualClip['source'], { text: unknown }>,
	ctx: RasterContext,
): Promise<(local: number) => FxTextSpans | undefined> {
	const finish = (offset: number) => {
		const f = source.text.runs?.length ? textRunAt(source.text.runs as TextRun[], offset)?.finish : undefined;
		return f ? { finish: f } : {};
	};
	if (payload.kind === 'typeset')
		return memo((local) =>
			buildTextSpans(
				typesetLetters(payload, clipPictureTime(clip, clip.start + local, ctx.fps)).map(
					({ offset, ...l }) => ({ ...l, ...finish(offset) }),
				),
			),
		);
	const rest = (await typesetPayload(clip, source, [], ctx.fonts, ctx.measure)).states[0]!.letters;
	const glyphs = rest.filter((l) => l.ink && l.at);
	const still = glyphs.map((l) => ({ box: l.ink!, line: l.line, ...finish(l.offset) }));
	return memo((local) => {
		const boxes = payload.kind === 'animation' ? legacyBoxes(payload, local) : null;
		if (!boxes) return buildTextSpans(still);
		const middle = (l: Letter) => [l.at![0] + l.at![1] / 2, (l.ink![1] + l.ink![3]) / 2] as const;
		return buildTextSpans(
			glyphs.flatMap((l, i) => {
				const [x, y] = middle(l);
				const u = boxes.find(({ box }) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
				if (!u) return [still[i]!];
				return u.toDrawn ? [{ ...still[i]!, toDrawn: u.toDrawn }] : [];
			}),
		);
	});
}

function memo(f: (local: number) => FxTextSpans | null): (local: number) => FxTextSpans | undefined {
	const seen = new Map<number, FxTextSpans | undefined>();
	return (local) => {
		if (!seen.has(local)) {
			if (seen.size > 512) seen.clear();
			seen.set(local, f(local) ?? undefined);
		}
		return seen.get(local);
	};
}
