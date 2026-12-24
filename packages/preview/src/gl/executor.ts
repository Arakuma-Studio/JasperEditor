// Draws frame programs with WebGL2: the rules of packages/frame-program/src/contract.ts. A pass whose key was drawn for
// the frame before is not drawn again; targets are reused; a pass draws straight onto its base when nothing needs the
// base any more.
import {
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
export type Pictures = { get(def: SourceDef, use: SourceUse): Tex | null };

type Shape = {
	def: PassShape;
	program: Program;
	samplers: { unit: number; sampler: WebGLSampler; first: number; count: number }[];
	format: number;
};

/** Pictures the range itself carries: colours, tables, LUTs. */
const inTables = (d: SourceDef) => d.kind === 'solid' || d.kind === 'texels' || d.kind === 'lut3d';

/** What belongs to one prepared range: its tables may only be used with its own records. */
export class RangeState {
	readonly shapes: (Shape | undefined)[] = [];
	readonly own = new Map<number, Tex>();
	/** Results by pass key. */
	kept = new Map<number, Tex>();
	last = new Set<number>();
	constructor(readonly tables: RangeTables) {}
}

export class Executor {
	readonly textures: Textures;
	readonly programs: Programs;
	private readonly samplers = new Map<string, WebGLSampler>();
	private readonly empty: Tex;
	private readonly empty3d: WebGLTexture;
	private readonly scratch: WebGLFramebuffer;
	private readonly luts = new Map<string, WebGLTexture>();
	private readonly arrays = new Map<string, WebGLTexture>();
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
		gl.bindVertexArray(gl.createVertexArray());
		for (const f of ['linear', 'nearest'] as const)
			for (const mips of [false, true]) {
				const s = gl.createSampler()!;
				const base = f === 'linear' ? gl.LINEAR : gl.NEAREST;
				gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, base);
				gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, mips ? gl.LINEAR_MIPMAP_LINEAR : base);
				for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R])
					gl.samplerParameteri(s, w, gl.CLAMP_TO_EDGE);
				this.samplers.set(`${f}${mips}`, s);
			}
		this.scratch = gl.createFramebuffer()!;
		this.empty = this.textures.take(1, 1, gl.RGBA8);
		gl.bindTexture(gl.TEXTURE_2D, this.empty.t);
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
		this.empty3d = gl.createTexture()!;
		gl.bindTexture(gl.TEXTURE_3D, this.empty3d);
		gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 1, 1, 1);
	}

	sampler(filter: 'linear' | 'nearest', mips = false): WebGLSampler {
		return this.samplers.get(`${filter}${mips}`)!;
	}

	/** Starts compiling what a record will need. */
	warm(r: RangeState, rec: FrameRecord): void {
		for (const p of rec.passes) this.shape(r, p.shape);
	}

	/** Lets go of a range: a new one has its own keys and tables. */
	close(r: RangeState): void {
		for (const t of r.own.values()) this.textures.give(t);
		for (const t of r.kept.values()) this.textures.give(t);
		r.own.clear();
		r.kept.clear();
	}

	private shape(r: RangeState, i: number): Shape {
		let s = r.shapes[i];
		if (s) return s;
		const { gl } = this;
		const def = r.tables.shapes[i]!;
		const { fragment, vertex } = r.tables.programs[def.program]!;
		let first = 0;
		s = {
			def,
			program: this.programs.get(fragment, vertex),
			samplers: def.samplers.map((d, unit) => {
				const count = d.dim === 'array' ? (d.layers ?? 0) : 1;
				first += count;
				return { unit, sampler: this.sampler(d.filter, !!d.mips), first: first - count, count };
			}),
			format: def.format === 'rgba8' ? gl.RGBA8 : def.format === 'rgba16f' ? gl.RGBA16F : gl.RGBA32F,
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
			const { def, samplers } = this.shape(r, p.shape);
			for (const { unit, first, count } of samplers)
				for (let k = first; k < first + count; k++) {
					read(p.inputs[k]!, i);
					if (def.samplers[unit]!.mips && p.inputs[k]! >= 0) mips[p.inputs[k]!] = 1;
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
			const b = p.base;
			// A result that will be asked for again (it was in the frame before) is copied, not drawn over.
			const inPlace =
				b >= 0 &&
				until[b] === i &&
				!wasKept[b] &&
				!known(b) &&
				!p.inputs.includes(b) &&
				(!mips[i] || made[b]!.levels > 1);
			made[i] = this.pass(r, p, rec, get, inPlace ? made[b]! : null, !!mips[i]);
			if (inPlace) made[b] = null;
			for (const ref of [b, ...p.inputs])
				if (ref >= 0 && until[ref] === i && made[ref] && !wasKept[ref] && !known(ref)) {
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
		return rec.output === EMPTY ? null : get(rec.output);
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
		const { def, program } = s;
		const arrays = s.samplers.map((x) =>
			def.samplers[x.unit]!.dim === 'array'
				? this.array(
						x.unit,
						p.inputs.slice(x.first, x.first + x.count).map((ref) => (ref === EMPTY ? null : get(ref))),
					)
				: null,
		);
		const inputs = s.samplers.map((x) => {
			const { dim } = def.samplers[x.unit]!;
			return dim ? null : get(p.inputs[x.first]!);
		});
		const luts = s.samplers.map((x) => {
			if (def.samplers[x.unit]!.dim !== '3d') return null;
			const ref = p.inputs[x.first]!;
			return ref === EMPTY
				? this.empty3d
				: this.lut(r.tables, r.tables.sources[rec.sources[sourceUseOf(ref)]!.source]!);
		});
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
		for (const { unit, sampler } of s.samplers) {
			gl.activeTexture(gl.TEXTURE0 + unit);
			gl.bindSampler(unit, sampler);
			if (arrays[unit]) gl.bindTexture(gl.TEXTURE_2D_ARRAY, arrays[unit]!);
			else if (luts[unit]) gl.bindTexture(gl.TEXTURE_3D, luts[unit]!);
			else {
				gl.bindTexture(gl.TEXTURE_2D, inputs[unit]!.t);
				if (def.samplers[unit]!.mips) this.textures.mip(inputs[unit]!);
			}
			gl.uniform1i(program.location(def.samplers[unit]!.name), unit);
		}
		this.uniforms(program, def, p);
		if (!whole) {
			gl.enable(gl.SCISSOR_TEST);
			gl.scissor(x, y, w, h);
		}
		if (def.blend !== 'replace') {
			gl.enable(gl.BLEND);
			gl.blendEquation(def.blend === 'max' ? gl.MAX : def.blend === 'min' ? gl.MIN : gl.FUNC_ADD);
			gl.blendFunc(gl.ONE, def.blend === 'over' ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE);
		}
		gl.drawArraysInstanced(gl.TRIANGLES, 0, p.draw[0], p.draw[1]);
		gl.disable(gl.BLEND);
		gl.disable(gl.SCISSOR_TEST);
		this.drawn++;
		return to;
	}

	/** Pictures of one size as the layers of an array. */
	private array(unit: number, layers: (Tex | null)[]): WebGLTexture {
		const { gl } = this;
		const { w, h } = layers.find((x) => x) ?? { w: 1, h: 1 };
		const n = Math.max(1, layers.length);
		// By unit: two arrays of one pass must not share a texture.
		const key = `${unit}:${w}x${h}x${n}`;
		let a = this.arrays.get(key);
		gl.activeTexture(gl.TEXTURE0);
		if (!a) {
			a = gl.createTexture()!;
			gl.bindTexture(gl.TEXTURE_2D_ARRAY, a);
			gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, w, h, n);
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
				const clear = new Uint8Array(w * h * 4);
				gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, z, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, clear);
			}
		});
		return a;
	}

	private uniforms(program: Program, shape: PassShape, p: PassRecord): void {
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
	read(x: Tex): Uint8Array<ArrayBuffer> {
		const { gl } = this;
		const out = new Uint8Array(x.w * x.h * 4);
		gl.bindFramebuffer(gl.FRAMEBUFFER, this.scratch);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.t, 0);
		gl.readPixels(0, 0, x.w, x.h, gl.RGBA, gl.UNSIGNED_BYTE, out);
		return out;
	}
}
