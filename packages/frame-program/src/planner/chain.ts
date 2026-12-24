// The effect stack of a layer at a frame as passes: the plan (fx/plan.ts), the canvas layout, one `FxEffectPlan` per
// shader effect, baked LUTs for colour runs, masks, time samples and media inputs. The semantics are those of
// compositions/src/fx/stage.ts and fx/effects.ts, which do the same with React, canvases and WebGL objects.
import {
	bakeColorRun,
	bakeLut,
	colorRunKey,
	cropMayFeather,
	defaultEffectRegistry,
	type EffectSpec,
	effectParamMetric,
	FLICKS_PER_SECOND,
	FX_MAX_CANVAS,
	type FxClipInfo,
	type FxEffectPlan,
	type FxFrameContext,
	type FxLayerMask,
	type FxParamsAt,
	type FxStepTime,
	type FxStructures,
	type FxTextSpans,
	type FxUniform,
	flattenLut,
	flattenPath,
	fxBuiltinUniforms,
	fxClipProgress,
	fxFrameOffset,
	fxOffsetBuiltins,
	fxParamsAtFn,
	fxSeed,
	fxStackTime,
	hashString,
	type Lut,
	MASK_DATA_WIDTH,
	type MediaHandle,
	maskFragmentShader,
	mediaFrameAt,
	mediaParamId,
	planGpuEffect,
	type RenderSnapshot,
	type RenderVisualClip,
	type ResolvedEffect,
	type ResolvedLayerProps,
	type ResolvedMask,
	rotoFrameState,
	titleLookStructure,
	trackMatteBindings,
	workingKey,
} from '@jasper/project';
import { EMPTY, type ResourceRef } from '../contract.ts';
import { packedMasks } from '../fx/masks.ts';
import {
	type FxCanvasLayout,
	type FxStep,
	fxCanvasLayout,
	type LayerFxPlan,
	planLayerFx,
} from '../fx/plan.ts';
import { fxClipInfoOf } from '../fx/time.ts';
import { CROP_FS } from '../shaders/layer.ts';
import { PREMULTIPLIED_LUT_FS } from '../shaders/lut.ts';
import type { Input, Rect, Size } from './emit.ts';
import {
	type Bounds,
	grown,
	intersect,
	type Map3,
	mappedBounds,
	mapsInside,
	pixelRect,
	touched,
} from './geometry.ts';
import { VideoFile, videoSourceDef } from './media.ts';
import type { PlanEnv } from './options.ts';
import { blurredArea, inkOf, type Move, moved, moveOf, type Placed, settle } from './placed.ts';
import { runPlan, type Texture, uniform } from './plan-passes.ts';

/** Lattice of the LUTs of colour runs and LUT params. */
export const LUT_SIZE = 33;

const MASK_FS = maskFragmentShader(true);

export type SideTransition = { progress: number; side: 'out' | 'in' };

/** What the chain reads of its sequence. */
export type ChainScene = {
	env: PlanEnv;
	doc: RenderSnapshot;
	fps: number;
	/** The composite of a track read as a matte, output size; null = refused. */
	matte(trackId: string, frame: number): Texture | null;
};

export type ChainPlan = {
	plan: LayerFxPlan;
	layout: FxCanvasLayout;
	/** The plan of every shader step when nothing in it depends on the frame. */
	still: Map<string, FxEffectPlan> | null;
};

export type ChainFrame = {
	props: ResolvedLayerProps;
	/** Clip-local frame. */
	local: number;
	contentTime: number;
	/** Media time in flicks of the picture shown (object mattes follow it). */
	mediaTime: number;
	/** Clip-local frame of the picture shown. */
	shown: number;
	layerToComp: readonly number[];
	transition: SideTransition | null;
	spans?: FxTextSpans | undefined;
};

export class EffectChain {
	private readonly info: FxClipInfo;
	private readonly byId: ReadonlyMap<string, RenderVisualClip['effects'][number]>;
	private readonly feathered: ReadonlySet<string>;
	private readonly instanceKeys = new Map<string, string>();
	private readonly seeds = new Map<string, number>();
	private readonly videos = new Map<string, VideoFile | null>();
	private params: {
		frame: number;
		props: ResolvedLayerProps;
		at: Map<string, FxParamsAt | undefined>;
	} | null = null;
	private last: { effects: readonly ResolvedEffect[]; box: object; shown: number; chain: ChainPlan } | null =
		null;
	/** The effects of the clip that show other frames of it. */
	private readonly timed: boolean;

