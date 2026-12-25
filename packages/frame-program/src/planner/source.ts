// The picture of a clip at a clip-local frame, before its effects and its Motion: which source, which moment of it, and
// the rectangle of the layer it fills.
import {
	activeRemap,
	canonicalJson,
	clipPictureTime,
	FLICKS_PER_SECOND,
	FLOW_BLOCK,
	FLOW_RADIUS,
	type FramePick,
	type FxTextSpans,
	fileTimeOf,
	flicksPerFrame,
	type MediaHandle,
	pyramidLevels,
	type RenderVisualClip,
	remapSourceAt,
	renderBars,
	renderCountingLeader,
} from '@jasper/project';
import { EMPTY, type ResourceRef } from '../contract.ts';
import { retimeSizes } from '../layers/timing.ts';
import {
	FLOW_FINE_FS,
	FLOW_HALF_FS,
	FLOW_LUMA_FS,
	FLOW_MATCH_FS,
	FLOW_MEDIAN_FS,
	flowInterpFs,
	frameBlendFs,
} from '../shaders/flow.ts';
import { INGEST_FS } from '../shaders/layer.ts';
import { Bakes } from './bakes.ts';
import { type ChainScene, imageSource } from './chain.ts';
import type { Rect, Size } from './emit.ts';
import { type VideoFile, videoFile } from './media.ts';
import { uniform } from './plan-passes.ts';

export type SourcePicture = {
	ref: ResourceRef;
	/** Pixels of the texture. */
	size: Size;
	/** The rectangle of the layer it is stretched over, layer px. */
	rect: Rect;
	opaque: boolean;
};

export type SourceScene = ChainScene & {
	/** A nested sequence's finished frame. */
	nest(clip: RenderVisualClip, frame: number): SourcePicture | null;
};

/** What a clip shows, prepared once. */
export type ClipSource = {
	/** The clip-local frame must be the one whose picture is shown (`pictureLocalFrame` applied). */
	at(local: number): SourcePicture | null;
	/** Every frame is opaque over the whole box. */
	opaque: boolean;
	color?: readonly [number, number, number, number];
	/** The measured box of the layer. */
	box?: { width: number; height: number };
	spans?(local: number): FxTextSpans | undefined;
	refused?: { feature: string; detail: string };
};

const refused = (feature: string, detail = ''): ClipSource => ({
	at: () => null,
	opaque: false,
	refused: { feature, detail },
});

/** Media time in flicks a clip shows at a clip-local frame, before the file's own time map. */
export function mediaFlicks(clip: RenderVisualClip, local: number, scene: Pick<ChainScene, 'doc'>): number {
	const t = clipPictureTime(clip, clip.start + local, scene.doc.settings.fps);
	const remap = activeRemap(clip);
	return remap ? Math.max(0, remapSourceAt(remap, t)) : t;
}

