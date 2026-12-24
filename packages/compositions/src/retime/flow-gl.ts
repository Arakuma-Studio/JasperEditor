// Time Interpolation on the GPU: Frame Blending and Optical Flow between two decoded frames in
// WebGL2, the same algorithm as the CPU reference `@jasper/project` time-remap/flow.ts (used by the native export):
// analysis luma (k×k box), 2×2 pyramids, hierarchical block matching (SAD ±4 at the coarsest level, ±1 around the
// sorted, de-duplicated seeds of the tile and its 4 neighbours below), sub-pixel parabola, 3×3 component-wise
// median, both directions, then the per-pixel multi-hypothesis interpolation with forward/backward agreement and
// occlusion-aware weights. Loops, seed order, comparisons and clamping follow the CPU code statement by statement so
// both produce the same vectors (float32 vs float64 sums can only break exact ties differently).
//
// Pictures are straight RGBA 0…1 (canvases uploaded without premultiplication); the output canvas holds straight RGBA.
import {
	FLOW_FINE_FS,
	FLOW_HALF_FS,
	FLOW_LUMA_FS,
	FLOW_MATCH_FS,
	FLOW_MEDIAN_FS,
	flowInterpFs,
	frameBlendFs,
} from '@jasper/frame-program';
import { FLOW_BLOCK, FLOW_RADIUS, pyramidLevels } from '@jasper/project';

type Src = TexImageSource;