	constructor(
		private readonly scene: ChainScene,
		private readonly clip: RenderVisualClip,
		private readonly contentPadding: number,
	) {
		this.info = fxClipInfoOf(clip);
		this.byId = new Map(clip.effects.map((e) => [e.id, e]));
		this.feathered = new Set(
			clip.effects.filter((e) => e.effectId === 'jasper.crop' && cropMayFeather(e.params)).map((e) => e.id),
		);
		this.timed = clip.effects.some((e) => {
			const t = e.enabled ? defaultEffectRegistry.get(e.effectId, e.effectVersion)?.gpu?.time : undefined;
			return !!(t?.remap || t?.samples);
		});
	}

	private paramsAt(f: ChainFrame, fx: ResolvedEffect): FxParamsAt | undefined {
		if (this.params?.frame !== f.local || this.params.props !== f.props)
			this.params = { frame: f.local, props: f.props, at: new Map() };
		const { at } = this.params;
		if (at.has(fx.id)) return at.get(fx.id);
		const inst = this.byId.get(fx.id);
		const fn = inst
			? fxParamsAtFn(inst, this.clip, this.scene.fps, { frame: f.local, params: fx.params }, (name) =>
					effectParamMetric(inst, name, this.clip.intrinsicBox),
				)
			: undefined;
		at.set(fx.id, fn);
		return fn;
	}

	private structures(f: ChainFrame, fx: ResolvedEffect): FxStructures | undefined {
		if (fx.globalLight) return { globalLight: fx.globalLight };
		if (!fx.appearance) return undefined;
		return {
			titleLook: titleLookStructure(
				fx.appearance,
				this.byId.get(fx.id)?.appearance,
				this.clip,
				this.scene.fps,
				f.contentTime,
				f.spans,
				f.props.matrix,
			),
		};
	}

	private seed(fx: ResolvedEffect): number {
		const s = fx.params.seed;
		const key = `${fx.id}|${typeof s === 'number' ? s : ''}`;
		let v = this.seeds.get(key);
		if (v === undefined) {
			v = fxSeed(this.clip.clipId, fx.id, fx.params, fx.patternOrigin);
			this.seeds.set(key, v);
		}
		return v;
	}

	/** Identity of an instance's animation: the key of the checkpoints of stepped simulations. */
	private instanceKey(fxId: string): string {
		let k = this.instanceKeys.get(fxId);
		if (k === undefined) {
			const c = this.clip;
			const inst = this.byId.get(fxId);
			const hash = (v: unknown) => hashString(JSON.stringify(v ?? null));
			k = `${c.clipId}|${c.sourceIn}|${c.speed.rate}|${c.speed.reverse ? 1 : 0}|${c.duration}|${this.scene.fps}|${fxId}|${hash(inst?.params)}|${hash(inst?.puppet)}|${inst?.warpAnalysis?.key ?? ''}|${hash(inst?.appearance)}`;
			this.instanceKeys.set(fxId, k);
		}
		return k;
	}