export function clipSource(scene: SourceScene, clip: RenderVisualClip): ClipSource {
	const s = clip.source;
	const { env, doc } = scene;
	if (clip.baked) return refused('baked layer', 'a pre-rendered layer is a stand-in for this very program');
	const { width, height } = clip.intrinsicBox;
	const box: Rect = [0, 0, width, height];
	if ('unsupported' in s) return refused('source', s.unsupported);
	if ('mediaId' in s) {
		const m = doc.media[s.mediaId];
		if (!m) return refused('media', `${s.mediaId} is offline`);
		if (clip.kind === 'model') return refused('3D model');
		if (m.lottie || m.vector) return baked(scene, clip);
		if (clip.kind === 'video') return video(scene, clip, s.mediaId, m, box);
		if (clip.kind === 'animated-image') {
			const facts = env.facts(s.mediaId, doc.settings.fps, m.height ?? 1080);
			if (!facts.frames) return refused('animated image', 'its frames are not known');
			const file = videoFile(env.emit, s.mediaId, m, facts, !!clip.loop);
			const { def } = file;
			return {
				opaque: def.opaque,
				at: (local) => ({
					ref: file.at(fileTimeOf(clip.mediaTime, mediaFlicks(clip, local, scene))),
					size: def,
					rect: box,
					opaque: def.opaque,
				}),
			};
		}
		const source = imageSource(env, s.mediaId, m);
		const picture = { size: { width: m.width ?? 1, height: m.height ?? 1 }, rect: box, opaque: !m.alpha };
		return { opaque: !m.alpha, at: () => ({ ...picture, ref: env.emit.use(source) }) };
	}
	if ('color' in s) {
		const picture = { size: { width: 1, height: 1 }, rect: box, opaque: s.color[3] >= 1 };
		return {
			opaque: picture.opaque,
			color: s.color,
			at: () => ({ ...picture, ref: solid(scene, s.color) }),
		};
	}
	if ('generator' in s) return generator(scene, clip, s.generator, box);
	if ('nest' in s) {
		const F = flicksPerFrame(s.nest.snapshot.settings.fps);
		return {
			opaque: false,
			at: (local) => {
				const p = scene.nest(clip, Math.floor(mediaFlicks(clip, local, scene) / F + 1e-6));
				return p && { ...p, rect: box };
			},
		};
	}
	if ('composition' in s) {
		const c = s.composition;
		const url = c.prerender?.masterUrl;
		if (!c.bundle || !c.info) return refused('composition', `${c.compositionId} is missing`);
		if (!url) return baked(scene, clip);
		const facts = env.fileFacts(url, doc.settings.fps, c.canvas.height);
		const first = clip.start - (clip.headHandle ?? 0);
		const start = c.prerender?.startFrame ?? first;
		const source = env.emit.source(`file:${url}`, () => ({
			kind: 'video',
			mediaId: c.mediaId,
			file: url,
			width: c.canvas.width,
			height: c.canvas.height,
			opaque: false,
			color: facts.color,
			alpha: 'straight',
			rotation: 0,
			store: env.emit.deep && facts.color.bitDepth > 8 ? 'rgba16f' : 'rgba8',
		}));
		const F = flicksPerFrame(doc.settings.fps);
		return {
			opaque: false,
			at: (local) => {
				const n = clip.start + local - start;
				if (n < 0) return null;
				const index = facts.frames ? Math.min(facts.frames - 1, n) : n;
				return {
					ref: env.emit.use(source, 'nearest', index, Math.round(index * F)),
					size: c.canvas,
					rect: box,
					opaque: false,
				};
			},
		};
	}
	return baked(scene, clip);
}

/** One premultiplied colour (straight, 0…1) with the 8-bit values a picture stores. */
export function solid(scene: ChainScene, c: readonly [number, number, number, number]): ResourceRef {
	const { emit } = scene.env;
	return emit.use(
		emit.source(`solid:${c.join(',')}`, () => ({
			kind: 'solid',
			color: [c[0] * c[3], c[1] * c[3], c[2] * c[3], c[3]],
			width: 1,
			height: 1,
			opaque: c[3] >= 1,
		})),
	);
}

/** Bars and Tone and the counting leader: their pixels come from the pure rasterisers the export has always used. */
function generator(
	scene: SourceScene,
	clip: RenderVisualClip,
	g: Extract<RenderVisualClip['source'], { generator: unknown }>['generator'],
	rect: Rect,
): ClipSource {
	const { env, fps } = scene;
	const width = Math.max(1, Math.round(rect[2] * env.scale));
	const height = Math.max(1, Math.round(rect[3] * env.scale));
	const picture = { size: { width, height }, rect, opaque: true };
	const id = canonicalJson([g, width, height]);
	return {
		opaque: true,
		at: (local) => {
			if (g.kind === 'bars')
				return { ...picture, ref: env.emit.picture(id, picture.size, true, () => renderBars(width, height)) };
			const n = Math.round((mediaFlicks(clip, local, scene) * fps) / FLICKS_PER_SECOND);
			const draw = () => renderCountingLeader(width, height, n / fps, g.style, 1 / fps);
			return { ...picture, ref: env.emit.picture(`${id}:${n}`, picture.size, false, draw) };
		},
	};
}

/** The largest side of a picture asked larger than its layer. */
const MAX_BAKE_SIDE = 8192;

