// A sequence frame by frame: its tracks bottom to top, transitions, adjustment layers, 3D runs, track mattes and nested
// sequences, composited in the order of `flatOpsAt` (the preview's flat compositor).
import {
	activeMasks,
	clipContentTime,
	colorSpace,
	dissolveSeed,
	fadeFactor,
	flicksPerFrame,
	layerMapOf,
	MASK_DATA_WIDTH,
	maskFragmentShader,
	matteClipsAt,
	planGpuTransition,
	type RenderSnapshot,
	type RenderTransition,
	type RenderVisualClip,
	type ResolvedEffect,
	type ResolvedLayerProps,
	type RGBA,
	resolveCachedLayerProps,
	runs3d,
	stackAt,
	type TrSide,
	transitionSpec,
} from '@jasper/project';
import { EMPTY, isSourceRef, type ResourceRef } from '../contract.ts';
import {
	type CompositeItem,
	type CompositePicture,
	type LinearBlendCurve,
	planComposite,
} from '../fx/composite-plan.ts';
import { type FlatOp, type FlatTrackInput, flatOpsAt } from '../fx/flat-plan.ts';
import { packedMasks } from '../fx/masks.ts';
import { transitionParamsAt, transitionProgressAt } from '../fx/transition.ts';
import { adjustmentChainEffects, adjustmentCropRegion } from '../layers/adjustment.ts';
import { ADJUST_MIX_FS, MIX_MAX_FEATHERS, PLACE_FS } from '../shaders/layer.ts';
import { EffectChain, imageSource } from './chain.ts';
import { drawRun3d } from './classic3d.ts';
import type { Rect, Size } from './emit.ts';
import { IDENTITY, type Map3, pixelRect, product, touched } from './geometry.ts';
import { type LayerPicture, LayerPlanner } from './layer.ts';
import type { PlanEnv } from './options.ts';
import { placedIn, placeUniforms, settle, settled } from './placed.ts';
import { runPlan, type Texture, uniform } from './plan-passes.ts';
import { type SourcePicture, type SourceScene, solid } from './source.ts';

/** Nested sequences drawn inside one another. */
export const MAX_DEPTH = 16;
/** Frames that share one list of nearby clips. */
const BUCKET = 64;

/** The stack so far: a picture, one premultiplied colour, or nothing. */
type Stack = { ref: ResourceRef | null; fill: RGBA | null; opaque: boolean };

/** Modes that cut the stack where the layer is not. */
const reachesOutside = (mode: string) => mode.startsWith('stencil');

type Adjustment = {
	chain: EffectChain;
	props: ResolvedLayerProps | null;
	effects: ResolvedEffect[];
	region: ReturnType<typeof adjustmentCropRegion>;
};

export class SequencePlanner implements SourceScene {
	readonly fps: number;
	readonly out: Size;
	private readonly linear: LinearBlendCurve | null;
	private readonly clips = new Map<string, RenderVisualClip>();
	private readonly tracks: ReadonlyMap<string, readonly RenderVisualClip[]>;
	private readonly layers = new Map<string, LayerPlanner>();
	private readonly adjustments = new Map<string, Adjustment>();
	private readonly nests = new Map<string, SequencePlanner>();
	private readonly buckets = new Map<number, { tracks: FlatTrackInput[]; transitions: RenderTransition[] }>();
	private readonly has3d: boolean;
	private mattes = new Map<string, Texture | null>();
	private readonly mattesOpen = new Set<string>();

	constructor(
		readonly env: PlanEnv,
		readonly doc: RenderSnapshot,
		private readonly depth = 0,
	) {
		const { width, height, fps, color } = doc.settings;
		this.fps = fps.num / fps.den;
		this.out = {
			width: Math.max(1, Math.round(width * env.scale)),
			height: Math.max(1, Math.round(height * env.scale)),
		};
		const all = [...doc.videoTracks, ...(doc.matteTracks ?? [])];
		for (const t of all) for (const c of t.clips) this.clips.set(c.clipId, c);
		this.tracks = new Map(all.map((t) => [t.trackId, t.clips]));
		this.has3d = doc.videoTracks.some((t) => t.clips.some((c) => c.threeD));
		// "Blend using 1.0 gamma".
		const curve = color?.blendLinear ? colorSpace(color.space)?.curve : undefined;
		this.linear = !color?.blendLinear
			? null
			: curve === 'srgb' || curve === 'pq' || curve === 'hlg'
				? curve
				: 'bt1886';
	}