	/** The steps of `effects` (a subset of the clip's stack) and the canvas they need; null = nothing to run. */
	plan(f: ChainFrame, effects: readonly ResolvedEffect[], masks: readonly ResolvedMask[]): ChainPlan | null {
		const { props } = f;
		const { doc, env, fps } = this.scene;
		// At full size the effects see every pixel of their layer: drawn smaller, its edges came out softer.
		const shown = env.scale < 1 ? this.shownScale(f) : 1;
		const hit = this.last;
		if (hit && hit.effects === effects && hit.box === props.box && hit.shown === shown) return hit.chain;
		const plan = planLayerFx(effects, {
			registry: defaultEffectRegistry,
			gpu: 'ok',
			ctx: { width: props.box.width, height: props.box.height, pxScale: 1, fps, frame: f.local },
			paramsAt: (fx) => this.paramsAt(f, fx),
			structures: (fx) => this.structures(f, fx),
			mediaKind: (id) => doc.media[id]?.kind,
			clip: this.info,
			capture: true,
			shadersOnly: true,
			masks,
			featheredCrops: this.feathered,
			contentPadding: this.contentPadding,
		})!;
		if (!plan.steps.length && !plan.cssEffects.length) return null;
		const p = plan.padding;
		const k = env.scale * this.workScale(f, plan, shown);
		// Whole canvas pixels: the layer's own pixels stay on the grid.
		const grid = (v: number) => Math.ceil(Math.ceil(v) * k) / k;
		const layout = fxCanvasLayout(
			props.box,
			{ left: grid(p.left), top: grid(p.top), right: grid(p.right), bottom: grid(p.bottom) },
			FX_MAX_CANVAS,
			k,
		);
		const chain: ChainPlan = { plan, layout, still: plan.timeDependent ? null : new Map() };
		this.last = plan.timeDependent ? null : { effects, box: props.box, shown, chain };
		return chain;
	}

	/**
	 * Runs the steps on `start`, a picture somewhere in the canvas. The result may still be waiting to be drawn, moved
	 * and faded. `ingest(local)` = the layer's picture at another clip-local frame, in this canvas.
	 */
	run(
		f: ChainFrame,
		{ plan, layout, still }: ChainPlan,
		start: Placed,
		view: View,
		ingest: ((local: number) => ResourceRef) | null,
	): Placed {
		const { emit } = this.scene.env;
		const { clip } = this;
		for (const fx of plan.cssEffects) emit.refuse(clip.clipId, fx.effectId, 'has no shader');
		const size = { width: layout.width, height: layout.height };
		const { box, pxScale } = layout;
		const steps = plan.steps.map((s) => this.ready(f, s, layout, still));
		const { need, input } = neededRegions(steps, view, size);
		const u_size = uniform('u_size', size.width, size.height);
		let builtins: FxUniform[] | null = null;
		const time = this.timed ? this.stackTime(f) : null;
		let cur = start;
		let unit: Input | null = null;
		plan.steps.forEach((s, i) => {
			const { move, gp, reach } = steps[i]!;
			if (move) {
				const next = moved(cur, move.m, move.back, move.opacity);
				// The canvas ends where nothing is or nobody looks.
				const free =
					need[i]!.inside || mapsInside(next.inv, inkOf(next), [-0.5, -0.5, size.width + 1, size.height + 1]);
				cur = free
					? next
					: settle(emit, 'picture', next, size, need[i]!.region, [
							layout.cssWidth * pxScale,
							layout.cssHeight * pxScale,
						]);
				return;
			}
			cur = settle(emit, 'picture', cur, size, i ? need[i - 1]!.region : input);
			if (cur.ref === EMPTY && s.kind !== 'gpu') return;
			const ink = inkOf(cur);
			const region = need[i]!.region;
			const from: Input = { ref: cur.ref };
			const done = (ref: ResourceRef, o: { ink?: Rect; opaque?: boolean } = {}) => {
				const { ink: _, ...rest } = cur;
				cur = { ...rest, ref, opaque: !!o.opaque, ...(o.ink ? { ink: o.ink } : {}) };
			};
			const simple = (
				label: string,
				fragment: string,
				uniforms: FxUniform[],
				o: { area?: Rect; opaque?: boolean; more?: Record<string, Input> } = {},
			) => {
				const area = o.area ? intersect(ink, o.area) : ink;
				const r = area && (region ? intersect(area, region) : area);
				if (!area || !r) return done(EMPTY, { ink: [0, 0, 0, 0] });
				const ref = emit.pass({
					label,
					fragment,
					size,
					inputs: { u_in: from, ...o.more },
					uniforms: [[u_size, ...uniforms]],
					region: r,
				});
				done(ref, { ink: area, opaque: !!o.opaque });
			};
			if (s.kind === 'mask') {
				done(this.maskPass(s.masks, layout, from, null, region ? (intersect(ink, region) ?? ink) : ink), {
					ink,
				});
				return;
			}
			const masked = s.masks?.length ? s.masks : null;
			if (masked) unit ??= from;
			if (s.kind === 'gpu' && gp) {
				const area = masked
					? null
					: reach !== undefined
						? grown(ink, reach, size)
						: blurredArea(s.fx.effectId, gp, cur, box, pxScale, size);
				const r = area && region ? intersect(area, region) : (area ?? (masked ? undefined : region));
				if (area && (!r || !(r[2] > 0))) {
					done(EMPTY, { ink: [0, 0, 0, 0] });
					return;
				}
				builtins ??= fxBuiltinUniforms({
					canvas: size,
					box,
					pxScale,
					frame: f.local,
					fps: this.scene.fps,
					duration: clip.duration,
					transition: f.transition,
					layerToComp: f.layerToComp,
					compSize: this.scene.doc.settings,
				});
				const ref = this.shader(f, s, gp, builtins, time?.get(s.fx.id), from, r ?? undefined, reach, ingest);
				done(ref, area ? { ink: area } : {});
			} else if (s.kind === 'lut') {
				const lut = this.runLut(s.effects);
				if (lut)
					simple(
						'colour',
						PREMULTIPLIED_LUT_FS,
						[
							uniform('u_size', LUT_SIZE),
							uniform('u_dmin', ...lut.domainMin),
							uniform('u_dmax', ...lut.domainMax),
						],
						{ opaque: cur.opaque, more: { u_src: from, u_lut: { ref: lut.ref, filter: 'nearest' } } },
					);
			} else if (s.kind === 'crop') {
				const [l, t, r, b] = s.insets;
				const { x, y, w, h } = box;
				const edges = [x + l * w, y + t * h, x + (1 - r) * w, y + (1 - b) * h];
				const area = pixelRect(edges, size, 1) ?? ([0, 0, 0, 0] as const);
				simple('crop', CROP_FS, [uniform('u_edges', ...edges)], { area });
			} else if (s.kind === 'flip') {
				const { ref } = settle(emit, 'flip', moved(cur, ...flip(s, box), 1), size, undefined);
				done(ref);
			} else emit.refuse(clip.clipId, s.fx.effectId, 'has no shader');
			if (masked && unit && !s.maskJoin) {
				done(this.maskPass(masked, layout, { ref: cur.ref }, unit, region));
				unit = null;
			}
		});
		return cur;
	}

