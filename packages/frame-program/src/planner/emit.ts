// Writes passes, sources and tables of a range: interning, the uniform words of a program, the content key of a pass.
import type { FxUniform, Mesh } from '@jasper/project';
import {
	type BakeRequest,
	type DrawRecord,
	EMPTY,
	type Filter,
	type FrameRecord,
	type PassRecord,
	type PassShape,
	type RangeTables,
	type Refusal,
	type ResourceRef,
	type SamplerDef,
	type SourceDef,
	type SourceUse,
	sourceRef,
	sourceUseOf,
	type TextureFormat,
	type UniformDef,
	type UniformType,
} from '../contract.ts';

export type Rect = readonly [x: number, y: number, width: number, height: number];
export type Size = { width: number; height: number };

/** What the text of a program declares and reads. */
type Program = {
	index: number;
	uniforms: UniformDef[];
	/** Offset in words and size of each uniform. */
	slots: Map<string, { at: number; words: number; int: boolean }>;
	words: number;
	samplers: { name: string; dim: '2d' | '3d' | 'array' }[];
	shapes: Map<string, number>;
};

export type Input = {
	ref: ResourceRef;
	filter?: Filter;
	mips?: boolean;
	wrap?: SamplerDef['wrap'];
	/** `sampler2DArray`: the layers (ref is ignored). */
	layers?: readonly ResourceRef[];
};

export type PassSpec = {
	label: string;
	fragment: string;
	vertex?: { source: string; vertices: number; instances: number };
	blend?: PassShape['blend'];
	format?: TextureFormat;
	size: Size;
	region?: Rect;
	base?: ResourceRef;
	copy?: boolean;
	/** By sampler name; a sampler without an input reads `EMPTY`. */
	inputs: Readonly<Record<string, Input>>;
	/** Later lists win. */
	uniforms: readonly (readonly FxUniform[])[];
};

/** One draw of a list: like a pass, on a mesh (null = the covering triangle). */
export type DrawSpec = Pick<PassSpec, 'label' | 'fragment' | 'blend' | 'inputs' | 'uniforms'> & {
	mesh: { index: number; vertex: string } | null;
	depth: NonNullable<PassShape['draw']>['depth'];
	offset?: [factor: number, units: number];
	viewport?: Rect;
};
export type ListSpec = {
	label: string;
	format?: TextureFormat;
	size: Size;
	samples: 1 | 2 | 4;
	depth: boolean;
	draws: readonly DrawSpec[];
};

const WORDS: Record<UniformType, number> = {
	float: 1,
	vec2: 2,
	vec3: 3,
	vec4: 4,
	mat3: 9,
	mat4: 16,
	int: 1,
	bool: 1,
	ivec2: 2,
	ivec3: 3,
	ivec4: 4,
};
const DECLARED = /^\s*uniform\s+(?:(?:highp|mediump|lowp)\s+)?(\w+)\s+(\w+)\s*(?:\[\s*(\d+)\s*\])?\s*;/;
const NAME = /\b[a-zA-Z_]\w*/g;