/**
 * Pixels per layer pixel that show a layer sharp: the largest Motion scale over the clip. An effect chain draws in layer
 * pixels, and a scale set by an expression is not known ahead: 1.
 */
function density(clip: RenderVisualClip, rect: Rect): number {
	const tr = clip.transform;
	if (!tr || clip.threeD || clip.masks?.length || clip.effects.some((e) => e.enabled)) return 1;
	let k = 0;
	for (const a of tr.uniformScale ? [tr.scale] : [tr.scale, tr.scaleWidth]) {
		if (!a || (a.expression && a.expression.enabled !== false)) return 1;
		for (const v of a.keyframes.length ? a.keyframes : [a]) k = Math.max(k, Math.abs(v.value) / 100);
	}
	return Math.min(k || 1, MAX_BAKE_SIDE / Math.max(rect[2], rect[3], 1));
}

function baked(scene: SourceScene, clip: RenderVisualClip): ClipSource {
	const { env, doc } = scene;
	const p = env.bakes.picture(clip);
	if ('refused' in p) return refused(clip.kind, p.refused);
	const scale = p.scale ?? env.scale * density(clip, p.rect);
	const bakes = new Bakes(env.emit, env.bakes, clip, p, scale, (local) =>
		clipPictureTime(clip, clip.start + local, doc.settings.fps),
	);
	const size = {
		width: Math.max(1, Math.ceil(p.rect[2] * scale)),
		height: Math.max(1, Math.ceil(p.rect[3] * scale)),
	};
	// The picture has whole pixels: it covers a little more than the rectangle asked at another scale.
	const rect: Rect = [p.rect[0], p.rect[1], size.width / scale, size.height / scale];
	return {
		opaque: false,
		...(p.box ? { box: { width: p.box[0], height: p.box[1] } } : {}),
		...(p.spans ? { spans: p.spans } : {}),
		at: (local) => ({ ref: bakes.at(local), size, rect, opaque: false }),
	};
}

function video(
	scene: SourceScene,
	clip: RenderVisualClip,
	mediaId: string,
	m: MediaHandle,
	box: Rect,
): ClipSource {
	const { env, doc } = scene;
	const rate = clip.retime?.mediaRate ?? m.frameRate ?? doc.settings.fps;
	const facts = env.facts(mediaId, rate, m.height ?? 1080);
	const file = videoFile(env.emit, mediaId, m, facts, false);
	const { def } = file;
	const mode = clip.retime?.interpolation ?? 'frame-sampling';
	const opaque = def.opaque;
	return {
		opaque,
		at: (local) => {
			const t = Math.max(0, fileTimeOf(clip.mediaTime, mediaFlicks(clip, local, scene)));
			if (mode !== 'frame-sampling') {
				const pick = file.pick(t, mode);
				if (!pick)
					env.emit.refuse(clip.clipId, mode, 'the timestamps of this variable-frame-rate file are not known');
				else if (pick.w > 0) return { ...between(scene, file, pick, m, mode), rect: box, opaque };
				else return { ref: file.frame(pick.a), size: def, rect: box, opaque };
			}
			return { ref: file.at(t), size: def, rect: box, opaque };
		},
	};
}