	/** How large the frame shows a layer px, in steps of a quarter octave rounded up; at most 1. */
	private shownScale({ layerToComp: m }: ChainFrame): number {
		if (this.clip.threeD || m[6] || m[7]) return 1;
		const [a, b, c, d] = [m[0]!, m[1]!, m[3]!, m[4]!];
		// The larger singular value: no direction loses pixels.
		const s = (a * a + b * b + c * c + d * d) / 2;
		const most = Math.sqrt(s + Math.sqrt(Math.max(0, s * s - (a * d - b * c) ** 2)));
		return most > 0 ? Math.min(1, 2 ** (Math.ceil(Math.log2(most) * 4 - 1e-6) / 4)) : 1;
	}

	/** The part of the layer's resolution its effects are drawn at: less only where the frame shows no more of it. */
	private workScale(f: ChainFrame, plan: LayerFxPlan, shown: number): number {
		if (shown >= 1) return 1;
		let k = shown;
		for (const s of plan.steps) {
			if (s.kind !== 'gpu') continue;
			const p = s.fx.params;
			if (s.fx.effectId === 'jasper.transform') {
				if (p.skew) return 1;
				// It may show its input enlarged.
				k *=
					Math.max(100, Math.abs(Number(p.scaleHeight ?? 100)), Math.abs(Number(p.scaleWidth ?? 100))) / 100;
			} else if (s.fx.effectId !== 'jasper.s.shake') {
				const reach = s.spec.gpu?.reach?.(p, {
					...f.props.box,
					pxScale: 1,
					fps: this.scene.fps,
					frame: f.local,
				});
				if (reach === undefined || !Number.isFinite(reach)) return 1;
			}
		}
		return Math.min(1, k);
	}