	private layer(clipId: string): LayerPlanner {
		let l = this.layers.get(clipId);
		if (!l) {
			l = new LayerPlanner(this, this.clips.get(clipId)!);
			this.layers.set(clipId, l);
		}
		return l;
	}

	/** What may be drawn around a frame, so that a frame looks at a handful of clips. */
	private near(frame: number): { tracks: FlatTrackInput[]; transitions: RenderTransition[] } {
		const n = Math.floor(frame / BUCKET);
		let b = this.buckets.get(n);
		if (b) return b;
		const from = n * BUCKET;
		const to = from + BUCKET;
		const spans = (s: { start: number; duration: number }) => s.start < to && s.start + s.duration > from;
		b = {
			transitions: this.doc.videoTracks.flatMap((t) => (t.transitions ?? []).filter(spans)),
			tracks: this.doc.videoTracks.flatMap((t, index): FlatTrackInput[] => {
				const clips = t.clips.filter(
					(c) => c.start - (c.headHandle ?? 0) < to && c.start + c.duration + (c.tailHandle ?? 0) > from,
				);
				const mattes = (t.mattes ?? []).filter(spans);
				const stages = (t.transitions ?? []).filter(spans);
				if (!clips.length && !mattes.length && !stages.length) return [];
				return [
					{
						trackId: t.trackId,
						index,
						mattes,
						adjustments: clips.filter((c) => c.kind === 'adjustment'),
						layers: {
							trackId: t.trackId,
							clips: clips.filter((c) => c.kind !== 'adjustment' && !c.threeD),
							stages: stages.map((tr) => {
								const modes = new Set(
									[tr.outgoingClipId, tr.incomingClipId]
										.map((id) => (id ? this.clips.get(id)?.blendMode : undefined))
										.filter((m) => m !== undefined),
								);
								return {
									id: tr.id,
									start: tr.start,
									duration: tr.duration,
									blendMode: modes.size === 1 ? [...modes][0]! : 'normal',
								};
							}),
						},
					},
				];
			}),
		};
		this.buckets.set(n, b);
		return b;
	}

	/** The finished frame: a picture of `out` pixels, a colour, or nothing. `behind` = what shows through (premultiplied). */
	compose(frame: number, behind: RGBA | null): Stack {
		this.mattes = new Map();
		const { tracks, transitions } = this.near(frame);
		const live = transitions.filter((t) => frame >= t.start && frame < t.start + t.duration);
		const runs = this.has3d ? runs3d(stackAt(this.doc.videoTracks, frame)) : [];
		const ops = flatOpsAt(tracks, frame, {
			background: this.doc.settings.backgroundColor,
			isGpuSide: (id) => live.some((t) => t.outgoingClipId === id || t.incomingClipId === id),
			run3dAt: (index) => runs.some((r) => r.bottomTrack === index),
		});
		const flat = visibleOps(ops, (id) => this.layer(id).covers(frame));
		let s: Stack = { ref: null, fill: behind, opaque: !!behind && behind[3] >= 1 };
		for (const op of flat) {
			if (op.kind === 'item') s = this.item(s, op.item, frame, live);
			else if (op.kind === 'adjust') s = this.adjust(s, op.trackId, frame);
			else {
				const run = runs.find((r) => r.bottomTrack === op.trackIndex)!;
				const ref = drawRun3d(this, run.members, (id) => this.layer(id), frame, this.ground(s));
				if (ref !== null) s = { ...s, ref, fill: null };
			}
		}
		return s;
	}

	/** The stack as a texture. */
	private ground(s: Stack): ResourceRef {
		if (s.ref !== null) return s.ref;
		return s.fill ? this.fill(s.fill) : EMPTY;
	}

	/** A premultiplied colour as a source. */
	fill(c: RGBA): ResourceRef {
		return c[3] > 0 ? solid(this, [c[0] / c[3], c[1] / c[3], c[2] / c[3], c[3]]) : EMPTY;
	}