/** The uniforms and samplers a program reads: declared ones its code never mentions are left out. */
function reflect(index: number, fragment: string, vertex: string | undefined): Program {
	const found = new Map<string, { type: string; count: number }>();
	const used = new Set<string>();
	for (const line of `${fragment}\n${vertex ?? ''}`.replace(/\/\*[\s\S]*?\*\//g, '').split('\n')) {
		const code = line.replace(/\/\/.*$/, '');
		const d = DECLARED.exec(code);
		if (d) {
			if (!found.has(d[2]!)) found.set(d[2]!, { type: d[1]!, count: Number(d[3] ?? 1) });
			const rest = code.slice(code.indexOf(';') + 1);
			for (const n of rest.match(NAME) ?? []) used.add(n);
		} else for (const n of code.match(NAME) ?? []) used.add(n);
	}
	const p: Program = { index, uniforms: [], slots: new Map(), words: 0, samplers: [], shapes: new Map() };
	for (const [name, { type, count }] of found) {
		if (!used.has(name)) continue;
		if (type === 'sampler2D') p.samplers.push({ name, dim: '2d' });
		else if (type === 'sampler3D') p.samplers.push({ name, dim: '3d' });
		else if (type === 'sampler2DArray') p.samplers.push({ name, dim: 'array' });
		else {
			const one = WORDS[type as UniformType];
			if (!one) throw new Error(`frame program: uniform ${type} ${name} is not supported`);
			const int = type === 'bool' || type.startsWith('i');
			p.uniforms.push({ name, type: type as UniformType, count });
			p.slots.set(name, { at: p.words, words: one * count, int });
			p.words += one * count;
		}
	}
	return p;
}

/** Two 32-bit lanes over integers; `value` is their 53-bit mix. */
class Hash {
	private a = 0x9e3779b9;
	private b = 0x85ebca6b;
	add(x: number): this {
		this.a = Math.imul(this.a ^ x, 0x01000193);
		this.a ^= this.a >>> 15;
		this.b = Math.imul(this.b ^ x ^ (x >>> 16), 0x5bd1e995);
		this.b ^= this.b >>> 13;
		return this;
	}
	/** A key: more than 32 bits. */
	key(x: number): this {
		return this.add(x | 0).add(Math.floor(x / 4294967296));
	}
	get value(): number {
		return ((this.b >>> 0) & 0x1fffff) * 4294967296 + (this.a >>> 0);
	}
}

const CLAMPED = new Map<string, string>();
/** A program for a float target that stores what an 8-bit one would, without the rounding: 0…1. */
function clamped(fragment: string): string {
	let s = CLAMPED.get(fragment);
	if (!s) {
		const out = /\bout\s+(?:(?:highp|mediump|lowp)\s+)?vec4\s+(\w+)\s*;/.exec(fragment)?.[1];
		if (!out) throw new Error('frame program: a program without a vec4 output');
		s = `${fragment.replace(/\bvoid\s+main\s*\(\s*(?:void\s*)?\)/, 'void fp_main()')}
void main() { fp_main(); ${out} = clamp(${out}, 0.0, 1.0); }
`;
		CLAMPED.set(fragment, s);
	}
	return s;
}

const FILTERS: Record<Filter, number> = { linear: 0, nearest: 1 };
const WRAPS = { 'repeat-x': 1, repeat: 2 } as const;
const FORMATS: Record<TextureFormat, number> = { rgba8: 0, rgba16f: 1, rgba32f: 2, depth24: 3 };
const BLENDS: Record<PassShape['blend'], number> = { replace: 0, over: 1, add: 2, max: 3, min: 4 };

export class Emitter {
	readonly tables: RangeTables = { programs: [], shapes: [], sources: [], data: [], bakes: [], meshes: [] };
	private readonly programs = new Map<string, Map<string, Program>>();
	private readonly sourceIds = new Map<string, number>();
	/** Texel tables seen once (their bytes were transient) and, from the second frame on, for good. */
	private readonly texels = new Map<string, { source: number; frame: number; kept: boolean }>();
	/** The same of meshes, by their content; `id` is one number per content. */
	private readonly meshes = new Map<string, { mesh: number; id: number; frame: number; kept: boolean }>();
	private readonly meshNames = new WeakMap<Mesh, string>();
	private readonly meshIds: number[] = [];
	/** Sources that show what an earlier one shows (a table sent again): its index, for the content keys. */
	private readonly twins = new Map<number, number>();
	private readonly lists = new Map<string, number>();
	private passes: PassRecord[] = [];
	private uses: SourceUse[] = [];
	private useKeys: number[] = [];
	private refusals: Refusal[] = [];
	/** Passes of the frame by their key: the same picture is made once. */
	private made = new Map<number, number>();
	private frame = 0;
	private lastKey = -1;

	/** `deep`: more than 8 bits between passes. */
	constructor(readonly deep = false) {}

	begin(frame: number): void {
		this.frame = frame;
		this.passes = [];
		this.made = new Map();
		this.uses = [];
		this.useKeys = [];
		this.refusals = [];
	}

	/** The record of the frame: only what its output needs. */
	end(output: ResourceRef): FrameRecord {
		const key = this.keyOf(output);
		const same = this.refusals.length === 0 && key === this.lastKey;
		this.lastKey = this.refusals.length ? -1 : key;
		const { frame, refusals } = this;
		if (same) return { frame, same, sources: [], passes: [], output: EMPTY, unsupported: [] };
		return { frame, same, ...this.live(output), unsupported: refusals };
	}

	/** Drops passes and sources nothing reads. */
	private live(output: ResourceRef): Pick<FrameRecord, 'passes' | 'sources' | 'output'> {
		const { passes, uses } = this;
		const need = new Uint8Array(passes.length);
		const needUse = new Uint8Array(uses.length);
		const mark = (r: ResourceRef) => {
			if (r >= 0) need[r] = 1;
			else if (r <= -2) needUse[sourceUseOf(r)] = 1;
		};
		mark(output);
		let dead = 0;
		for (let i = passes.length - 1; i >= 0; i--) {
			if (!need[i]) {
				dead++;
				continue;
			}
			mark(passes[i]!.base);
			for (const r of passes[i]!.inputs) mark(r);
			for (const d of passes[i]!.draws ?? []) for (const r of d.inputs) mark(r);
		}
		if (dead === 0 && !needUse.includes(0)) return { passes, sources: uses, output };
		const at = new Int32Array(passes.length);
		const useAt = new Int32Array(uses.length);
		let n = 0;
		for (let i = 0; i < passes.length; i++) if (need[i]) at[i] = n++;
		n = 0;
		for (let i = 0; i < uses.length; i++) if (needUse[i]) useAt[i] = n++;
		const map = (r: ResourceRef) => (r >= 0 ? at[r]! : r <= -2 ? sourceRef(useAt[sourceUseOf(r)]!) : r);
		return {
			passes: passes
				.filter((_, i) => need[i])
				.map((p) => ({
					...p,
					base: map(p.base),
					inputs: p.inputs.map(map),
					...(p.draws ? { draws: p.draws.map((d) => ({ ...d, inputs: d.inputs.map(map) })) } : {}),
				})),
			sources: uses.filter((_, i) => needUse[i]),
			output: map(output),
		};
	}

	refuse(clipId: string | null, feature: string, detail = ''): void {
		if (!this.refusals.some((r) => r.clipId === clipId && r.feature === feature && r.detail === detail))
			this.refusals.push({ clipId, feature, detail });
	}

	/** A source of the range, by its identity. */
	source(id: string, make: () => SourceDef): number {
		let i = this.sourceIds.get(id);
		if (i === undefined) {
			i = this.tables.sources.push(make()) - 1;
			this.sourceIds.set(id, i);
		}
		return i;
	}

	use(source: number, pick: SourceUse['pick'] = 'nearest', index = 0, time = 0): ResourceRef {
		const { uses } = this;
		for (let i = 0; i < uses.length; i++) {
			const u = uses[i]!;
			if (u.source === source && u.pick === pick && u.index === index && u.time === time) return sourceRef(i);
		}
		uses.push({ source, pick, index, time });
		this.useKeys.push(
			new Hash()
				.add(0x50)
				.add(this.twins.get(source) ?? source)
				.add(pick === 'at' ? 1 : 0)
				.add(index)
				.key(time).value,
		);
		return sourceRef(uses.length - 1);
	}

	sourceDef(ref: ResourceRef): SourceDef | null {
		return ref <= -2 ? this.tables.sources[this.uses[sourceUseOf(ref)]!.source]! : null;
	}

	/** The request behind a baked picture, and which of its pictures it is. */
	bakedOf(ref: ResourceRef): { bake: BakeRequest; index: number } | null {
		const def = this.sourceDef(ref);
		return def?.kind === 'baked'
			? { bake: this.tables.bakes[def.bake]!, index: this.uses[sourceUseOf(ref)]!.index }
			: null;
	}

	/** `data` named by its numbers. */
	table(data: Float32Array, width = 1024): ResourceRef {
		const h = new Hash().add(data.length).add(width);
		for (const x of new Int32Array(data.buffer, data.byteOffset, data.length)) h.add(x);
		return this.data(`#${h.value}`, data, width);
	}

	/** Numbers for `texelFetch`, 1024 texels per row, named by their content. */
	data(key: string, data: Float32Array, width = 1024): ResourceRef {
		const hit = this.texels.get(key);
		if (hit && (hit.kept || hit.frame === this.frame)) return this.use(hit.source);
		const texels = Math.max(1, Math.ceil(data.length / 4));
		const w = Math.min(width, texels);
		const h = Math.ceil(texels / w);
		const full = new Float32Array(w * h * 4);
		full.set(data.length > full.length ? data.subarray(0, full.length) : data);
		const block = this.tables.data.push({
			bytes: new Uint8Array(full.buffer),
			// A table that comes back in a later frame is sent again, to stay.
			...(hit ? {} : { transient: true }),
		});
		const source =
			this.tables.sources.push({
				kind: 'texels',
				format: 'rgba32f',
				width: w,
				height: h,
				opaque: false,
				data: block - 1,
			}) - 1;
		if (hit) this.twins.set(source, hit.source);
		this.texels.set(key, { source, frame: this.frame, kept: !!hit });
		return this.use(source);
	}

	/** RGBA float pixels named by `key`, sent once. */
	floats(key: string, { width, height }: Size, make: () => Float32Array): ResourceRef {
		return this.use(
			this.source(`floats:${key}`, () => {
				const px = make();
				const bytes = new Uint8Array(px.buffer, px.byteOffset, px.byteLength);
				const data = this.tables.data.push({ bytes }) - 1;
				return { kind: 'texels', format: 'rgba32f', width, height, opaque: false, data };
			}),
		);
	}

	/** An opaque or premultiplied RGBA8 picture named by `key`; `keep` = more than one frame shows it. */
	picture(key: string, { width, height }: Size, keep: boolean, make: () => Uint8ClampedArray): ResourceRef {
		const id = `picture:${key}`;
		let source = this.sourceIds.get(id);
		// The bytes of a picture that is not kept are gone after its frame.
		if (source === undefined || (!keep && this.texels.get(id)?.frame !== this.frame)) {
			const px = make();
			const bytes = new Uint8Array(px.buffer, px.byteOffset, px.byteLength);
			const data = this.tables.data.push({ bytes, ...(keep ? {} : { transient: true }) }) - 1;
			const twin = source;
			source =
				this.tables.sources.push({ kind: 'texels', format: 'rgba8', width, height, opaque: false, data }) - 1;
			if (twin !== undefined) this.twins.set(source, this.twins.get(twin) ?? twin);
			this.sourceIds.set(id, source);
			this.texels.set(id, { source, frame: this.frame, kept: keep });
		}
		return this.use(source);
	}

	/** A mesh with the vertices of `Mesh`: position, normal, uv, kind. */
	mesh(m: Mesh): number {
		let name = this.meshNames.get(m);
		if (!name) {
			const h = new Hash().add(m.vertices.length);
			for (const x of new Int32Array(m.vertices.buffer, m.vertices.byteOffset, m.vertices.length)) h.add(x);
			for (const x of m.indices) h.add(x);
			name = `${m.vertices.length}:${m.indices.length}:${h.value}`;
			this.meshNames.set(m, name);
		}
		const hit = this.meshes.get(name);
		if (hit && (hit.kept || hit.frame === this.frame)) return hit.mesh;
		const block = (a: Float32Array | Uint32Array) =>
			this.tables.data.push({
				bytes: new Uint8Array(a.slice().buffer),
				...(hit ? {} : { transient: true }),
			}) - 1;
		const mesh =
			this.tables.meshes.push({
				vertices: block(m.vertices),
				stride: 9,
				attributes: [
					{ location: 0, size: 3, offset: 0 },
					{ location: 1, size: 3, offset: 3 },
					{ location: 2, size: 2, offset: 6 },
					{ location: 3, size: 1, offset: 8 },
				],
				indices: block(m.indices),
				count: m.indices.length,
			}) - 1;
		const id = hit?.id ?? this.meshes.size;
		this.meshIds.push(id);
		this.meshes.set(name, { mesh, id, frame: this.frame, kept: !!hit });
		return mesh;
	}

	/** A `size`³ RGB table, named by its content. */
	lut(key: string, size: number, make: () => Float32Array): ResourceRef {
		return this.use(
			this.source(`lut:${key}`, () => ({
				kind: 'lut3d',
				size,
				width: size,
				height: size,
				opaque: true,
				data: this.tables.data.push({ bytes: new Uint8Array(make().slice(0, size ** 3 * 3).buffer) }) - 1,
			})),
		);
	}

	/** The content key of a resource. */
	keyOf(ref: ResourceRef): number {
		return ref >= 0 ? this.passes[ref]!.key : ref === EMPTY ? 1 : this.useKeys[sourceUseOf(ref)]!;
	}

	passOf(ref: ResourceRef): PassRecord | null {
		return ref >= 0 ? this.passes[ref]! : null;
	}

	private program(fragment: string, vertex: string | undefined): Program {
		let byVertex = this.programs.get(fragment);
		if (!byVertex) {
			byVertex = new Map();
			this.programs.set(fragment, byVertex);
		}
		let p = byVertex.get(vertex ?? '');
		if (!p) {
			p = reflect(this.tables.programs.length, fragment, vertex);
			this.tables.programs.push(vertex === undefined ? { fragment } : { fragment, vertex });
			byVertex.set(vertex ?? '', p);
		}
		return p;
	}

	/** The words and resources of a draw of program `p`, added to `h`; `name` tells its shape among those of `p`. */
	private bind(
		p: Program,
		s: Pick<PassSpec, 'inputs' | 'uniforms'>,
		h: Hash,
	): { inputs: ResourceRef[]; values: Float32Array; name: string } {
		const values = new Float32Array(p.words);
		const ints = new Int32Array(values.buffer);
		for (const list of s.uniforms)
			for (const u of list) {
				const slot = p.slots.get(u.name);
				if (!slot) continue;
				const n = Math.min(slot.words, u.value.length);
				const to = slot.int ? ints : values;
				for (let i = 0; i < n; i++) to[slot.at + i] = u.value[i]!;
			}
		const inputs: ResourceRef[] = [];
		let name = '';
		for (const d of p.samplers) {
			const x = s.inputs[d.name];
			const layers = d.dim === 'array' ? (x?.layers ?? []) : null;
			const flags =
				FILTERS[x?.filter ?? 'linear'] +
				(x?.mips ? 2 : 0) +
				(layers ? 4 * (layers.length + 1) : 0) +
				(x?.wrap ? 64 * WRAPS[x.wrap] : 0);
			name += `|${flags}`;
			h.add(flags);
			for (const r of layers ?? [x?.ref ?? EMPTY]) {
				inputs.push(r);
				h.key(this.keyOf(r));
			}
		}
		for (let i = 0; i < ints.length; i++) h.add(ints[i]!);
		return { inputs, values, name };
	}

	/** The index of a shape of `p`, by its name. */
	private shape(
		p: Program,
		name: string,
		inputs: PassSpec['inputs'],
		rest: Omit<PassShape, 'program' | 'samplers' | 'uniforms'>,
	): number {
		let index = p.shapes.get(name);
		if (index === undefined) {
			const samplers = p.samplers.map((d): SamplerDef => {
				const x = inputs[d.name];
				return {
					name: d.name,
					...(d.dim === '2d' ? {} : { dim: d.dim }),
					filter: x?.filter ?? 'linear',
					...(x?.mips ? { mips: true } : {}),
					...(d.dim === 'array' ? { layers: x?.layers?.length ?? 0 } : {}),
					...(x?.wrap ? { wrap: x.wrap } : {}),
				};
			});
			const { format, blend, ...more } = rest;
			index =
				this.tables.shapes.push({
					program: p.index,
					format,
					blend,
					samplers,
					uniforms: p.uniforms,
					...more,
				}) - 1;
			p.shapes.set(name, index);
		}
		return index;
	}

	pass(s: PassSpec): ResourceRef {
		const shallow = (s.format ?? 'rgba8') === 'rgba8';
		const p = this.program(this.deep && shallow ? clamped(s.fragment) : s.fragment, s.vertex?.source);
		const format = shallow ? (this.deep ? 'rgba16f' : 'rgba8') : s.format!;
		const blend = s.blend ?? 'replace';
		const { width, height } = s.size;
		const region = s.region ?? [0, 0, width, height];
		const base = s.base ?? EMPTY;
		const h = new Hash().add(p.index).add(FORMATS[format]).add(BLENDS[blend]);
		h.add(width)
			.add(height)
			.add(region[0])
			.add(region[1])
			.add(region[2])
			.add(region[3])
			.key(this.keyOf(base));
		const { inputs, values, name } = this.bind(p, s, h);
		const draw: PassRecord['draw'] = s.vertex ? [s.vertex.vertices, s.vertex.instances] : [3, 1];
		h.add(draw[0]).add(draw[1]);
		const known = this.made.get(h.value);
		if (known !== undefined) return known;
		const shape = this.shape(p, `${s.label}|${format}|${blend}|${!!s.copy}${name}`, s.inputs, {
			format,
			blend,
			...(s.copy ? { copy: true as const } : {}),
			label: s.label,
		});
		return this.add({
			shape,
			width,
			height,
			region: [region[0], region[1], region[2], region[3]],
			base,
			inputs,
			values,
			draw,
			key: h.value,
		});
	}

	private add(p: PassRecord): ResourceRef {
		this.made.set(p.key, this.passes.length);
		return this.passes.push(p) - 1;
	}

	/** Draws on meshes into one target (contract version 2). */
	list(s: ListSpec): ResourceRef {
		const shallow = (s.format ?? 'rgba8') === 'rgba8';
		const deep = this.deep && shallow;
		const format = deep ? 'rgba16f' : (s.format ?? 'rgba8');
		const { width, height } = s.size;
		const h = new Hash()
			.add(0x1157)
			.add(FORMATS[format])
			.add(s.samples)
			.add(s.depth ? 1 : 0);
		h.add(width).add(height);
		const made = s.draws.map((d) => {
			const p = this.program(deep ? clamped(d.fragment) : d.fragment, d.mesh?.vertex);
			const viewport = d.viewport ?? [0, 0, width, height];
			const blend = d.blend ?? 'replace';
			const state = { depth: d.depth, ...(d.offset ? { offset: d.offset } : {}) };
			h.add(p.index)
				.add(BLENDS[blend])
				.add(d.mesh ? this.meshIds[d.mesh.index]! : -1);
			for (const x of viewport) h.add(x);
			const how = `${d.label}|${format}|${blend}|${state.depth}|${d.offset ?? ''}`;
			for (let i = 0; i < how.length; i++) h.add(how.charCodeAt(i));
			return { p, d, blend, state, how, viewport, ...this.bind(p, d, h) };
		});
		const known = this.made.get(h.value);
		if (known !== undefined) return known;
		const draws = made.map(
			({ p, d, blend, state, how, viewport: v, inputs, values, name }): DrawRecord => ({
				shape: this.shape(p, `${how}${name}`, d.inputs, { format, blend, draw: state, label: d.label }),
				mesh: d.mesh?.index ?? -1,
				viewport: [v[0], v[1], v[2], v[3]],
				inputs,
				values,
			}),
		);
		const own = `${s.label}|${format}|${s.samples}|${s.depth}`;
		let shape = this.lists.get(own);
		if (shape === undefined) {
			shape =
				this.tables.shapes.push({
					program: -1,
					format,
					blend: 'replace',
					samplers: [],
					uniforms: [],
					list: { samples: s.samples, depth: s.depth },
					label: s.label,
				}) - 1;
			this.lists.set(own, shape);
		}
		return this.add({
			shape,
			width,
			height,
			region: [0, 0, width, height],
			base: EMPTY,
			inputs: [],
			values: new Float32Array(0),
			draw: [0, 0],
			draws,
			key: h.value,
		});
	}
}