	private context(f: ChainFrame, layout: FxCanvasLayout) {
		const { width, height } = f.props.box;
		return { width, height, pxScale: layout.pxScale, fps: this.scene.fps, frame: f.local };
	}

	/** What a step does this frame: a move of the picture, or the passes of its shader. */
	private ready(f: ChainFrame, s: FxStep, layout: FxCanvasLayout, still: ChainPlan['still']): Ready {
		const plain = s.kind !== 'mask' && !s.masks?.length;
		if (s.kind === 'flip' && plain) {
			const [m, back] = flip(s, layout.box);
			return { move: { m, back, opacity: 1 } };
		}
		if (s.kind !== 'gpu') return s.kind === 'flip' ? {} : { reach: 0 };
		const gp = this.effectPlan(f, s, layout, still);
		const move = plain ? moveOf(s.fx.effectId, gp, layout.box, layout.pxScale) : null;
		if (move) return { move };
		const reach = s.spec.gpu?.reach?.(s.fx.params, this.context(f, layout));
		if (reach === undefined || !Number.isFinite(reach)) return { gp };
		// Passes of a lower resolution reach a texel or two further.
		const coarse = Math.max(...gp.passes.map((p) => layout.width / p.width));
		return { gp, reach: reach || gp.passes.length > 1 ? Math.ceil(reach * layout.pxScale + 2 * coarse) : 0 };
	}

	private maskPass(
		masks: readonly ResolvedMask[],
		layout: FxCanvasLayout,
		src: Input,
		orig: Input | null,
		region: Rect | undefined,
	): ResourceRef {
		const { emit } = this.scene.env;
		const size = { width: layout.width, height: layout.height };
		const { pack, key } = packedMasks(
			{ masks, box: layout.box, pxScale: layout.pxScale },
			size.width,
			size.height,
		);
		if (!pack) return src.ref;
		return emit.pass({
			label: 'masks',
			fragment: MASK_FS,
			size,
			inputs: {
				u_src: src,
				...(orig ? { u_orig: orig } : {}),
				u_maskData: { ref: emit.data(`masks:${key}`, pack.data, MASK_DATA_WIDTH), filter: 'nearest' },
			},
			uniforms: [
				[
					uniform('u_passMode', orig ? 1 : 0),
					uniform('u_maskCount', pack.count),
					uniform('u_grid', ...pack.grid),
					uniform('u_tile', pack.tile),
					uniform('u_listBase', pack.listBase),
					uniform('u_size', size.width, size.height),
				],
			],
			...(region ? { region } : {}),
		});
	}

	private stackTime(f: ChainFrame): Map<string, FxStepTime> {
		const { clip } = this;
		const timed = f.props.effects.filter((fx) => {
			const t = fx.enabled ? defaultEffectRegistry.get(fx.effectId, fx.effectVersion)?.gpu?.time : undefined;
			return !!(t?.remap || t?.samples);
		});
		const r = fxStackTime(
			timed.map((fx) => {
				const paramsAt = this.paramsAt(f, fx);
				return {
					spec: defaultEffectRegistry.get(fx.effectId, fx.effectVersion)!,
					params: fx.params,
					seed: this.seed(fx),
					clip: this.info,
					...(paramsAt ? { paramsAt } : {}),
				};
			}),
			{
				frame: f.local,
				fps: this.scene.fps,
				duration: clip.duration,
				headHandle: clip.headHandle ?? 0,
				tailHandle: clip.tailHandle ?? 0,
			},
		);
		return new Map(timed.map((fx, i) => [fx.id, r.steps[i]!]));
	}