	/** The stack as the output of a pass: something to draw onto. */
	private canvas(s: Stack): ResourceRef {
		if (s.ref !== null && !isSourceRef(s.ref)) return s.ref;
		if (s.ref === null && !s.fill) return EMPTY;
		return this.placed('composite', { ref: this.ground(s), ...this.out }, IDENTITY, 1, {
			copy: s.ref !== null,
		});
	}

	private placed(
		label: string,
		pic: { ref: ResourceRef; width: number; height: number; mips?: boolean },
		outToPicture: Map3,
		opacity: number,
		o: { region?: Rect; base?: ResourceRef; under?: RGBA | null; over?: boolean; copy?: boolean },
	): ResourceRef {
		return this.env.emit.pass({
			label,
			fragment: PLACE_FS,
			size: this.out,
			blend: o.over ? 'over' : 'replace',
			copy: o.copy,
			inputs: { u_in: { ref: pic.ref, ...(pic.mips ? { mips: true } : {}) } },
			uniforms: [
				[
					...placeUniforms(pic, this.out, outToPicture, opacity),
					uniform('u_under', ...(o.under ?? [0, 0, 0, 0])),
				],
			],
			...(o.region ? { region: o.region } : {}),
			...(o.base !== undefined ? { base: o.base } : {}),
		});
	}

	private item(s: Stack, it: CompositeItem, frame: number, live: readonly RenderTransition[]): Stack {
		if (it.kind === 'matte') {
			const [r, g, b, a] = it.color;
			const c: RGBA = [r * a, g * a, b * a, a];
			if (a >= 1) return { ref: null, fill: c, opaque: true };
			if (s.ref === null) {
				const u = s.fill ?? [0, 0, 0, 0];
				const k = 1 - a;
				return {
					ref: null,
					fill: [c[0] + u[0] * k, c[1] + u[1] * k, c[2] + u[2] * k, a + u[3] * k],
					opaque: s.opaque,
				};
			}
			const base = this.canvas(s);
			const ref = this.placed('layer', { ref: this.fill(c), ...this.out }, IDENTITY, 1, { base, over: true });
			return { ...s, ref };
		}
		const pic =
			it.kind === 'stage'
				? this.stage(live.find((t) => `transition:${t.id}` === it.key)!, frame)
				: this.layer(it.key).picture(frame);
		return pic ? this.blend(s, pic, it) : s;
	}

	/** One layer onto the stack. */
	private blend(s: Stack, pic: LayerPicture, it: Extract<CompositeItem, { kind: 'clip' | 'stage' }>): Stack {
		const { out, env } = this;
		const k = env.scale;
		const m = pic.canvasToComp;
		const toOut: Map3 =
			k === 1 ? m : [m[0]! * k, m[1]! * k, m[2]! * k, m[3]! * k, m[4]! * k, m[5]! * k, m[6]!, m[7]!, m[8]!];
		const c = pic.compToCanvas;
		const fromOut: Map3 =
			k === 1 ? c : [c[0]! / k, c[1]! / k, c[2]!, c[3]! / k, c[4]! / k, c[5]!, c[6]! / k, c[7]! / k, c[8]!];
		const region = touched(toOut, pic.ink ?? [0, 0, pic.width, pic.height], out, 1);
		if (!region) return s;
		if (it.mode === 'normal' && !this.linear) {
			if (s.ref !== null) {
				const base = this.canvas(s);
				return { ...s, ref: this.placed('layer', pic, fromOut, pic.opacity, { base, region, over: true }) };
			}
			const same =
				pic.width === out.width &&
				pic.height === out.height &&
				fromOut.every((v, i) => Math.abs(v - IDENTITY[i]!) < (i === 2 || i === 5 ? 1e-3 : 1e-6));
			if (same && pic.opacity >= 1 && (pic.opaque || !s.fill))
				return { ref: pic.ref, fill: null, opaque: pic.opaque };
			const full = region[2] === out.width && region[3] === out.height;
			return {
				ref: this.placed('layer', pic, fromOut, pic.opacity, s.fill ? { under: s.fill } : { region }),
				fill: null,
				opaque: s.opaque || (pic.opaque && full && pic.opacity >= 1),
			};
		}
		const base = this.canvas(s);
		const picture: CompositePicture = {
			width: pic.width,
			height: pic.height,
			compToCanvas: fromOut,
			opacity: pic.opacity,
		};
		const plan = planComposite([it], new Map([[it.key, picture]]), out, {
			backdrop: base !== EMPTY,
			linear: this.linear,
			noise: { x: 0, y: 0, scale: k },
		});
		const outside = reachesOutside(it.mode);
		const ref = runPlan(
			env.emit,
			'blend',
			plan.plan,
			{ ref: base, filter: 'nearest' },
			plan.builtins,
			{ [plan.textures[0]!.uniform]: pic },
			outside ? {} : { region, base },
		);
		return { ref, fill: null, opaque: s.opaque && !outside };
	}