const VERT = /* glsl */ `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

type Target = { tex: WebGLTexture; fb: WebGLFramebuffer; w: number; h: number };

export class RetimeGLError extends Error {}

/**
 * GPU compositor of retimed frames. One per output canvas; keeps the last pair's flow so the in-between frames of a
 * slow motion (same two source frames, other fractions) only run the final pass.
 */
export class RetimeCompositor {
	readonly canvas: HTMLCanvasElement | OffscreenCanvas;
	private readonly gl: WebGL2RenderingContext;
	private readonly progs = new Map<string, WebGLProgram>();
	private readonly texA: WebGLTexture;
	private readonly texB: WebGLTexture;
	private targets = new Map<string, Target>();
	private flowKey: string | null = null;
	private flowTex: Target | null = null;
	readonly floatTargets: boolean;

	constructor(canvas?: HTMLCanvasElement | OffscreenCanvas) {
		this.canvas = canvas ?? document.createElement('canvas');
		const gl = this.canvas.getContext('webgl2', {
			premultipliedAlpha: false,
			preserveDrawingBuffer: true,
			antialias: false,
			alpha: true,
		}) as WebGL2RenderingContext | null;
		if (!gl) throw new RetimeGLError('WebGL2 is not available');
		this.gl = gl;
		this.floatTargets = !!gl.getExtension('EXT_color_buffer_float');
		this.texA = this.newTex();
		this.texB = this.newTex();
	}

	private newTex(): WebGLTexture {
		const gl = this.gl;
		const t = gl.createTexture()!;
		gl.bindTexture(gl.TEXTURE_2D, t);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		return t;
	}

	private prog(name: string, frag: string): WebGLProgram {
		const hit = this.progs.get(name);
		if (hit) return hit;
		const gl = this.gl;
		const sh = (type: number, src: string) => {
			const s = gl.createShader(type)!;
			gl.shaderSource(s, src);
			gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
				throw new RetimeGLError(`${name}: ${gl.getShaderInfoLog(s) ?? 'compile error'}`);
			return s;
		};
		const p = gl.createProgram()!;
		gl.attachShader(p, sh(gl.VERTEX_SHADER, VERT));
		gl.attachShader(p, sh(gl.FRAGMENT_SHADER, frag));
		gl.linkProgram(p);
		if (!gl.getProgramParameter(p, gl.LINK_STATUS))
			throw new RetimeGLError(`${name}: ${gl.getProgramInfoLog(p) ?? 'link error'}`);
		this.progs.set(name, p);
		return p;
	}

	private target(key: string, w: number, h: number, format: 'rg32f' | 'rgba32f'): Target {
		const hit = this.targets.get(key);
		if (hit && hit.w === w && hit.h === h) return hit;
		const gl = this.gl;
		if (hit) {
			gl.deleteTexture(hit.tex);
			gl.deleteFramebuffer(hit.fb);
		}
		const tex = this.newTex();
		if (format === 'rg32f') gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, w, h, 0, gl.RG, gl.FLOAT, null);
		else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
		const fb = gl.createFramebuffer()!;
		gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
		const t = { tex, fb, w, h };
		this.targets.set(key, t);
		return t;
	}

	private upload(tex: WebGLTexture, src: Src): void {
		const gl = this.gl;
		gl.bindTexture(gl.TEXTURE_2D, tex);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
	}

	private activate(p: WebGLProgram): void {
		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
		this.gl.useProgram(p);
	}

	private bindTex(p: WebGLProgram, name: string, unit: number, tex: WebGLTexture): void {
		const gl = this.gl;
		gl.activeTexture(gl.TEXTURE0 + unit);
		gl.bindTexture(gl.TEXTURE_2D, tex);
		gl.uniform1i(gl.getUniformLocation(p, name), unit);
	}

	private draw(fb: WebGLFramebuffer | null, w: number, h: number): void {
		const gl = this.gl;
		gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
		gl.viewport(0, 0, w, h);
		gl.disable(gl.BLEND);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}

	private sizeCanvas(w: number, h: number): void {
		if (this.canvas.width !== w) this.canvas.width = w;
		if (this.canvas.height !== h) this.canvas.height = h;
	}

	/** Frame Sampling (`b` null) or Frame Blending: a·(1 − w) + b·w. */
	blend(
		a: Src,
		b: Src | null,
		w: number,
		width: number,
		height: number,
	): HTMLCanvasElement | OffscreenCanvas {
		const gl = this.gl;
		this.sizeCanvas(width, height);
		this.upload(this.texA, a);
		if (b) this.upload(this.texB, b);
		const p = this.prog('blend', frameBlendFs(false));
		this.activate(p);
		this.bindTex(p, 'uA', 0, this.texA);
		this.bindTex(p, 'uB', 1, b ? this.texB : this.texA);
		gl.uniform2i(gl.getUniformLocation(p, 'uSize'), width, height);
		gl.uniform1f(gl.getUniformLocation(p, 'uW'), w);
		gl.uniform1i(gl.getUniformLocation(p, 'uOne'), b && w > 0 ? 0 : 1);
		this.draw(null, width, height);
		return this.canvas;
	}

	/**
	 * Optical Flow: the motion-compensated picture at `w` between `a` and `b` (`width`×`height`). `analysis` is the
	 * analysis size (`analysisSize(mediaW, mediaH, analysisFactor(...))`) — the decoded frames must be an integer
	 * multiple `kd` of it. `pairKey` identifies the two frames (their flow is reused while it stays the same).
	 */
	flow(
		a: Src,
		b: Src,
		w: number,
		width: number,
		height: number,
		analysis: { w: number; h: number },
		pairKey: string,
	): HTMLCanvasElement | OffscreenCanvas {
		if (!this.floatTargets) return this.blend(a, b, w, width, height);
		const gl = this.gl;
		this.sizeCanvas(width, height);
		const kd = Math.max(1, Math.round(width / analysis.w));
		const key = `${pairKey}|${width}x${height}|${analysis.w}x${analysis.h}`;
		this.upload(this.texA, a);
		this.upload(this.texB, b);
		if (this.flowKey !== key || !this.flowTex) {
			this.flowTex = this.computeFlow(width, height, analysis, kd);
			this.flowKey = key;
		}
		const grid = this.grid(analysis);
		const p = this.prog('interp', flowInterpFs(false));
		this.activate(p);
		this.bindTex(p, 'uA', 0, this.texA);
		this.bindTex(p, 'uB', 1, this.texB);
		this.bindTex(p, 'uFlow', 2, this.flowTex.tex);
		gl.uniform2i(gl.getUniformLocation(p, 'uSize'), width, height);
		gl.uniform2i(gl.getUniformLocation(p, 'uGrid'), grid.cols, grid.rows);
		gl.uniform1f(gl.getUniformLocation(p, 'uK'), kd);
		gl.uniform1f(gl.getUniformLocation(p, 'uBlock'), FLOW_BLOCK);
		gl.uniform1f(gl.getUniformLocation(p, 'uW'), w);
		this.draw(null, width, height);
		return this.canvas;
	}

	private grid(analysis: { w: number; h: number }): { cols: number; rows: number } {
		return {
			cols: Math.max(1, Math.ceil(analysis.w / FLOW_BLOCK)),
			rows: Math.max(1, Math.ceil(analysis.h / FLOW_BLOCK)),
		};
	}

	private computeFlow(width: number, height: number, analysis: { w: number; h: number }, kd: number): Target {
		const gl = this.gl;
		const { cols, rows } = this.grid(analysis);
		// Analysis luma (both frames).
		const l0 = this.target('lum0', analysis.w, analysis.h, 'rg32f');
		let p = this.prog('luma', FLOW_LUMA_FS);
		this.activate(p);
		this.bindTex(p, 'uA', 0, this.texA);
		this.bindTex(p, 'uB', 1, this.texB);
		gl.uniform2i(gl.getUniformLocation(p, 'uSrc'), width, height);
		gl.uniform1i(gl.getUniformLocation(p, 'uK'), kd);
		this.draw(l0.fb, l0.w, l0.h);
		const levels: Target[] = [l0];
		const nLevels = pyramidLevels(analysis.w, analysis.h);
		p = this.prog('half', FLOW_HALF_FS);
		for (let i = 1; i < nLevels; i++) {
			const prev = levels[i - 1]!;
			const t = this.target(
				`lum${i}`,
				Math.max(1, Math.floor(prev.w / 2)),
				Math.max(1, Math.floor(prev.h / 2)),
				'rg32f',
			);
			this.activate(p);
			this.bindTex(p, 'uP', 0, prev.tex);
			gl.uniform2i(gl.getUniformLocation(p, 'uSize'), prev.w, prev.h);
			this.draw(t.fb, t.w, t.h);
			levels.push(t);
		}
		// Block matching, coarsest level first.
		const vecA = this.target('vecA', cols, rows, 'rgba32f');
		const vecB = this.target('vecB', cols, rows, 'rgba32f');
		let cur = vecA;
		let prev = vecB;
		const pm = this.prog('match', FLOW_MATCH_FS);
		const top = nLevels - 1;
		const ok = analysis.w >= FLOW_BLOCK && analysis.h >= FLOW_BLOCK;
		for (let level = top; level >= 0; level--) {
			const lv = levels[level]!;
			const k = 2 ** level;
			this.activate(pm);
			this.bindTex(pm, 'uLevel', 0, lv.tex);
			this.bindTex(pm, 'uPrev', 1, prev.tex);
			gl.uniform2i(gl.getUniformLocation(pm, 'uLevelSize'), lv.w, lv.h);
			gl.uniform2i(gl.getUniformLocation(pm, 'uGrid'), cols, rows);
			gl.uniform1i(gl.getUniformLocation(pm, 'uK'), k);
			gl.uniform1i(gl.getUniformLocation(pm, 'uLbs'), Math.max(Math.floor(FLOW_BLOCK / k), 4));
			gl.uniform1i(gl.getUniformLocation(pm, 'uR'), level === top ? FLOW_RADIUS : 1);
			gl.uniform1i(gl.getUniformLocation(pm, 'uTop'), level === top ? 1 : 0);
			gl.uniform1i(gl.getUniformLocation(pm, 'uBs'), FLOW_BLOCK);
			this.draw(cur.fb, cols, rows);
			[cur, prev] = [prev, cur];
		}
		const ints = prev;
		// Sub-pixel parabola at level 0, then the 3×3 median.
		const fine = this.target('fine', cols, rows, 'rgba32f');
		const pf = this.prog('fine', FLOW_FINE_FS);
		this.activate(pf);
		this.bindTex(pf, 'uLevel', 0, l0.tex);
		this.bindTex(pf, 'uVec', 1, ints.tex);
		gl.uniform2i(gl.getUniformLocation(pf, 'uLevelSize'), l0.w, l0.h);
		gl.uniform1i(gl.getUniformLocation(pf, 'uBs'), FLOW_BLOCK);
		this.draw(fine.fb, cols, rows);
		const flow = this.target('flow', cols, rows, 'rgba32f');
		const pmed = this.prog('median', FLOW_MEDIAN_FS);
		this.activate(pmed);
		this.bindTex(pmed, 'uFine', 0, fine.tex);
		gl.uniform2i(gl.getUniformLocation(pmed, 'uGrid'), cols, rows);
		this.draw(flow.fb, cols, rows);
		if (!ok) {
			// Too small to match (the CPU returns a zero field): clear.
			gl.bindFramebuffer(gl.FRAMEBUFFER, flow.fb);
			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT);
		}
		return flow;
	}

	dispose(): void {
		const gl = this.gl;
		for (const t of this.targets.values()) {
			gl.deleteTexture(t.tex);
			gl.deleteFramebuffer(t.fb);
		}
		this.targets.clear();
		gl.deleteTexture(this.texA);
		gl.deleteTexture(this.texB);
		for (const p of this.progs.values()) gl.deleteProgram(p);
		this.progs.clear();
		this.flowTex = null;
		this.flowKey = null;
	}
}
