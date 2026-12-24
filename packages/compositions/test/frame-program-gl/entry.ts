// A plain WebGL2 executor of the frame-program contract for tests: every rule of packages/frame-program/src/contract.ts,
// nothing kept between frames. `runFrames(range, pictures)` returns the finished pictures over black, rows from the
// top; with `alpha`, premultiplied by their own alpha.
import {
	type DrawRecord,
	decodeRange,
	EMPTY,
	type FrameRange,
	type FrameRecord,
	isSourceRef,
	type PassRecord,
	type PassShape,
	type ResourceRef,
	type SourceUse,
	sourceUseOf,
	UNIFORM_WORDS,
} from '@jasper/frame-program';
import { Executor as PreviewExecutor, RangeState } from '@jasper/preview/executor';

const QUAD = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;
type Tex = { t: WebGLTexture; fbo?: WebGLFramebuffer; w: number; h: number; fmt?: number };
/** Premultiplied RGBA8 pictures, base64, by `<source index>` or `<source index>:<index of the use>`. */
export type Pictures = Record<string, { width: number; height: number; rgba: string }>;

const bytesOf = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

class Executor {
	readonly gl: WebGL2RenderingContext;
	private readonly samplers = new Map<string, WebGLSampler>();
	private readonly programs = new Map<number, WebGLProgram>();
	private readonly still = new Map<string, Tex>();
	private readonly luts = new Map<number, WebGLTexture>();
	private readonly empty: Tex;
	private readonly empty3d: WebGLTexture;
	private made: (Tex & { fmt: number })[] = [];
	private readonly vaos = new Map<number, WebGLVertexArrayObject>();
	private readonly vao: WebGLVertexArrayObject;