	/** A GPU transition: both sides placed on the frame, then the transition's own passes, at the sequence's size. */
	private stage(t: RenderTransition, frame: number): LayerPicture | null {
		const { env, doc } = this;
		const { width, height, fps } = doc.settings;
		const spec = transitionSpec(t.effectId);
		if (!spec?.gpu) {
			env.emit.refuse(null, t.effectId, 'this transition has no shader');
			return null;
		}
		const size = { width, height };
		const local = frame - t.start;
		const F = flicksPerFrame(fps);
		const progress = transitionProgressAt(t, spec, frame, F);
		const params = transitionParamsAt(t, local, F);
		// A side that draws nothing at this frame is still there: the transition reveals or covers nothing.
		const nothing: LayerPicture = {
			ref: EMPTY,
			width: 1,
			height: 1,
			compToCanvas: IDENTITY,
			canvasToComp: IDENTITY,
			opacity: 0,
			opaque: false,
		};
		const side = (id: string | null, s: 'out' | 'in') =>
			id && this.clips.has(id) ? (this.layer(id).picture(frame, { progress, side: s }) ?? nothing) : null;
		const pics = { out: side(t.outgoingClipId, 'out'), in: side(t.incomingClipId, 'in') };
		const st = planGpuTransition(
			spec,
			{ id: t.id, params, frame: local, duration: t.duration, sides: t.sides, tracks: t.tracks ?? null },
			{ ...size, fps: this.fps },
			pics as { out: TrSide | null; in: TrSide | null },
		);
		const from = st.fromSide ? pics[st.fromSide] : null;
		const to = st.toSide ? pics[st.toSide] : null;
		const textures: Record<string, Texture | null> = { u_trFrom: from, u_trTo: to };
		for (const x of st.plan.textures) {
			if (x.uniform in textures || !x.mediaId) continue;
			const m = doc.media[x.mediaId];
			if (m?.kind !== 'image') env.emit.refuse(null, t.effectId, `picture ${x.mediaId} is offline`);
			else
				textures[x.uniform] = {
					ref: env.emit.use(imageSource(env, x.mediaId, m)),
					width: m.width ?? 1,
					height: m.height ?? 1,
				};
		}
		const area = (p: LayerPicture | null) =>
			p && p.opacity > 0 ? touched(p.canvasToComp, [0, 0, p.width, p.height], size, 1) : null;
		const ref = runPlan(env.emit, t.effectId, st.plan, { ref: EMPTY }, st.builtins, textures, {
			owner: t.id,
			regions: { from: area(from), to: area(to) },
		});
		return {
			ref,
			...size,
			compToCanvas: IDENTITY,
			canvasToComp: IDENTITY,
			opacity: 1,
			opaque: false,
			...(env.scale < 0.5 ? { mips: true } : {}),
		};
	}

