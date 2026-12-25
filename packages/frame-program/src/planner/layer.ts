// One clip of a sequence: what never changes about it is worked out once, its picture at a frame is cheap.
import {
	applyLut,
	clipContentTime,
	defaultEffectRegistry,
	fadeFactor,
	layerMapOf,
	lookKeepsAlpha,
	type RenderVisualClip,
	type ResolvedEffect,
	type ResolvedLayerProps,
	resolveCachedLayerProps,
	sideCompToCanvas,
	TITLE_LOOK_EFFECT_ID,
	textContentPad,
} from '@jasper/project';
import { type BakeRequest, EMPTY, type ResourceRef } from '../contract.ts';
import { fxRemapFrame } from '../fx/time.ts';
import { pictureLocalFrame } from '../layers/timing.ts';
import { type ChainFrame, type ChainPlan, EffectChain, type SideTransition } from './chain.ts';
import type { Rect, Size } from './emit.ts';
import { type Map3, mappedBounds, mapsInside, product, touched } from './geometry.ts';
import { type Placed, placedIn, settle, shrinks } from './placed.ts';
import {
	type ClipSource,
	clipSource,
	mediaFlicks,
	type SourcePicture,
	type SourceScene,
	solid,
} from './source.ts';

/** A layer's finished picture and where it goes. */
export type LayerPicture = Size & {
	ref: ResourceRef;
	/** Sequence px → picture px, row-major. */
	compToCanvas: Map3;
	/** Picture px → sequence px. */
	canvasToComp: Map3;
	opacity: number;
	opaque: boolean;
	/** The pixels of the picture that may show something; absent = all of them. */
	ink?: Rect;
	/** Minified more than twice: sample its mipmaps. */
	mips?: boolean;
};

