// Draws frame programs with WebGL2: the rules of packages/frame-program/src/contract.ts. A pass whose key was drawn for
// the frame before is not drawn again; targets are reused; a pass draws straight onto its base when nothing needs the
// base any more.
import {
	type DrawRecord,
	EMPTY,
	type FrameRecord,
	isSourceRef,
	type PassRecord,
	type PassShape,
	type RangeTables,
	type ResourceRef,
	type SourceDef,
	type SourceUse,
	sourceUseOf,
	UNIFORM_WORDS,
} from '@jasper/frame-program';
import { type Program, Programs } from './programs.ts';
import { type Tex, Textures } from './textures.ts';

/** Pictures from outside the program. Null = not here yet. */
export type Pictures = {
	get(def: SourceDef, use: SourceUse): Tex | null;
	/** Set when one of them only stands in for the right one: nothing made of it is kept. */
	loose?: boolean;
};

type Shape = {
	def: PassShape;
	/** Null for a draw list. */
	program: Program | null;
	samplers: { unit: number; sampler: WebGLSampler; first: number; count: number }[];
	format: number;
};

type Mesh = { vao: WebGLVertexArrayObject; buffers: WebGLBuffer[] };

/** Pictures the range itself carries: colours, tables, LUTs. */
const inTables = (d: SourceDef) => d.kind === 'solid' || d.kind === 'texels' || d.kind === 'lut3d';

/** What belongs to one prepared range: its tables may only be used with its own records. */
export class RangeState {
	readonly shapes: (Shape | undefined)[] = [];
	readonly own = new Map<number, Tex>();
	/** Results by pass key. */
	kept = new Map<number, Tex>();
	last = new Set<number>();
	/** What is kept was drawn from stand-ins: not for the next frame. */
	loose = false;
	readonly meshes = new Map<number, Mesh>();
	constructor(readonly tables: RangeTables) {}
}

/** Premultiplied RGBA as straight, in place. */
export function straight(px: Uint8Array<ArrayBuffer>): Uint8ClampedArray<ArrayBuffer> {
	for (let i = 0; i < px.length; i += 4) {
		const a = px[i + 3]!;
		if (a === 255 || a === 0) continue;
		for (let k = i; k < i + 3; k++) px[k] = Math.min(255, Math.round((px[k]! * 255) / a));
	}
	return new Uint8ClampedArray(px.buffer);
}

export class Executor {
	readonly textures: Textures;
	readonly programs: Programs;
	private readonly samplers = new Map<string, WebGLSampler>();
	private readonly empty: Tex;
	private readonly empty3d: WebGLTexture;
	private readonly scratch: WebGLFramebuffer;
	private readonly listTarget: WebGLFramebuffer;
	private readonly luts = new Map<string, WebGLTexture>();
	private readonly arrays = new Map<string, WebGLTexture>();
	/** Buffers of draw lists by size, format and samples. */
	private readonly buffers = new Map<string, WebGLRenderbuffer>();
	private readonly vao: WebGLVertexArrayObject;
	/** Passes drawn, for the statistics. */
	drawn = 0;