	private effectPlan(
		f: ChainFrame,
		s: Extract<FxStep, { kind: 'gpu' }>,
		layout: FxCanvasLayout,
		still: ChainPlan['still'],
	): FxEffectPlan {
		const { clip, scene } = this;
		const { fx } = s;
		const hit = still?.get(fx.id);
		if (hit) return hit;
		let complete = true;
		const paramsAt = this.paramsAt(f, fx);
		const masks = this.layerMasks(f.props);
		const ctx: FxFrameContext = {
			...this.context(f, layout),
			patternFrame: f.local + fxFrameOffset(fx.patternOrigin),
			duration: clip.duration,
			seed: this.seed(fx),
			progress: f.transition?.progress ?? fxClipProgress(f.local, clip.duration),
			clip: this.info,
			...(paramsAt ? { paramsAt } : {}),
			instanceKey: this.instanceKey(fx.id),
			pixels: (param) => {
				const id = mediaParamId(fx.params[param]);
				if (!id || scene.doc.media[id]?.kind !== 'image') return null;
				const px = scene.env.assets.pixels?.(id) ?? null;
				complete &&= !!px;
				if (!px) scene.env.emit.refuse(clip.clipId, fx.effectId, `the pixels of ${id} are not loaded`);
				return px;
			},
			structures: {
				...this.structures(f, fx),
				...(fx.puppet ? { puppet: fx.puppet } : {}),
				...(fx.warpAnalysis ? { warpAnalysis: fx.warpAnalysis } : {}),
				...(masks.length ? { masks } : {}),
			},
		};
		const canvas = { width: layout.width, height: layout.height };
		const gp = planGpuEffect(s.spec as EffectSpec, { id: fx.id, params: fx.params }, ctx, canvas);
		if (still && complete && !f.transition && !gp.textures.some((t) => t.matte)) still.set(fx.id, gp);
		return gp;
	}

	private shader(
		f: ChainFrame,
		s: Extract<FxStep, { kind: 'gpu' }>,
		gp: FxEffectPlan,
		builtins: readonly FxUniform[],
		st: FxStepTime | undefined,
		input: Input,
		region: Rect | undefined,
		reach: number | undefined,
		ingest: ((local: number) => ResourceRef) | null,
	): ResourceRef {
		const { fx } = s;
		const layers = ingest && st ? st.frames.map((at) => (at === null ? EMPTY : ingest(at))) : [];
		return runPlan(
			this.scene.env.emit,
			fx.effectId,
			gp,
			input,
			[...fxOffsetBuiltins(builtins, fxFrameOffset(fx.patternOrigin)), uniform('u_seed', this.seed(fx))],
			this.textures(f, s, gp),
			{
				owner: `${this.clip.clipId}/${fx.id}`,
				...(st ? { samples: { layers, offsets: layers.length ? st.offsets : [], valid: st.valid } } : {}),
				...(region ? { region } : {}),
				...(region && reach !== undefined ? { within: grown(region, reach, gp.canvas) } : {}),
			},
		);
	}

	private masksOf: { props: ResolvedLayerProps; masks: FxLayerMask[] } | null = null;
	/** The layer's masks as polylines in layer px (effects that name "Mask n"). */
	private layerMasks(props: ResolvedLayerProps): FxLayerMask[] {
		if (!props.masks?.length) return [];
		if (this.masksOf?.props !== props) {
			const { width, height } = props.box;
			this.masksOf = {
				props,
				masks: props.masks.map((m) => ({
					id: m.id,
					closed: m.path.closed,
					inverted: m.inverted,
					points: flattenPath(m.path, 0.25 / Math.max(1, width, height)).pts.map(
						([x, y]): [number, number] => [x * width, y * height],
					),
				})),
			};
		}
		return this.masksOf.masks;
	}

	private textures(
		f: ChainFrame,
		s: Extract<FxStep, { kind: 'gpu' }>,
		gp: FxEffectPlan,
	): Record<string, Texture | null> {
		const { clip, scene } = this;
		const { env, doc } = scene;
		const { fx } = s;
		const out: Record<string, Texture | null> = {};
		const refuse = (detail: string) => env.emit.refuse(clip.clipId, fx.effectId, detail);
		const mattes = trackMatteBindings(fx);
		for (const t of gp.textures) {
			out[t.uniform] = null;
			const track = mattes.find((b) => b.uniform === t.uniform);
			if (track) {
				out[t.uniform] = scene.matte(track.trackId, clip.start + f.local);
				continue;
			}
			if (t.matte) {
				out[t.uniform] = this.roto(f, t.matte.object, t.matte.offset, gp, t.uniform);
				continue;
			}
			if (!t.mediaId) continue;
			const m = doc.media[t.mediaId];
			if (!m) refuse(`media ${t.mediaId} is offline`);
			else if (t.kind === 'lut') out[t.uniform] = this.lutTexture(s, t.param, t.mediaId, m, refuse);
			else if (m.kind === 'image')
				out[t.uniform] = {
					ref: env.emit.use(imageSource(env, t.mediaId, m)),
					width: m.width ?? 1,
					height: m.height ?? 1,
				};
			else if (m.kind === 'video') {
				const v = this.video(t.mediaId, m);
				if (v)
					out[t.uniform] = {
						ref: v.at((Math.max(0, f.shown) * FLICKS_PER_SECOND) / scene.fps),
						width: m.width ?? 1,
						height: m.height ?? 1,
					};
			} else refuse(`media ${t.mediaId} is not a picture`);
		}
		return out;
	}