const FLIPS: ReadonlySet<string> = new Set(['jasper.flip-horizontal', 'jasper.flip-vertical']);

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export class LayerPlanner {
	readonly clip: RenderVisualClip;
	private readonly source: ClipSource;
	private readonly chain: EffectChain;
	private readonly fps: number;
	private readonly pad: number;
	private readonly remaps: boolean;
	/** Effects that change neither the outline nor the alpha of the picture. */
	private readonly plain: boolean;
	/** The same, looks aside: what they do to the alpha depends on the frame. */
	private readonly traceable: boolean;

	constructor(
		private readonly scene: SourceScene,
		clip: RenderVisualClip,
	) {
		this.source = clipSource(scene, clip);
		// The producer measured the box: Motion and effects work on it.
		this.clip = this.source.box ? { ...clip, intrinsicBox: this.source.box } : clip;
		this.pad = 'text' in clip.source ? Math.ceil(textContentPad(clip.source.text)) : 0;
		this.chain = new EffectChain(scene, this.clip, this.pad);
		this.fps = scene.fps;
		const specs = clip.effects
			.filter((e) => e.enabled)
			.map((e) => ({ id: e.effectId, spec: defaultEffectRegistry.get(e.effectId, e.effectVersion), e }));
		this.remaps = specs.some((s) => !!s.spec?.gpu?.time?.remap);
		const plain = specs.map(
			({ id, spec, e }) =>
				spec?.appliesTo !== 'video' || (((spec.color && !spec.gpu) || FLIPS.has(id)) && !e.masks?.length),
		);
		this.plain = !clip.masks?.length && plain.every((p) => p);
		this.traceable =
			!clip.masks?.length &&
			specs.every(
				({ id, e }, i) => (plain[i] && !FLIPS.has(id)) || (id === TITLE_LOOK_EFFECT_ID && !e.masks?.length),
			);
	}

	private props(frame: number): ResolvedLayerProps {
		return resolveCachedLayerProps(this.clip, clipContentTime(this.clip, frame, this.scene.doc.settings.fps));
	}

	private opacity(props: ResolvedLayerProps, frame: number): number {
		return clamp01((props.opacity / 100) * fadeFactor(this.clip.fades, frame));
	}

	/** At this frame the layer hides everything below it. */
	covers(frame: number): boolean {
		const { clip } = this;
		if (!this.source.opaque || !this.plain || clip.blendMode !== 'normal' || clip.threeD) return false;
		const props = this.props(frame);
		if (this.opacity(props, frame) < 1) return false;
		const m = sideCompToCanvas(layerMapOf(props), { padding: { left: 0, top: 0 }, pxScale: 1 });
		const { width, height } = this.scene.doc.settings;
		return !!m && mapsInside(m, [0, 0, width, height], [0, 0, props.box.width, props.box.height]);
	}

	/** What a 3D model shows of its layer: its opacity. */
	opacityAt(frame: number): number {
		return this.opacity(this.props(frame), frame);
	}

	/**
	 * The baked picture whose alpha is the outline of the layer at a frame, and the rectangle of the layer it fills; null
	 * = there is none, or effects or masks give the layer another outline.
	 */
	outline(frame: number): { bake: BakeRequest; index: number; rect: Rect; size: Size } | null {
		const { clip, scene } = this;
		if (!this.traceable) return null;
		const shown = pictureLocalFrame(clip, frame - clip.start, scene.doc.settings.fps);
		const looks = this.effects(this.props(frame)).flatMap((e) => (e.appearance ? [e.appearance] : []));
		if (!looks.every((l) => lookKeepsAlpha(l, this.source.spans?.(shown)))) return null;
		const src = this.source.at(shown);
		const baked = src && scene.env.emit.bakedOf(src.ref);
		return baked && { ...baked, rect: src.rect, size: src.size };
	}

	/** The picture at a sequence frame; null = it draws nothing there. */
	picture(frame: number, transition: SideTransition | null = null): LayerPicture | null {
		const { clip, scene } = this;
		const { settings } = scene.doc;
		const { emit, scale } = scene.env;
		const props = this.props(frame);
		const opacity = this.opacity(props, frame);
		if (opacity <= 0) return null;
		if (this.source.refused) {
			emit.refuse(clip.clipId, this.source.refused.feature, this.source.refused.detail);
			return null;
		}
		const layerToComp = layerMapOf(props);
		const local = frame - clip.start;
		const held = pictureLocalFrame(clip, local, settings.fps);
		const shown = this.remaps ? (fxRemapFrame(clip, props.effects, held, this.fps) ?? held) : held;
		const f: ChainFrame = {
			props,
			local,
			contentTime: clipContentTime(clip, frame, settings.fps),
			mediaTime: mediaFlicks(clip, shown, scene),
			shown,
			layerToComp,
			transition,
			spans: this.source.spans?.(shown),
		};
		const effects = this.effects(props);
		const plan = effects.length || props.masks.length ? this.chain.plan(f, effects, props.masks) : null;
		if (!plan) {
			const src = this.source.at(shown);
			const inv = sideCompToCanvas(layerToComp, { padding: { left: 0, top: 0 }, pxScale: 1 });
			if (!src || !inv) return null;
			const { ref, size, rect, opaque } = this.graded(src, props);
			return this.placed(placedIn(ref, size, rect, opaque), inv, layerToComp, opacity);
		}
		const L = plan.layout;
		const compToCanvas = sideCompToCanvas(layerToComp, L);
		if (!compToCanvas) return null;
		const s = L.pxScale;
		const canvasToComp = product(layerToComp, [1 / s, 0, -L.padding.left, 0, 1 / s, -L.padding.top, 0, 0, 1]);
		const size = { width: L.width, height: L.height };
		const full = { width: settings.width, height: settings.height };
		// What of the canvas the frame shows, with the neighbours a filter reads.
		const visible = touched(compToCanvas, [0, 0, full.width, full.height], size, 2);
		if (!visible || !touched(canvasToComp, [0, 0, size.width, size.height], full, 1)) return null;
		const all = !!clip.threeD;
		const src = this.source.at(shown);
		if (!src) return null;
		const view = {
			region: all || shrinks(canvasToComp, scale) ? undefined : visible,
			area: all ? null : mappedBounds(compToCanvas, [0, 0, full.width, full.height]),
		};
		const out = this.chain.run(f, plan, inCanvas(src, plan), view, (at) => {
			const p = this.source.at(pictureLocalFrame(clip, at, settings.fps));
			return p ? settle(emit, 'picture', inCanvas(p, plan), size).ref : EMPTY;
		});
		return this.placed(out, compToCanvas, canvasToComp, opacity);
	}

	private placed(p: Placed, compToCanvas: Map3, canvasToComp: Map3, opacity: number): LayerPicture | null {
		if (p.ref === EMPTY || p.opacity <= 0) return null;
		const back = product(canvasToComp, p.inv);
		return {
			ref: p.ref,
			width: p.width,
			height: p.height,
			compToCanvas: product(p.map, compToCanvas),
			canvasToComp: back,
			opacity: opacity * p.opacity,
			opaque: p.opaque,
			...(p.ink ? { ink: p.ink } : {}),
			...(shrinks(back, this.scene.env.scale) ? { mips: true } : {}),
		};
	}

	private readonly bySource = new WeakMap<ResolvedLayerProps, readonly ResolvedEffect[]>();
	/** The effects the chain runs: a solid takes its colour effects as numbers when nothing else touches it. */
	private effects(props: ResolvedLayerProps): readonly ResolvedEffect[] {
		if (!this.source.color || !this.plain) return props.effects;
		let e = this.bySource.get(props);
		if (!e) {
			e = [];
			this.bySource.set(props, e);
		}
		return e;
	}

	private graded(src: SourcePicture, props: ResolvedLayerProps): SourcePicture {
		const { color } = this.source;
		const run = props.effects.filter(
			(e) => e.enabled && !!defaultEffectRegistry.get(e.effectId, e.effectVersion)?.color,
		);
		if (!color || !run.length) return src;
		const c: [number, number, number] = [color[0], color[1], color[2]];
		const { lut } = this.chain.colorRun(run);
		if (!lut) return src;
		applyLut(lut, c);
		return { ...src, ref: solid(this.scene, [c[0], c[1], c[2], color[3]]) };
	}
}

/** The source in the canvas of the chain. */
function inCanvas(src: SourcePicture, { layout: L }: ChainPlan): Placed {
	const k = L.pxScale;
	const [x, y, w, h] = src.rect;
	return placedIn(src.ref, src.size, [L.box.x + x * k, L.box.y + y * k, w * k, h * k], src.opaque);
}