	constructor(
		private readonly range: FrameRange,
		private readonly pictures: Pictures,
	) {
		const gl = document.createElement('canvas').getContext('webgl2', { antialias: false })!;
		this.gl = gl;
		for (const e of ['EXT_color_buffer_float', 'EXT_float_blend', 'OES_texture_float_linear'])
			if (!gl.getExtension(e)) throw new Error(`no ${e}`);
		gl.disable(gl.DITHER);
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
		this.empty = this.texture(1, 1, new Uint8Array(4));
		this.empty3d = gl.createTexture()!;
		gl.bindTexture(gl.TEXTURE_3D, this.empty3d);
		gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 1, 1, 1);
	}

	private texture(w: number, h: number, px: Uint8Array | Float32Array): Tex {
		const { gl } = this;
		const t = gl.createTexture()!;
		gl.bindTexture(gl.TEXTURE_2D, t);
		if (px instanceof Float32Array)
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, px);
		else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
		return { t, w, h };
	}

	private source(u: SourceUse): Tex {
		const s = this.range.tables.sources[u.source]!;
		const id = s.kind === 'baked' || s.kind === 'video' ? `${u.source}:${u.index}` : `${u.source}`;
		let t = this.still.get(id);
		if (t) return t;
		if (s.kind === 'solid')
			t = this.texture(
				1,
				1,
				Uint8Array.from(s.color.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255))),
			);
		else if (s.kind === 'texels') {
			const { bytes } = this.range.tables.data[s.data]!;
			t = this.texture(
				s.width,
				s.height,
				s.format === 'rgba8' ? bytes : new Float32Array(bytes.slice().buffer),
			);
		} else {
			const p = this.pictures[id] ?? this.pictures[u.source];
			if (!p) throw new Error(`no picture for source ${id} (${s.kind})`);
			t = this.texture(p.width, p.height, bytesOf(p.rgba));
		}
		this.still.set(id, t);
		return t;
	}

	private lut(u: SourceUse): WebGLTexture {
		const s = this.range.tables.sources[u.source]!;
		if (s.kind !== 'lut3d') throw new Error('a 3D sampler reads a table');
		let t = this.luts.get(u.source);
		if (!t) {
			const { gl } = this;
			t = gl.createTexture()!;
			gl.bindTexture(gl.TEXTURE_3D, t);
			const rgb = new Float32Array(this.range.tables.data[s.data]!.bytes.slice().buffer);
			gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, s.size, s.size, s.size, 0, gl.RGB, gl.FLOAT, rgb);
			this.luts.set(u.source, t);
		}
		return t;
	}

	private program(shape: PassShape): WebGLProgram {
		const { gl } = this;
		let id = this.programs.get(shape.program);
		if (id) return id;
		const def = this.range.tables.programs[shape.program]!;
		id = gl.createProgram()!;
		for (const [kind, text] of [
			[gl.VERTEX_SHADER, def.vertex ?? QUAD],
			[gl.FRAGMENT_SHADER, def.fragment],
		] as const) {
			const s = gl.createShader(kind)!;
			gl.shaderSource(s, text);
			gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
				throw new Error(`${shape.label}: ${gl.getShaderInfoLog(s)}`);
			gl.attachShader(id, s);
		}
		gl.linkProgram(id);
		if (!gl.getProgramParameter(id, gl.LINK_STATUS))
			throw new Error(`${shape.label}: ${gl.getProgramInfoLog(id)}`);
		this.programs.set(shape.program, id);
		return id;
	}

	private target(w: number, h: number, fmt: number): Tex & { fmt: number } {
		const { gl } = this;
		const t = gl.createTexture()!;
		gl.bindTexture(gl.TEXTURE_2D, t);
		const depth = fmt === gl.DEPTH_COMPONENT24;
		gl.texStorage2D(gl.TEXTURE_2D, depth ? 1 : 1 + Math.floor(Math.log2(Math.max(w, h))), fmt, w, h);
		const fbo = gl.createFramebuffer()!;
		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
		const at = depth ? gl.DEPTH_ATTACHMENT : gl.COLOR_ATTACHMENT0;
		gl.framebufferTexture2D(gl.FRAMEBUFFER, at, gl.TEXTURE_2D, t, 0);
		if (depth) return { t, fbo, w, h, fmt };
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		return { t, fbo, w, h, fmt };
	}

	private uniforms(id: WebGLProgram, shape: PassShape, p: PassRecord | DrawRecord) {
		const { gl } = this;
		const ints = new Int32Array(p.values.buffer, p.values.byteOffset, p.values.length);
		let at = 0;
		for (const u of shape.uniforms) {
			const n = UNIFORM_WORDS[u.type] * u.count;
			const l = gl.getUniformLocation(id, u.name);
			const f = p.values.subarray(at, at + n);
			const i = ints.subarray(at, at + n);
			at += n;
			if (!l) continue;
			if (u.type === 'float') gl.uniform1fv(l, f);
			else if (u.type === 'vec2') gl.uniform2fv(l, f);
			else if (u.type === 'vec3') gl.uniform3fv(l, f);
			else if (u.type === 'vec4') gl.uniform4fv(l, f);
			else if (u.type === 'mat3') gl.uniformMatrix3fv(l, false, f);
			else if (u.type === 'mat4') gl.uniformMatrix4fv(l, false, f);
			else if (u.type === 'ivec2') gl.uniform2iv(l, i);
			else if (u.type === 'ivec3') gl.uniform3iv(l, i);
			else if (u.type === 'ivec4') gl.uniform4iv(l, i);
			else gl.uniform1iv(l, i);
		}
	}

	private get(r: ResourceRef, f: FrameRecord): Tex {
		return r === EMPTY
			? this.empty
			: isSourceRef(r)
				? this.source(f.sources[sourceUseOf(r)]!)
				: this.made[r]!;
	}

	/** Binds the inputs of a pass or a draw: before the target, because arrays are copied by framebuffer. */
	private inputs(id: WebGLProgram, shape: PassShape, refs: readonly ResourceRef[], f: FrameRecord): void {
		const { gl } = this;
		let first = 0;
		shape.samplers.forEach((s, unit) => {
			const own = refs.slice(first, first + (s.dim === 'array' ? (s.layers ?? 0) : 1));
			first += s.dim === 'array' ? (s.layers ?? 0) : 1;
			gl.activeTexture(gl.TEXTURE0 + unit);
			const r = own[0]!;
			if (s.dim === 'array') {
				const layers = own.map((x) => (x === EMPTY ? null : this.get(x, f)));
				const { w, h, fmt } = layers.find((x) => x) ?? { w: 1, h: 1, fmt: undefined };
				const a = gl.createTexture()!;
				gl.bindTexture(gl.TEXTURE_2D_ARRAY, a);
				gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, fmt ?? gl.RGBA8, w, h, Math.max(1, layers.length));
				gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
				layers.forEach((x, z) => {
					if (!x) return;
					gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, x.t, 0);
					gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, z, 0, 0, w, h);
				});
			} else if (s.dim === '3d')
				gl.bindTexture(gl.TEXTURE_3D, r === EMPTY ? this.empty3d : this.lut(f.sources[sourceUseOf(r)]!));
			else {
				gl.bindTexture(gl.TEXTURE_2D, this.get(r, f).t);
				if (s.mips) gl.generateMipmap(gl.TEXTURE_2D);
			}
			gl.bindSampler(unit, this.samplers.get(`${s.filter}${!!s.mips}${s.wrap ?? ''}`)!);
			gl.uniform1i(gl.getUniformLocation(id, s.name), unit);
		});
	}

	private blend(shape: PassShape): void {
		const { gl } = this;
		if (shape.blend === 'replace') gl.disable(gl.BLEND);
		else {
			gl.enable(gl.BLEND);
			gl.blendEquation(shape.blend === 'max' ? gl.MAX : shape.blend === 'min' ? gl.MIN : gl.FUNC_ADD);
			gl.blendFunc(gl.ONE, shape.blend === 'over' ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE);
		}
	}

	private format(shape: PassShape): number {
		const { gl } = this;
		return { rgba8: gl.RGBA8, rgba16f: gl.RGBA16F, rgba32f: gl.RGBA32F, depth24: gl.DEPTH_COMPONENT24 }[
			shape.format
		];
	}

	/** A draw list, resolved into its target. */
	private list(p: PassRecord, shape: PassShape, f: FrameRecord): void {
		const { gl } = this;
		const fmt = this.format(shape);
		const { samples, depth } = shape.list!;
		const shadow = shape.format === 'depth24';
		const to = this.target(p.width, p.height, fmt);
		const fbo = shadow ? to.fbo! : gl.createFramebuffer()!;
		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
		const buffer = (attachment: number, format: number) => {
			const b = gl.createRenderbuffer()!;
			gl.bindRenderbuffer(gl.RENDERBUFFER, b);
			gl.renderbufferStorageMultisample(
				gl.RENDERBUFFER,
				samples === 1 ? 0 : samples,
				format,
				p.width,
				p.height,
			);
			gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, b);
			return b;
		};
		const buffers = shadow ? [] : [buffer(gl.COLOR_ATTACHMENT0, fmt)];
		if (depth && !shadow) buffers.push(buffer(gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT24));
		gl.depthMask(true);
		gl.clearDepth(1);
		gl.clear(gl.DEPTH_BUFFER_BIT | (shadow ? 0 : gl.COLOR_BUFFER_BIT));
		gl.depthFunc(gl.LEQUAL);
		for (const d of p.draws!) {
			const own = this.range.tables.shapes[d.shape]!;
			const id = this.program(own);
			// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
			gl.useProgram(id);
			this.inputs(id, own, d.inputs, f);
			this.uniforms(id, own, d);
			this.blend(own);
			gl.viewport(...d.viewport);
			const { depth: test, offset } = own.draw!;
			if (test === 'none') gl.disable(gl.DEPTH_TEST);
			else gl.enable(gl.DEPTH_TEST);
			gl.depthMask(test === 'write');
			if (offset) {
				gl.enable(gl.POLYGON_OFFSET_FILL);
				gl.polygonOffset(...offset);
			}
			if (d.mesh < 0) gl.drawArrays(gl.TRIANGLES, 0, 3);
			else {
				const m = this.range.tables.meshes[d.mesh]!;
				gl.bindVertexArray(this.mesh(d.mesh));
				gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0);
				gl.bindVertexArray(this.vao);
			}
			gl.disable(gl.POLYGON_OFFSET_FILL);
		}
		gl.disable(gl.DEPTH_TEST);
		gl.disable(gl.BLEND);
		gl.depthMask(true);
		if (!shadow) {
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
			gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to.fbo!);
			const all = [0, 0, p.width, p.height] as const;
			gl.blitFramebuffer(...all, ...all, gl.COLOR_BUFFER_BIT, gl.NEAREST);
			gl.deleteFramebuffer(fbo);
			for (const b of buffers) gl.deleteRenderbuffer(b);
		}
		this.made.push(to);
	}

	private mesh(index: number): WebGLVertexArrayObject {
		let vao = this.vaos.get(index);
		if (vao) return vao;
		const { gl } = this;
		const { data, meshes } = this.range.tables;
		const m = meshes[index]!;
		vao = gl.createVertexArray()!;
		gl.bindVertexArray(vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, data[m.vertices]!.bytes, gl.STATIC_DRAW);
		for (const a of m.attributes) {
			gl.enableVertexAttribArray(a.location);
			gl.vertexAttribPointer(a.location, a.size, gl.FLOAT, false, m.stride * 4, a.offset * 4);
		}
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data[m.indices]!.bytes, gl.STATIC_DRAW);
		this.vaos.set(index, vao);
		return vao;
	}

	private pass(p: PassRecord, f: FrameRecord): void {
		const { gl } = this;
		const shape = this.range.tables.shapes[p.shape]!;
		if (shape.list) {
			this.list(p, shape, f);
			return;
		}
		const id = this.program(shape);
		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
		gl.useProgram(id);
		this.inputs(id, shape, p.inputs, f);
		const fmt = this.format(shape);
		gl.activeTexture(gl.TEXTURE15);
		const to = this.target(p.width, p.height, fmt);
		if (p.base !== EMPTY) {
			const b = this.made[p.base]!;
			if (b.w !== to.w || b.h !== to.h || b.fmt !== fmt)
				throw new Error(`${shape.label}: base of another kind`);
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, b.fbo!);
			gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to.fbo!);
			gl.blitFramebuffer(0, 0, b.w, b.h, 0, 0, b.w, b.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
		}
		const [x, y, w, h] = p.region;
		if (
			x < 0 ||
			y < 0 ||
			w <= 0 ||
			h <= 0 ||
			x + w > p.width ||
			y + h > p.height ||
			p.region.some((v) => v % 1)
		)
			throw new Error(`${shape.label}: region ${p.region} of ${p.width} × ${p.height}`);
		gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo!);
		gl.viewport(0, 0, p.width, p.height);
		gl.enable(gl.SCISSOR_TEST);
		gl.scissor(x, y, w, h);
		this.uniforms(id, shape, p);
		this.blend(shape);
		gl.drawArraysInstanced(gl.TRIANGLES, 0, p.draw[0], p.draw[1]);
		gl.disable(gl.BLEND);
		gl.disable(gl.SCISSOR_TEST);
		this.made.push(to);
	}

	frame(f: FrameRecord, alpha: boolean): Uint8Array {
		const { gl } = this;
		const { width, height } = this.range.header;
		const out = new Uint8Array(width * height * 4);
		for (const p of f.passes) this.pass(p, f);
		if (f.output !== EMPTY) {
			const o = this.get(f.output, f);
			if (o.w !== width || o.h !== height) {
				if (o.w !== 1) throw new Error(`output of ${o.w} × ${o.h}`);
			}
			const fbo = gl.createFramebuffer();
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, o.t, 0);
			if (o.fmt === gl.RGBA16F) {
				const px = new Float32Array(o.w * o.h * 4);
				gl.readPixels(0, 0, o.w, o.h, gl.RGBA, gl.FLOAT, px);
				for (let i = 0; i < px.length; i++) out[i] = Math.round(px[i]! * 255);
			} else gl.readPixels(0, 0, o.w, o.h, gl.RGBA, gl.UNSIGNED_BYTE, out);
			if (o.w === 1) for (let i = 4; i < out.length; i++) out[i] = out[i % 4]!;
			gl.deleteFramebuffer(fbo);
		}
		if (!alpha) for (let i = 3; i < out.length; i += 4) out[i] = 255;
		for (const t of this.made) {
			gl.deleteTexture(t.t);
			gl.deleteFramebuffer(t.fbo!);
		}
		this.made = [];
		const e = gl.getError();
		if (e) throw new Error(`frame ${f.frame}: GL error ${e}`);
		return out;
	}
}