/** A picture between two decoded ones: Frame Blending, or Optical Flow (compositions/src/retime/flow-gl.ts). */
function between(
	scene: ChainScene,
	file: VideoFile,
	pick: FramePick,
	m: MediaHandle,
	mode: 'frame-blending' | 'optical-flow',
): { ref: ResourceRef; size: Size } {
	const { emit } = scene.env;
	const sizes = retimeSizes(m, false);
	const size = { width: sizes.decode.w, height: sizes.decode.h };
	const label = mode;
	const { w: aw, h: ah } = sizes.analysis;
	// Too small a picture has no motion to find: the CPU reference gives a zero field, which is a blend.
	const blend = mode === 'frame-blending' || aw < FLOW_BLOCK || ah < FLOW_BLOCK;
	const dims = (name: string, w: number, h: number) => uniform(name, w, h);
	const frame = (i: number): ResourceRef => {
		const ref = file.frame(i);
		// The flow programs read texels by their number: a real picture of another size (a proxy) must not reach them.
		if (blend) return ref;
		return emit.pass({
			label: `${label}#size`,
			fragment: INGEST_FS,
			size,
			inputs: { u_in: { ref } },
			uniforms: [[dims('u_size', size.width, size.height), uniform('u_rect', 0, 0, size.width, size.height)]],
		});
	};
	const near = (ref: ResourceRef) => ({ ref, filter: 'nearest' as const });
	const a = near(frame(pick.a));
	const b = near(frame(pick.b));
	if (blend)
		return {
			size,
			ref: emit.pass({
				label: `${label}#blend`,
				fragment: frameBlendFs(true),
				size,
				inputs: { uA: { ref: a.ref }, uB: { ref: b.ref } },
				uniforms: [[dims('uSize', size.width, size.height), uniform('uW', pick.w), uniform('uOne', 0)]],
			}),
		};
	const cols = Math.max(1, Math.ceil(aw / FLOW_BLOCK));
	const rows = Math.max(1, Math.ceil(ah / FLOW_BLOCK));
	const grid = { width: cols, height: rows };
	const kd = Math.max(1, Math.round(size.width / aw));
	const float = 'rgba32f' as const;
	const levels = [
		{
			width: aw,
			height: ah,
			ref: emit.pass({
				label: `${label}#luma`,
				fragment: FLOW_LUMA_FS,
				format: float,
				size: { width: aw, height: ah },
				inputs: { uA: a, uB: b },
				uniforms: [[dims('uSrc', size.width, size.height), uniform('uK', kd)]],
			}),
		},
	];
	for (let i = 1; i < pyramidLevels(aw, ah); i++) {
		const p = levels[i - 1]!;
		const s = { width: Math.max(1, p.width >> 1), height: Math.max(1, p.height >> 1) };
		levels.push({
			...s,
			ref: emit.pass({
				label: `${label}#half${i}`,
				fragment: FLOW_HALF_FS,
				format: float,
				size: s,
				inputs: { uP: near(p.ref) },
				uniforms: [[dims('uSize', p.width, p.height)]],
			}),
		});
	}
	const top = levels.length - 1;
	let vectors: ResourceRef = EMPTY;
	for (let level = top; level >= 0; level--) {
		const lv = levels[level]!;
		const k = 2 ** level;
		vectors = emit.pass({
			label: `${label}#match${level}`,
			fragment: FLOW_MATCH_FS,
			format: float,
			size: grid,
			inputs: { uLevel: near(lv.ref), uPrev: near(vectors) },
			uniforms: [
				[
					dims('uLevelSize', lv.width, lv.height),
					dims('uGrid', cols, rows),
					uniform('uK', k),
					uniform('uLbs', Math.max(Math.floor(FLOW_BLOCK / k), 4)),
					uniform('uR', level === top ? FLOW_RADIUS : 1),
					uniform('uTop', level === top ? 1 : 0),
					uniform('uBs', FLOW_BLOCK),
				],
			],
		});
	}
	const fine = emit.pass({
		label: `${label}#fine`,
		fragment: FLOW_FINE_FS,
		format: float,
		size: grid,
		inputs: { uLevel: near(levels[0]!.ref), uVec: near(vectors) },
		uniforms: [[dims('uLevelSize', aw, ah), uniform('uBs', FLOW_BLOCK)]],
	});
	const flow = emit.pass({
		label: `${label}#median`,
		fragment: FLOW_MEDIAN_FS,
		format: float,
		size: grid,
		inputs: { uFine: near(fine) },
		uniforms: [[dims('uGrid', cols, rows)]],
	});
	return {
		size,
		ref: emit.pass({
			label: `${label}#between`,
			fragment: flowInterpFs(true),
			size,
			inputs: { uA: a, uB: b, uFlow: near(flow) },
			uniforms: [
				[
					dims('uSize', size.width, size.height),
					dims('uGrid', cols, rows),
					uniform('uK', kd),
					uniform('uBlock', FLOW_BLOCK),
					uniform('uW', pick.w),
				],
			],
		}),
	};
}
