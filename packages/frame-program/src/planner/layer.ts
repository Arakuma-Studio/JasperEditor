// One clip of a sequence: what never changes about it is worked out once, its picture at a frame is cheap.
import {
	applyLut,
	clipContentTime,
	defaultEffectRegistry,
	fadeFactor,
	layerMapOf,
	type Mat3,
	multiplyMat3,
	type RenderVisualClip,
	type ResolvedEffect,
	type ResolvedLayerProps,
	resolveCachedLayerProps,
	sideCompToCanvas,
	textContentPad,
} from '@jasper/project';
import { EMPTY, type ResourceRef } from '../contract.ts';
import { fxRemapFrame } from '../fx/time.ts';
import { pictureLocalFrame } from '../layers/timing.ts';
import { INGEST_FS } from '../shaders/layer.ts';
import { type ChainFrame, type ChainPlan, EffectChain, type SideTransition } from './chain.ts';
import type { Rect, Size } from './emit.ts';
import { type Map3, mapsInside, touched } from './geometry.ts';
import { uniform } from './plan-passes.ts';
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
		this.plain =
			!clip.masks?.length &&
			specs.every(
				({ id, spec, e }) =>
					spec?.appliesTo !== 'video' || (((spec.color && !spec.gpu) || FLIPS.has(id)) && !e.masks?.length),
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
			return src && this.place(this.graded(src, props), layerToComp, opacity);
		}
		const L = plan.layout;
		const compToCanvas = sideCompToCanvas(layerToComp, L);
		if (!compToCanvas) return null;
		const s = L.pxScale;
		const canvasToComp = multiplyMat3(layerToComp.slice(0, 9) as unknown as Mat3, [
			1 / s,
			0,
			-L.padding.left,
			0,
			1 / s,
			-L.padding.top,
			0,
			0,
			1,
		]);
		const size = { width: L.width, height: L.height };
		const full = { width: settings.width, height: settings.height };
		// What of the canvas the frame shows, with the neighbours a filter reads.
		const visible = touched(compToCanvas, [0, 0, full.width, full.height], size, 2);
		if (!visible || !touched(canvasToComp, [0, 0, size.width, size.height], full, 1)) return null;
		const mips = shrinks(canvasToComp, scale);
		const wanted = mips || clip.threeD ? undefined : visible;
		const src = this.source.at(shown);
		if (!src) return null;
		const region = EffectChain.inputRegion(plan, wanted);
		const out = this.chain.run(f, plan, this.ingest(src, plan, region), wanted, (at) => {
			const p = this.source.at(pictureLocalFrame(clip, at, settings.fps));
			return p ? this.ingest(p, plan, undefined, true).ref : EMPTY;
		});
		return {
			...size,
			ref: out.ref,
			compToCanvas,
			canvasToComp,
			opacity,
			opaque:
				src.opaque &&
				this.plain &&
				!L.padding.left &&
				!L.padding.top &&
				!L.padding.right &&
				!L.padding.bottom,
			...(mips ? { mips } : {}),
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

	/** A source without effects, placed as it is. */
	private place(src: SourcePicture, layerToComp: Mat3, opacity: number): LayerPicture | null {
		const [x, y, w, h] = src.rect;
		// One colour has no texels to place: its picture is as large as the layer.
		const { width, height } =
			src.size.width === 1 && src.size.height === 1 ? { width: w, height: h } : src.size;
		const sx = width / w;
		const sy = height / h;
		const inv = sideCompToCanvas(layerToComp, { padding: { left: 0, top: 0 }, pxScale: 1 });
		if (!inv) return null;
		const compToCanvas = multiplyMat3([sx, 0, -x * sx, 0, sy, -y * sy, 0, 0, 1], inv as unknown as Mat3);
		const canvasToComp = multiplyMat3(layerToComp.slice(0, 9) as unknown as Mat3, [
			1 / sx,
			0,
			x,
			0,
			1 / sy,
			y,
			0,
			0,
			1,
		]);
		return {
			ref: src.ref,
			width,
			height,
			compToCanvas,
			canvasToComp,
			opacity,
			opaque: src.opaque,
			...(shrinks(canvasToComp, this.scene.env.scale) ? { mips: true } : {}),
		};
	}

	/** The source in the canvas of the chain; itself when their pixels are the same. */
	private ingest(
		src: SourcePicture,
		{ layout: L }: ChainPlan,
		region: Rect | undefined,
		copy = false,
	): { ref: ResourceRef; mips?: boolean } {
		const k = L.pxScale;
		const [x, y, w, h] = src.rect;
		const rect: Rect = [L.box.x + x * k, L.box.y + y * k, w * k, h * k];
		const { width, height } = src.size;
		if (
			!copy &&
			rect[0] === 0 &&
			rect[1] === 0 &&
			rect[2] === L.width &&
			rect[3] === L.height &&
			((width === L.width && height === L.height) || (width === 1 && height === 1))
		)
			return { ref: src.ref };
		const size = { width: L.width, height: L.height };
		const own = touched([1, 0, 0, 0, 1, 0, 0, 0, 1], rect, size, 0);
		const r = own && region ? intersect(own, region) : own;
		if (!r) return { ref: EMPTY };
		const mips = width > 2 * rect[2] || height > 2 * rect[3];
		return {
			ref: this.scene.env.emit.pass({
				label: `${this.clip.clipId}/picture`,
				fragment: INGEST_FS,
				size,
				region: r,
				inputs: { u_in: { ref: src.ref, ...(mips ? { mips } : {}) } },
				uniforms: [[uniform('u_size', size.width, size.height), uniform('u_rect', ...rect)]],
			}),
		};
	}
}

export function intersect(a: Rect, b: Rect): Rect | null {
	const x0 = Math.max(a[0], b[0]);
	const y0 = Math.max(a[1], b[1]);
	const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
	const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
	return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}

/** The map (picture px → sequence px) shows the picture at less than half its pixels. */
function shrinks(m: Map3, scale: number): boolean {
	const w = Math.abs(m[8]!) || 1;
	const x = Math.hypot(m[0]!, m[3]!);
	const y = Math.hypot(m[1]!, m[4]!);
	return (Math.min(x, y) * scale) / w < 0.5;
}