const base64 = (px: Uint8Array) => {
	let s = '';
	for (let i = 0; i < px.length; i += 32768) s += String.fromCharCode(...px.subarray(i, i + 32768));
	return btoa(s);
};

declare global {
	var runFrames: (range: string, pictures: Pictures, alpha?: boolean) => string[];
	var runPreview: typeof runFrames;
}
globalThis.runFrames = (bytes, pictures, alpha = false) => {
	const range = decodeRange(bytesOf(bytes));
	const x = new Executor(range, pictures);
	let last = '';
	const out = range.frames.map((f) => {
		if (!f.same) last = base64(x.frame(f, alpha));
		return last;
	});
	x.gl.getExtension('WEBGL_lose_context')?.loseContext();
	return out;
};

/** The same with the executor of the Program monitor. */
globalThis.runPreview = (bytes, pictures) => {
	const range = decodeRange(bytesOf(bytes));
	const gl = document.createElement('canvas').getContext('webgl2', { antialias: false })!;
	const x = new PreviewExecutor(gl);
	const state = new RangeState(range.tables);
	const uploaded = new Map<string, ReturnType<typeof x.textures.take>>();
	const { width, height } = range.header;
	const get = (id: string) => {
		const p = pictures[id];
		if (!p) return null;
		const had = uploaded.get(id);
		if (had) return had;
		const t = x.textures.take(p.width, p.height, gl.RGBA8, { mips: true });
		gl.bindTexture(gl.TEXTURE_2D, t.t);
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, p.width, p.height, gl.RGBA, gl.UNSIGNED_BYTE, bytesOf(p.rgba));
		uploaded.set(id, t);
		return t;
	};
	let last = '';
	const out = range.frames.map((f) => {
		if (f.same) return last;
		const t = x.draw(state, f, { get: (_, u) => get(`${u.source}:${u.index}`) ?? get(`${u.source}`) });
		const px = new Uint8Array(width * height * 4);
		if (t) {
			const read = x.read(t);
			for (let i = 0; i < px.length; i++) px[i] = read[i % read.length]!;
		}
		for (let i = 3; i < px.length; i += 4) px[i] = 255;
		const e = gl.getError();
		if (e) throw new Error(`frame ${f.frame}: GL error ${e}`);
		last = base64(px);
		return last;
	});
	gl.getExtension('WEBGL_lose_context')?.loseContext();
	return out;
};