	constructor(readonly gl: WebGL2RenderingContext) {
		for (const e of ['EXT_color_buffer_float', 'EXT_float_blend', 'OES_texture_float_linear'])
			if (!gl.getExtension(e)) throw new Error(`this graphics driver has no ${e}`);
		this.textures = new Textures(gl);
		this.programs = new Programs(gl);
		gl.disable(gl.DITHER);
		gl.disable(gl.DEPTH_TEST);
		gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
		this.vao = gl.createVertexArray()!;
		gl.bindVertexArray(this.vao);
		for (const f of ['linear', 'nearest'] as const)
			for (const mips of [false, true])
				for (const wrap of ['', 'repeat-x', 'repeat']) {
					const s = gl.createSampler()!;
					const base = f === 'linear' ? gl.LINEAR : gl.NEAREST;
					gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, base);
					gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : base);
					gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap ? gl.REPEAT : gl.CLAMP_TO_EDGE);
					gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap === 'repeat' ? gl.REPEAT : gl.CLAMP_TO_EDGE);
					gl.samplerParameteri(s, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
					this.samplers.set(`${f}${mips}${wrap}`, s);
				}
		this.scratch = gl.createFramebuffer()!;
		this.listTarget = gl.createFramebuffer()!;
		this.empty = this.textures.take(1, 1, gl.RGBA8);
		gl.bindTexture(gl.TEXTURE_2D, this.empty.t);
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
		this.empty3d = gl.createTexture()!;
		gl.bindTexture(gl.TEXTURE_3D, this.empty3d);
		gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 1, 1, 1);
	}

	sampler(filter: 'linear' | 'nearest', mips = false, wrap = ''): WebGLSampler {
		return this.samplers.get(`${filter}${mips}${wrap}`)!;
	}

	/** Starts compiling what a record will need. */
	warm(r: RangeState, rec: FrameRecord): void {
		for (const p of rec.passes) {
			this.shape(r, p.shape);
			for (const d of p.draws ?? []) this.shape(r, d.shape);
		}
	}

	/** Lets go of a range: a new one has its own keys and tables. */
	close(r: RangeState): void {
		for (const t of r.own.values()) this.textures.give(t);
		for (const t of r.kept.values()) this.textures.give(t);
		for (const m of r.meshes.values()) this.dropMesh(m);
		r.own.clear();
		r.kept.clear();
		r.meshes.clear();
	}

	private shape(r: RangeState, i: number): Shape {
		let s = r.shapes[i];
		if (s) return s;
		const { gl } = this;
		const def = r.tables.shapes[i]!;
		const text = def.list ? null : r.tables.programs[def.program]!;
		let first = 0;
		s = {
			def,
			program: text && this.programs.get(text.fragment, text.vertex),
			samplers: def.samplers.map((d, unit) => {
				const count = d.dim === 'array' ? (d.layers ?? 0) : 1;
				first += count;
				return { unit, sampler: this.sampler(d.filter, !!d.mips, d.wrap), first: first - count, count };
			}),
			format: { rgba8: gl.RGBA8, rgba16f: gl.RGBA16F, rgba32f: gl.RGBA32F, depth24: gl.DEPTH_COMPONENT24 }[
				def.format
			],
		};
		r.shapes[i] = s;
		return s;
	}

	private own(r: RangeState, use: SourceUse, def: SourceDef): Tex {
		let t = r.own.get(use.source);
		if (t) return t;
		const { gl } = this;
		if (def.kind === 'solid') {
			t = this.textures.take(1, 1, gl.RGBA8);
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, t.t);
			const px = Uint8Array.from(def.color, (v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
			gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		} else if (def.kind === 'texels') {
			const { bytes } = r.tables.data[def.data]!;
			const float = def.format === 'rgba32f';
			t = this.textures.take(def.width, def.height, float ? gl.RGBA32F : gl.RGBA8);
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, t.t);
			const px = float ? new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4) : bytes;
			const type = float ? gl.FLOAT : gl.UNSIGNED_BYTE;
			gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, def.width, def.height, gl.RGBA, type, px);
		} else throw new Error(`source ${def.kind} is not in the tables`);
		r.own.set(use.source, t);
		return t;
	}

	/** LUTs outlive their range: an edit makes a new range with the same tables. */
	private lut(tables: RangeTables, def: SourceDef): WebGLTexture {
		if (def.kind !== 'lut3d') throw new Error('a 3D sampler reads a table');
		const { bytes } = tables.data[def.data]!;
		const words = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
		let a = 0x811c9dc5;
		let b = def.size;
		for (let i = 0; i < words.length; i++) {
			a = Math.imul(a ^ words[i]!, 0x01000193);
			b = Math.imul(b ^ (words[i]! >>> 7) ^ i, 0x5bd1e995);
		}
		return this.lutTexture(
			`${def.size}:${a}:${b}`,
			def.size,
			() => new Float32Array(bytes.buffer, bytes.byteOffset, words.length),
		);
	}

	/** A `size`³ RGB table, red fastest. */
	lutTexture(key: string, size: number, rgb: () => Float32Array): WebGLTexture {
		let t = this.luts.get(key);
		if (t) return t;
		const { gl } = this;
		t = gl.createTexture()!;
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_3D, t);
		gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGB32F, size, size, size);
		gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, size, size, size, gl.RGB, gl.FLOAT, rgb());
		this.luts.set(key, t);
		if (this.luts.size > 24) {
			const [old, tex] = this.luts.entries().next().value!;
			gl.deleteTexture(tex);
			this.luts.delete(old);
		}
		return t;
	}

	/** The finished picture of a record, valid until the next one is drawn; null = black. */
	draw(r: RangeState, rec: FrameRecord, pictures: Pictures): Tex | null {
		const { passes } = rec;
		const { sources } = r.tables;
		if (r.loose) this.renew(r);
		// From the output back: what is not kept has to be drawn, and what that reads.
		const made: (Tex | null)[] = passes.map((p) => r.kept.get(p.key) ?? null);
		const need = new Uint8Array(passes.length);
		/** The last drawn pass that reads each result. */
		const until = new Int32Array(passes.length).fill(-1);
		const mips = new Uint8Array(passes.length);
		const read = (ref: ResourceRef, by: number) => {
			if (ref < 0) return;
			need[ref] = 1;
			until[ref] = Math.max(until[ref]!, by);
		};
		read(rec.output, passes.length);
		for (let i = passes.length - 1; i >= 0; i--) {
			// A kept result without the smaller levels a pass now reads is made again.
			if (mips[i] && made[i]?.levels === 1) made[i] = null;
			if (!need[i] || made[i]) continue;
			const p = passes[i]!;
			read(p.base, i);
			for (const { shape, inputs } of p.draws ?? [p]) {
				const { def, samplers } = this.shape(r, shape);
				for (const { unit, first, count } of samplers)
					for (let k = first; k < first + count; k++) {
						read(inputs[k]!, i);
						if (def.samplers[unit]!.mips && inputs[k]! >= 0) mips[inputs[k]!] = 1;
					}
			}
		}
		const source = (ref: ResourceRef): Tex => {
			const use = rec.sources[sourceUseOf(ref)]!;
			const def = sources[use.source]!;
			const t = inTables(def) ? this.own(r, use, def) : pictures.get(def, use);
			if (!t) throw new Error(`a ${def.kind} picture is missing`);
			return t;
		};
		const get = (ref: ResourceRef): Tex =>
			ref === EMPTY ? this.empty : isSourceRef(ref) ? source(ref) : made[ref]!;
		const known = (i: number) => r.last.has(passes[i]!.key);
		const wasKept = made.map((t) => !!t);
		for (let i = 0; i < passes.length; i++) {
			if (!need[i] || made[i]) continue;
			const p = passes[i]!;
			const { def } = this.shape(r, p.shape);
			const free = (j: number) => j >= 0 && until[j] === i && !wasKept[j] && !known(j);
			const from = p.inputs[0]!;
			if (def.copy && free(from) && this.fits(made[from]!, p, r, !!mips[i])) {
				made[i] = made[from]!;
				made[from] = null;
				continue;
			}
			const b = p.base;
			// A result that will be asked for again (it was in the frame before) is copied, not drawn over.
			const inPlace = free(b) && !p.inputs.includes(b) && (!mips[i] || made[b]!.levels > 1);
			made[i] = def.list
				? this.list(r, p, rec, get, !!mips[i])
				: this.pass(r, p, rec, get, inPlace ? made[b]! : null, !!mips[i]);
			if (inPlace) made[b] = null;
			for (const ref of [b, ...p.inputs, ...(p.draws ?? []).flatMap((d) => d.inputs)])
				if (free(ref) && made[ref]) {
					this.textures.give(made[ref]!);
					made[ref] = null;
				}
		}
		const kept = new Map<number, Tex>();
		made.forEach((t, i) => {
			if (t && need[i]) kept.set(passes[i]!.key, t);
		});
		const now = new Set(kept.values());
		for (const t of r.kept.values()) if (!now.has(t)) this.textures.give(t);
		r.kept = kept;
		r.last = new Set(passes.map((p) => p.key));
		r.loose = !!pictures.loose;
		this.forget(r, rec);
		return rec.output === EMPTY ? null : get(rec.output);
	}

	private renew(r: RangeState): void {
		for (const t of new Set(r.kept.values())) this.textures.give(t);
		r.kept.clear();
		r.last.clear();
	}

	private fits(t: Tex, p: PassRecord, r: RangeState, mips: boolean): boolean {
		const { format } = this.shape(r, p.shape);
		return t.w === p.width && t.h === p.height && t.format === format && (!mips || t.levels > 1);
	}

	/** Lets go of tables only one frame uses, once another is drawn. */
	private forget(r: RangeState, rec: FrameRecord): void {
		const { data, sources, meshes } = r.tables;
		const used = new Set(rec.sources.map((s) => s.source));
		for (const [i, t] of r.own) {
			const def = sources[i]!;
			if (def.kind !== 'texels' || !data[def.data]!.transient || used.has(i)) continue;
			r.own.delete(i);
			this.textures.give(t);
		}
		if (!r.meshes.size) return;
		const drawn = new Set(rec.passes.flatMap((p) => (p.draws ?? []).map((d) => d.mesh)));
		for (const [i, m] of r.meshes) {
			if (!data[meshes[i]!.vertices]!.transient || drawn.has(i)) continue;
			r.meshes.delete(i);
			this.dropMesh(m);
		}
	}

	private pass(
		r: RangeState,
		p: PassRecord,
		rec: FrameRecord,
		get: (ref: ResourceRef) => Tex,
		onto: Tex | null,
		mips: boolean,
	): Tex {
		const { gl } = this;
		const s = this.shape(r, p.shape);
		const { def } = s;
		const program = s.program!;
		const inputs = this.inputs(r, s, p.inputs, rec, get);
		const to = onto ?? this.textures.take(p.width, p.height, s.format, { target: true, mips });
		to.mipped = false;
		const [x, y, w, h] = p.region;
		const whole = x === 0 && y === 0 && w === p.width && h === p.height;
		if (!onto) {
			if (p.base >= 0) {
				const b = get(p.base);
				gl.bindFramebuffer(gl.READ_FRAMEBUFFER, b.fbo);
				gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to.fbo);
				gl.blitFramebuffer(0, 0, b.w, b.h, 0, 0, b.w, b.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
			} else if (!whole || def.blend !== 'replace' || p.draw[0] !== 3) {
				gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
				gl.clearColor(0, 0, 0, 0);
				gl.clear(gl.COLOR_BUFFER_BIT);
			}
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
		gl.viewport(0, 0, p.width, p.height);
		program.use(def.label);
		this.bind(s, inputs);
		this.uniforms(program, def, p);
		if (!whole) {
			gl.enable(gl.SCISSOR_TEST);
			gl.scissor(x, y, w, h);
		}
		this.blend(def);
		gl.drawArraysInstanced(gl.TRIANGLES, 0, p.draw[0], p.draw[1]);
		gl.disable(gl.BLEND);
		gl.disable(gl.SCISSOR_TEST);
		this.drawn++;
		return to;
	}

	private blend(shape: PassShape): void {
		const { gl } = this;
		if (shape.blend === 'replace') {
			gl.disable(gl.BLEND);
			return;
		}
		gl.enable(gl.BLEND);
		gl.blendEquation(shape.blend === 'max' ? gl.MAX : shape.blend === 'min' ? gl.MIN : gl.FUNC_ADD);
		gl.blendFunc(gl.ONE, shape.blend === 'over' ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE);
	}

	/** What a pass or a draw reads. Getting it may draw (a decoded frame, an array): before any state is set. */
	private inputs(
		r: RangeState,
		s: Shape,
		refs: readonly ResourceRef[],
		rec: FrameRecord,
		get: (ref: ResourceRef) => Tex,
	): (Tex | WebGLTexture)[] {
		return s.samplers.map(({ unit, first, count }) => {
			const { dim } = s.def.samplers[unit]!;
			const ref = refs[first]!;
			if (dim === 'array')
				return this.array(
					unit,
					refs.slice(first, first + count).map((x) => (x === EMPTY ? null : get(x))),
				);
			if (dim !== '3d') return get(ref);
			return ref === EMPTY
				? this.empty3d
				: this.lut(r.tables, r.tables.sources[rec.sources[sourceUseOf(ref)]!.source]!);
		});
	}

	private bind(s: Shape, found: readonly (Tex | WebGLTexture)[]): void {
		const { gl } = this;
		for (const { unit, sampler } of s.samplers) {
			const d = s.def.samplers[unit]!;
			gl.activeTexture(gl.TEXTURE0 + unit);
			gl.bindSampler(unit, sampler);
			if (d.dim === 'array') gl.bindTexture(gl.TEXTURE_2D_ARRAY, found[unit] as WebGLTexture);
			else if (d.dim === '3d') gl.bindTexture(gl.TEXTURE_3D, found[unit] as WebGLTexture);
			else {
				const t = found[unit] as Tex;
				gl.bindTexture(gl.TEXTURE_2D, t.t);
				if (d.mips) this.textures.mip(t);
			}
			gl.uniform1i(s.program!.location(d.name), unit);
		}
	}

	/** A draw list, its samples averaged into the target. */
	private list(
		r: RangeState,
		p: PassRecord,
		rec: FrameRecord,
		get: (ref: ResourceRef) => Tex,
		mips: boolean,
	): Tex {
		const { gl } = this;
		const s = this.shape(r, p.shape);
		const { samples, depth } = s.def.list!;
		const shadow = s.def.format === 'depth24';
		const to = this.textures.take(p.width, p.height, s.format, { target: true, mips: mips && !shadow });
		const fbo = shadow ? to.fbo : this.listTarget;
		if (!shadow) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
			this.attach(gl.COLOR_ATTACHMENT0, s.format, p, samples);
			if (depth) this.attach(gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24, p, samples);
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
		gl.depthMask(true);
		gl.clearColor(0, 0, 0, 0);
		gl.clearDepth(1);
		gl.clear((depth || shadow ? gl.DEPTH_BUFFER_BIT : 0) | (shadow ? 0 : gl.COLOR_BUFFER_BIT));
		gl.depthFunc(gl.LEQUAL);
		for (const d of p.draws!) {
			const own = this.shape(r, d.shape);
			const inputs = this.inputs(r, own, d.inputs, rec, get);
			own.program!.use(own.def.label);
			this.bind(own, inputs);
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
			this.uniforms(own.program!, own.def, d);
			this.blend(own.def);
			gl.viewport(...d.viewport);
			const { depth: test, offset } = own.def.draw!;
			if (test === 'none') gl.disable(gl.DEPTH_TEST);
			else gl.enable(gl.DEPTH_TEST);
			gl.depthMask(test === 'write');
			if (offset) {
				gl.enable(gl.POLYGON_OFFSET_FILL);
				gl.polygonOffset(...offset);
			}
			if (d.mesh < 0) gl.drawArrays(gl.TRIANGLES, 0, 3);
			else {
				gl.bindVertexArray(this.mesh(r, d.mesh).vao);
				gl.drawElements(gl.TRIANGLES, r.tables.meshes[d.mesh]!.count, gl.UNSIGNED_INT, 0);
				gl.bindVertexArray(this.vao);
			}
			gl.disable(gl.POLYGON_OFFSET_FILL);
		}
		gl.disable(gl.DEPTH_TEST);
		gl.disable(gl.BLEND);
		gl.depthMask(true);
		if (!shadow) {
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
			gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to.fbo);
			gl.blitFramebuffer(0, 0, p.width, p.height, 0, 0, p.width, p.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
			gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
		}
		this.drawn++;
		return to;
	}

	private attach(point: number, format: number, p: PassRecord, samples: number): void {
		const { gl } = this;
		const key = `${point}:${format}:${p.width}x${p.height}x${samples}`;
		let b = this.buffers.get(key);
		if (!b) {
			b = gl.createRenderbuffer()!;
			gl.bindRenderbuffer(gl.RENDERBUFFER, b);
			const n = samples === 1 ? 0 : samples;
			gl.renderbufferStorageMultisample(gl.RENDERBUFFER, n, format, p.width, p.height);
			this.buffers.set(key, b);
			if (this.buffers.size > 8) {
				const [old, buffer] = this.buffers.entries().next().value!;
				gl.deleteRenderbuffer(buffer);
				this.buffers.delete(old);
			}
		}
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, point, gl.RENDERBUFFER, b);
	}

	private mesh(r: RangeState, i: number): Mesh {
		const had = r.meshes.get(i);
		if (had) return had;
		const { gl } = this;
		const { data, meshes } = r.tables;
		const m = meshes[i]!;
		const vao = gl.createVertexArray()!;
		gl.bindVertexArray(vao);
		const buffers = [gl.createBuffer()!, gl.createBuffer()!];
		gl.bindBuffer(gl.ARRAY_BUFFER, buffers[0]!);
		gl.bufferData(gl.ARRAY_BUFFER, data[m.vertices]!.bytes, gl.STATIC_DRAW);
		for (const a of m.attributes) {
			gl.enableVertexAttribArray(a.location);
			gl.vertexAttribPointer(a.location, a.size, gl.FLOAT, false, m.stride * 4, a.offset * 4);
		}
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffers[1]!);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data[m.indices]!.bytes, gl.STATIC_DRAW);
		gl.bindVertexArray(this.vao);
		const mesh = { vao, buffers };
		r.meshes.set(i, mesh);
		return mesh;
	}

	private dropMesh(m: Mesh): void {
		this.gl.deleteVertexArray(m.vao);
		for (const b of m.buffers) this.gl.deleteBuffer(b);
	}

	/** Pictures of one size as the layers of an array. */
	private array(unit: number, layers: (Tex | null)[]): WebGLTexture {
		const { gl } = this;
		const { w, h, format } = layers.find((x) => x) ?? { w: 1, h: 1, format: gl.RGBA8 };
		const n = Math.max(1, layers.length);
		// By unit: two arrays of one pass must not share a texture.
		const key = `${unit}:${w}x${h}x${n}:${format}`;
		let a = this.arrays.get(key);
		gl.activeTexture(gl.TEXTURE0);
		if (!a) {
			a = gl.createTexture()!;
			gl.bindTexture(gl.TEXTURE_2D_ARRAY, a);
			gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, format, w, h, n);
			this.arrays.set(key, a);
			if (this.arrays.size > 8) {
				const [old, tex] = this.arrays.entries().next().value!;
				gl.deleteTexture(tex);
				this.arrays.delete(old);
			}
		}
		gl.bindTexture(gl.TEXTURE_2D_ARRAY, a);
		gl.bindFramebuffer(gl.FRAMEBUFFER, this.scratch);
		(layers.length ? layers : [null]).forEach((x, z) => {
			const from = x ?? this.empty;
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, from.t, 0);
			if (x) gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, z, 0, 0, w, h);
			else {
				gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, a!, 0, z);
				gl.clearColor(0, 0, 0, 0);
				gl.clear(gl.COLOR_BUFFER_BIT);
			}
		});
		return a;
	}

	private uniforms(program: Program, shape: PassShape, p: PassRecord | DrawRecord): void {
		const { gl } = this;
		const ints = new Int32Array(p.values.buffer, p.values.byteOffset, p.values.length);
		let at = 0;
		for (const u of shape.uniforms) {
			const n = UNIFORM_WORDS[u.type] * u.count;
			const l = program.location(u.name);
			const from = at;
			at += n;
			if (!l) continue;
			const f = p.values.subarray(from, at);
			const i = ints.subarray(from, at);
			switch (u.type) {
				case 'float':
					gl.uniform1fv(l, f);
					break;
				case 'vec2':
					gl.uniform2fv(l, f);
					break;
				case 'vec3':
					gl.uniform3fv(l, f);
					break;
				case 'vec4':
					gl.uniform4fv(l, f);
					break;
				case 'mat3':
					gl.uniformMatrix3fv(l, false, f);
					break;
				case 'mat4':
					gl.uniformMatrix4fv(l, false, f);
					break;
				case 'ivec2':
					gl.uniform2iv(l, i);
					break;
				case 'ivec3':
					gl.uniform3iv(l, i);
					break;
				case 'ivec4':
					gl.uniform4iv(l, i);
					break;
				default:
					gl.uniform1iv(l, i);
			}
		}
	}

	/** The pixels of a picture as RGBA8, rows from the top. */
	read(x: Tex, r = { x: 0, y: 0, w: x.w, h: x.h }): Uint8Array<ArrayBuffer> {
		const { gl } = this;
		const out = new Uint8Array(r.w * r.h * 4);
		gl.bindFramebuffer(gl.FRAMEBUFFER, this.scratch);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.t, 0);
		gl.readPixels(r.x, r.y, r.w, r.h, gl.RGBA, gl.UNSIGNED_BYTE, out);
		return out;
	}
}