	private video(mediaId: string, m: MediaHandle): VideoFile | null {
		let v = this.videos.get(mediaId);
		if (v === undefined) {
			const { env, doc } = this.scene;
			const facts = env.facts(mediaId, m.frameRate ?? doc.settings.fps, m.height ?? 1080);
			const def = videoSourceDef(mediaId, m, facts);
			v = 'refused' in def ? null : new VideoFile(env.emit, mediaId, def, facts, false);
			if ('refused' in def) env.emit.refuse(this.clip.clipId, 'effect media', def.refused);
			else this.videos.set(mediaId, v);
		}
		return v;
	}

	private lutTexture(
		s: Extract<FxStep, { kind: 'gpu' }>,
		param: string,
		mediaId: string,
		m: MediaHandle,
		refuse: (detail: string) => void,
	): Texture | null {
		const { env } = this.scene;
		if (m.kind === 'lut') {
			const lut = env.assets.lut?.(mediaId);
			if (!lut) refuse(`LUT ${mediaId} could not be read`);
			else return { lut: this.flat(`media:${mediaId}`, () => flattenLut(lut, LUT_SIZE)), size: LUT_SIZE };
		} else if (m.kind === 'color-config') {
			const conv = (s.spec as EffectSpec).gpu?.ocioConversion?.(s.fx.params);
			if (conv?.param !== param) return null;
			const cfg = env.assets.colorConfig?.(mediaId);
			if (!cfg) refuse(`OCIO configuration ${mediaId} could not be read`);
			else
				try {
					const fn = cfg.convertFn(conv.from, conv.to);
					const key = `ocio:${mediaId}:${conv.from}>${conv.to}`;
					return { lut: this.flat(key, () => bakeLut(LUT_SIZE, fn)), size: LUT_SIZE };
				} catch (e) {
					refuse((e as Error).message);
				}
		}
		return null;
	}

	private flat(key: string, make: () => Lut): ResourceRef {
		const { emit } = this.scene.env;
		return emit.lut(key, LUT_SIZE, () => make().data);
	}

	private roto(
		f: ChainFrame,
		object: string | null | undefined,
		offset: number,
		gp: FxEffectPlan,
		name: string,
	): Texture | null {
		const { clip, scene } = this;
		const ref = object ? clip.rotos?.[object] : undefined;
		let state = 0;
		let out: Texture | null = null;
		if (ref) {
			const at = clip.kind === 'still' ? 0 : mediaFrameAt(f.mediaTime, ref.rate) + offset;
			const has = rotoFrameState(ref, at);
			if (has === 'missing' && offset === 0)
				scene.env.emit.refuse(clip.clipId, 'roto', `"${ref.name}" has no matte for media frame ${at}`);
			if (has === 'outside') state = 2;
			else if (has === 'matte') {
				state = 1;
				const { emit } = scene.env;
				const source = emit.source(`roto:${ref.key}:${at}`, () => ({
					kind: 'image',
					mediaId: `roto:${ref.key}:${at}`,
					width: ref.width,
					height: ref.height,
					opaque: true,
				}));
				out = { ref: emit.use(source), width: ref.width, height: ref.height };
			}
		}
		const u = gp.uniforms.find((x) => x.name === `${name}_state`);
		if (u) u.value = [state];
		return out;
	}