	/** The adjustment layer of a track on everything below it. */
	private adjust(s: Stack, trackId: string, frame: number): Stack {
		const { env, out, doc } = this;
		const { emit, scale } = env;
		const clip = this.tracks
			.get(trackId)!
			.find((c) => c.kind === 'adjustment' && frame >= c.start && frame < c.start + c.duration)!;
		const contentTime = clipContentTime(clip, frame, doc.settings.fps);
		const props = resolveCachedLayerProps(clip, contentTime);
		const k = Math.min(1, Math.max(0, (props.opacity / 100) * fadeFactor(clip.fades, frame)));
		if (k <= 0) return s;
		let a = this.adjustments.get(clip.clipId);
		if (!a) {
			a = {
				chain: new EffectChain(this, clip, 0),
				props: null,
				effects: [],
				region: { insets: null, feather: [] },
			};
			this.adjustments.set(clip.clipId, a);
		}
		if (a.props !== props) {
			a.props = props;
			a.effects = adjustmentChainEffects(props.effects);
			a.region = adjustmentCropRegion(props.effects);
		}
		const [l, t, r, b] = a.region.insets ?? [0, 0, 0, 0];
		const { width: W, height: H } = out;
		const edges = [l * W, t * H, (1 - r) * W, (1 - b) * H] as const;
		const region = pixelRect(edges, out);
		if (!region) return s;
		const local = frame - clip.start;
		const f = {
			props,
			local,
			contentTime,
			mediaTime: contentTime,
			shown: local,
			layerToComp: layerMapOf(props),
			transition: null,
		};
		const plan = a.chain.plan(f, a.effects, []);
		const blend = clip.blendMode;
		if (!plan && blend === 'normal') return s;
		const orig = this.ground(s);
		// The adjusted picture lies in a canvas grown by the padding: `pad` = the frame's corner in it.
		let adj: Size & { ref: ResourceRef; pad: [number, number] } = { ref: orig, ...out, pad: [0, 0] };
		if (plan) {
			const L = plan.layout;
			const pad: [number, number] = [L.box.x, L.box.y];
			const size = { width: L.width, height: L.height };
			const visible: Rect = [region[0] + pad[0], region[1] + pad[1], region[2], region[3]];
			const box: Rect = [pad[0], pad[1], W, H];
			const run = a.chain.run(
				f,
				plan,
				placedIn(orig, out, box, s.opaque),
				{ region: visible, area: [visible[0], visible[1], visible[0] + region[2], visible[1] + region[3]] },
				null,
			);
			if (settled(run, size)) adj = { ref: run.ref, ...size, pad };
			else {
				// The frame's own canvas: the padding has nothing to give any more.
				const at: Map3 = [1, 0, pad[0], 0, 1, pad[1], 0, 0, 1];
				const back: Map3 = [1, 0, -pad[0], 0, 1, -pad[1], 0, 0, 1];
				const p = { ...run, map: product(run.map, at), inv: product(back, run.inv) };
				adj = { ref: settle(emit, 'adjusted', p, out, region).ref, ...out, pad: [0, 0] };
			}
		}
		const opaque = s.opaque && !plan?.plan.steps.some((x) => x.kind !== 'lut');
		const done = (ref: ResourceRef): Stack => ({ ref, fill: null, opaque });
		const masks = activeMasks(props.masks);
		const feathers = a.region.feather;
		const whole = region[2] === W && region[3] === H && !feathers.length;
		const padded = adj.width !== W || adj.height !== H;
		if (feathers.length > MIX_MAX_FEATHERS)
			emit.refuse(
				clip.clipId,
				'jasper.crop',
				`more than ${MIX_MAX_FEATHERS} feathered crops on one adjustment layer`,
			);
		let mix = k;
		if (blend !== 'normal') {
			const picture = { ...adj, compToCanvas: [1, 0, adj.pad[0], 0, 1, adj.pad[1], 0, 0, 1], opacity: k };
			const item = {
				kind: 'clip' as const,
				key: 'adjusted',
				mode: blend,
				seed: dissolveSeed(clip.clipId, local),
			};
			const c = planComposite([item], new Map([[item.key, picture]]), out, {
				noise: { x: 0, y: 0, scale },
			});
			const ref = runPlan(
				emit,
				'adjust-blend',
				c.plan,
				{ ref: orig, filter: 'nearest' },
				c.builtins,
				{ [c.textures[0]!.uniform]: picture },
				{ region },
			);
			adj = { ref, ...out, pad: [0, 0] };
			mix = 1;
		}
		let res = adj.ref;
		if (mix < 1 || !whole || (padded && blend === 'normal')) {
			const base = isSourceRef(orig) ? EMPTY : orig;
			res = emit.pass({
				label: 'adjust-mix',
				fragment: ADJUST_MIX_FS,
				size: out,
				...(base === EMPTY ? {} : { base, region }),
				inputs: { u_orig: { ref: orig, filter: 'nearest' }, u_adj: { ref: adj.ref, filter: 'nearest' } },
				uniforms: [
					[
						uniform('u_size', W, H),
						uniform('u_adjSize', adj.width, adj.height),
						uniform('u_pad', ...adj.pad),
						uniform('u_region', ...edges),
						uniform('u_k', mix),
						uniform('u_feathers', Math.min(MIX_MAX_FEATHERS, feathers.length)),
						uniform(
							'u_window',
							...feathers.flatMap(({ insets: [x0, y0, x1, y1] }) => [
								x0 * W,
								y0 * H,
								(1 - x1) * W,
								(1 - y1) * H,
							]),
						),
						uniform('u_feather', ...feathers.map((x) => x.feather * scale)),
					],
				],
			});
		}
		if (masks.length) {
			const box = { x: 0, y: 0, w: doc.settings.width * scale, h: doc.settings.height * scale };
			const { pack, key } = packedMasks({ masks, box, pxScale: scale }, W, H);
			if (pack)
				res = emit.pass({
					label: 'adjust-masks',
					fragment: maskFragmentShader(true),
					size: out,
					inputs: {
						u_src: { ref: res },
						u_orig: { ref: orig },
						u_maskData: { ref: emit.data(`masks:${key}`, pack.data, MASK_DATA_WIDTH), filter: 'nearest' },
					},
					uniforms: [
						[
							uniform('u_passMode', 1),
							uniform('u_maskCount', pack.count),
							uniform('u_grid', ...pack.grid),
							uniform('u_tile', pack.tile),
							uniform('u_listBase', pack.listBase),
							uniform('u_size', W, H),
						],
					],
				});
		}
		return done(res);
	}

