// A planned shader effect, transition or blend (`FxEffectPlan`) as passes: what compositions/src/fx/host.ts does with GL
// objects, written as data.
import type { FxEffectPlan, FxUniform } from '@jasper/project';
import { EMPTY, type ResourceRef } from '../contract.ts';
import type { Emitter, Input, PassSpec, Rect, Size } from './emit.ts';

export type Texture =
	| { ref: ResourceRef; width: number; height: number; mips?: boolean }
	| { lut: ResourceRef; size: number };
export type Samples = { layers: readonly ResourceRef[]; offsets: readonly number[]; valid: number };

export const uniform = (name: string, ...value: number[]): FxUniform => ({ name, type: 'float', value });

/** `r` of a canvas in a pass of another resolution. */
function shrunk(r: Rect, canvas: Size, size: Size): Rect {
	const x = size.width / canvas.width;
	const y = size.height / canvas.height;
	const x0 = Math.max(0, Math.floor(r[0] * x) - 1);
	const y0 = Math.max(0, Math.floor(r[1] * y) - 1);
	const x1 = Math.min(size.width, Math.ceil((r[0] + r[2]) * x) + 1);
	const y1 = Math.min(size.height, Math.ceil((r[1] + r[3]) * y) + 1);
	return [x0, y0, x1 - x0, y1 - y0];
}

export function runPlan(
	emit: Emitter,
	label: string,
	plan: FxEffectPlan,
	source: Input,
	builtins: readonly FxUniform[],
	textures: Readonly<Record<string, Texture | null>>,
	opts: {
		samples?: Samples | null;
		/** Whose tables these are: their keys are unique within it. */
		owner?: string;
		/** Of the last pass: the pixels somebody looks at, what lies under it, another size. */
		region?: Rect;
		base?: ResourceRef;
		size?: Size;
		/** Pixels of the canvas the intermediate passes must draw. */
		within?: Rect;
		/** Regions of passes by the name of their output. */
		regions?: Readonly<Record<string, Rect | null>>;
	} = {},
): ResourceRef {
	const { samples } = opts;
	const shared: Record<string, Input> = {};
	const sizes: FxUniform[] = [];
	for (const [name, t] of Object.entries(textures)) {
		if (t && 'lut' in t) {
			shared[name] = { ref: t.lut };
			sizes.push(uniform(`${name}_size`, t.size, 1));
		} else {
			if (t) shared[name] = { ref: t.ref, ...(t.mips ? { mips: true } : {}) };
			sizes.push(uniform(`${name}_size`, t?.width ?? 0, t?.height ?? 0));
		}
	}
	const src: Input = plan.sourceMipmaps ? { ...source, mips: true } : source;
	shared.u_source = src;
	if (samples?.layers.length) shared.u_samples = { ref: EMPTY, layers: samples.layers };
	const count = samples?.layers.length ?? 0;
	const frame: FxUniform[] = [
		uniform('u_flipY', 0),
		uniform('u_sampleCount', count),
		uniform('u_sampleOffsets', ...(samples?.offsets ?? [])),
		uniform('u_sampleValid', samples?.valid ?? 0),
	];
	const texels = (list: readonly FxUniform[], to: Record<string, Input>) => {
		for (const u of list)
			if (u.type === 'texels')
				to[u.name] = {
					ref: emit.data(`${opts.owner ?? ''}:${label}:${u.name}:${u.key}`, u.data ?? new Float32Array(4)),
					filter: 'nearest',
				};
	};
	texels(plan.uniforms, shared);
	let prev = src;
	for (const p of plan.passes) {
		const last = p.output === null;
		const size = last && opts.size ? opts.size : { width: p.width, height: p.height };
		const inputs: Record<string, Input> = { ...shared, u_prev: prev };
		texels(p.uniforms, inputs);
		const named = last ? null : opts.regions?.[p.output!];
		const spec: PassSpec = {
			label: `${label}#${p.index}`,
			fragment: p.source,
			format: p.format,
			size,
			inputs,
			uniforms: [
				[
					uniform('u_resolution', size.width, size.height),
					uniform('u_texel', 1 / size.width, 1 / size.height),
				],
				frame,
				sizes,
				builtins,
				plan.uniforms,
				p.uniforms,
			],
			...(p.vertex
				? {
						vertex: { source: p.vertex.source, vertices: p.vertex.vertices, instances: p.vertex.instances },
						blend: p.vertex.blend,
					}
				: {}),
			...(last && opts.region ? { region: opts.region } : {}),
			...(last && opts.base !== undefined ? { base: opts.base } : {}),
			...(named ? { region: named } : {}),
		};
		if (!last && opts.within && !p.vertex) spec.region = shrunk(opts.within, plan.canvas, size);
		const ref = named === null && opts.regions && p.output! in opts.regions ? EMPTY : emit.pass(spec);
		prev = {
			ref,
			filter: p.format === 'rgba32f' ? 'nearest' : p.filter,
			...(p.mipmaps ? { mips: true } : {}),
		};
		if (!last) shared[`u_${p.output}`] = prev;
	}
	return prev.ref;
}