	private readonly runs = new Map<string, { lut: Lut | null; missing: [string, string][] }>();
	private lastRun: { effects: readonly ResolvedEffect[]; key: string } | null = null;

	/** The table of a colour run; null = it changes nothing. */
	runLut(
		effects: readonly ResolvedEffect[],
	): { ref: ResourceRef; domainMin: number[]; domainMax: number[] } | null {
		const { env } = this.scene;
		const { key, lut } = this.colorRun(effects);
		if (!lut) return null;
		return {
			ref: env.emit.lut(key, LUT_SIZE, () => lut.data),
			domainMin: lut.domainMin,
			domainMax: lut.domainMax,
		};
	}

	colorRun(effects: readonly ResolvedEffect[]): { key: string; lut: Lut | null } {
		const { env, doc } = this.scene;
		const same = this.lastRun?.effects === effects;
		const key = same
			? this.lastRun!.key
			: colorRunKey(effects, (id) => id, LUT_SIZE, workingKey(doc.settings.color));
		this.lastRun = { effects, key };
		let hit = this.runs.get(key);
		if (!hit) {
			const none: [string, string][] = [];
			const missing = (what: string, id: string) => {
				none.push([what, `${id} could not be read`]);
				return null;
			};
			hit = {
				missing: none,
				lut: bakeColorRun(
					effects,
					defaultEffectRegistry,
					{
						lut: (id) => env.assets.lut?.(id) ?? missing('LUT', id),
						...(doc.settings.color ? { working: doc.settings.color } : {}),
						colorConfig: (id) => env.assets.colorConfig?.(id) ?? missing('OCIO configuration', id),
					},
					LUT_SIZE,
				),
			};
			this.runs.set(key, hit);
			// A graded clip with keys makes a table per frame.
			if (this.runs.size > 64) this.runs.delete(this.runs.keys().next().value!);
		}
		for (const [what, why] of hit.missing) env.emit.refuse(this.clip.clipId, what, why);
		return { key, lut: hit.lut };
	}
}

type Ready = {
	move?: Move;
	gp?: FxEffectPlan;
	/** How far a pixel of its input reaches, canvas px; absent = anywhere. */
	reach?: number;
};

/** What somebody looks at of a canvas; `area` may reach beyond it, null = everything. */
export type View = { region: Rect | undefined; area: Bounds | null };

const flip = (s: { horizontal: boolean }, { x, y, w, h }: FxCanvasLayout['box']): [Map3, Map3] => {
	const m: Map3 = s.horizontal ? [-1, 0, 2 * x + w, 0, 1, 0, 0, 0, 1] : [1, 0, 0, 0, -1, 2 * y + h, 0, 0, 1];
	return [m, m];
};

/** The canvas pixels looked at after each step and of the first input; a shader effect may read any pixel. */
function neededRegions(
	steps: readonly Ready[],
	view: View,
	size: Size,
): { need: { region: Rect | undefined; inside: boolean }[]; input: Rect | undefined } {
	const need: { region: Rect | undefined; inside: boolean }[] = new Array(steps.length);
	let { region, area } = view;
	for (let i = steps.length - 1; i >= 0; i--) {
		need[i] = {
			region,
			inside: !!area && area[0] >= 0 && area[1] >= 0 && area[2] <= size.width && area[3] <= size.height,
		};
		const { move, reach } = steps[i]!;
		if (move) {
			region = region && (touched(move.m, region, size, 1) ?? [0, 0, 1, 1]);
			area = area && mappedBounds(move.m, [area[0], area[1], area[2] - area[0], area[3] - area[1]]);
		} else if (reach === undefined) {
			region = undefined;
			area = null;
		} else if (reach > 0) {
			region = region && grown(region, reach, size);
			area = area && [area[0] - reach, area[1] - reach, area[2] + reach, area[3] + reach];
		}
	}
	return { need, input: region };
}

/** A still as a source. */
export function imageSource(env: PlanEnv, mediaId: string, m: MediaHandle): number {
	return env.emit.source(`image:${mediaId}`, () => ({
		kind: 'image',
		mediaId,
		width: m.width ?? 1,
		height: m.height ?? 1,
		opaque: !m.alpha,
	}));
}