	/** The composite of a track that a Track Matte Key reads: its layers over nothing, blend modes ignored. */
	matte(trackId: string, frame: number): Texture | null {
		const key = `${trackId}@${frame}`;
		const hit = this.mattes.get(key);
		if (hit !== undefined) return hit;
		const clips = this.tracks.get(trackId);
		let out: Texture | null = null;
		if (this.mattesOpen.has(trackId))
			this.env.emit.refuse(null, 'track matte', `track ${trackId} is its own matte`);
		else if (clips) {
			this.mattesOpen.add(trackId);
			let s: Stack = { ref: null, fill: null, opaque: false };
			for (const c of matteClipsAt(clips, frame)) {
				if (c.kind === 'adjustment' || c.threeD) continue;
				const pic = this.layer(c.clipId).picture(frame);
				if (!pic) continue;
				const plain = { kind: 'clip' as const, key: `${c.clipId}/matte`, mode: 'normal', seed: 0 };
				s = this.blend(s, pic, plain);
			}
			this.mattesOpen.delete(trackId);
			out = { ref: s.ref ?? EMPTY, ...this.out };
		}
		this.mattes.set(key, out);
		return out;
	}

	nest(clip: RenderVisualClip, frame: number): SourcePicture | null {
		const s = clip.source;
		if (!('nest' in s)) return null;
		if (this.depth >= MAX_DEPTH) {
			this.env.emit.refuse(clip.clipId, 'nested sequence', `more than ${MAX_DEPTH} levels`);
			return null;
		}
		let p = this.nests.get(clip.clipId);
		if (!p) {
			p = new SequencePlanner(this.env, s.nest.snapshot, this.depth + 1);
			this.nests.set(clip.clipId, p);
		}
		const r = p.compose(frame, null);
		if (r.ref === null && !r.fill) return null;
		const rect: Rect = [0, 0, clip.intrinsicBox.width, clip.intrinsicBox.height];
		if (r.ref === null)
			return { ref: p.fill(r.fill!), size: { width: 1, height: 1 }, rect, opaque: r.opaque };
		return { ref: r.ref, size: p.out, rect, opaque: r.opaque };
	}
}

type VisibleOp = { kind: 'item'; item: CompositeItem } | Exclude<FlatOp, { kind: 'layers' }>;

/** The operations in order, without those under a layer or colour that hides them all. */
function visibleOps(ops: readonly FlatOp[], covers: (clipId: string) => boolean): VisibleOp[] {
	const out: VisibleOp[] = [];
	for (let i = ops.length - 1; i >= 0; i--) {
		const op = ops[i]!;
		if (op.kind !== 'layers') {
			out.push(op);
			continue;
		}
		for (let j = op.items.length - 1; j >= 0; j--) {
			const item = op.items[j]!;
			out.push({ kind: 'item', item });
			const hides = item.kind === 'matte' ? item.color[3] >= 1 : item.kind === 'clip' && covers(item.key);
			if (hides) return out.reverse();
		}
	}
	return out.reverse();
}
