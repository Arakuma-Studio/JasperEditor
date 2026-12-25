// The last step: the finished frame on the canvas, through the monitor's colour transform when the working space needs one.
import { PREMULTIPLIED_LUT_FS } from '@jasper/frame-program';
import type { ReadReply, ViewOptions } from '../protocol.ts';
import { type Executor, straight } from './executor.ts';
import type { Tex } from './textures.ts';

/** Row 0 of a picture is its top; the canvas has its origin at the bottom. */
const FLIPPED_VS = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;
const COPY_FS = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_src;
in vec2 v_uv;
out vec4 o_color;
void main() { o_color = vec4(texture(u_src, v_uv).rgb, 1.0); }
`;
/** The same for a sequence without a background: what it leaves open stays open. */
const COPY_OPEN_FS = COPY_FS.replace('vec4(texture(u_src, v_uv).rgb, 1.0)', 'texture(u_src, v_uv)');

export class Display {
	constructor(private readonly x: Executor) {}

	private target(canvas: OffscreenCanvas, width: number, height: number): void {
		const { gl } = this.x;
		if (canvas.width !== width) canvas.width = width;
		if (canvas.height !== height) canvas.height = height;
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.viewport(0, 0, width, height);
	}

	clear(canvas: OffscreenCanvas): void {
		const { gl } = this.x;
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		void canvas;
	}

	/** `tex` null = nothing drawn: black, or empty where the sequence is `open`. */
	show(
		canvas: OffscreenCanvas,
		tex: Tex | null,
		o: { width: number; height: number; lut: ViewOptions['display']; open: boolean },
	): void {
		const { gl } = this.x;
		this.target(canvas, o.width, o.height);
		if (!tex) {
			gl.clearColor(0, 0, 0, o.open ? 0 : 1);
			gl.clear(gl.COLOR_BUFFER_BIT);
			return;
		}
		this.pass(tex, o.lut, o.open, FLIPPED_VS);
	}

	private pass(tex: Tex, lut: ViewOptions['display'], open: boolean, vertex?: string): void {
		const { gl, programs } = this.x;
		const p = programs.get(lut ? PREMULTIPLIED_LUT_FS : open ? COPY_OPEN_FS : COPY_FS, vertex);
		p.use('display');
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, tex.t);
		gl.bindSampler(0, this.x.sampler('linear', tex.levels > 1));
		this.x.textures.mip(tex);
		gl.uniform1i(p.location('u_src'), 0);
		if (lut) {
			const { size, data, domainMin, domainMax } = lut.lut;
			const t = this.x.lutTexture(lut.key, size, () => Float32Array.from(data.subarray(0, size ** 3 * 3)));
			gl.activeTexture(gl.TEXTURE1);
			gl.bindTexture(gl.TEXTURE_3D, t);
			gl.bindSampler(1, this.x.sampler('nearest'));
			gl.uniform1i(p.location('u_lut'), 1);
			gl.uniform1i(p.location('u_size'), size);
			gl.uniform3fv(p.location('u_dmin'), domainMin);
			gl.uniform3fv(p.location('u_dmax'), domainMax);
		}
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}

	/** A picture's pixels, reduced to at most `max` wide. */
	read(tex: Tex, max: number, lut: ViewOptions['display'] = null, open = false): NonNullable<ReadReply> {
		const { gl, textures } = this.x;
		const k = Math.min(1, max / tex.w);
		const width = Math.max(1, Math.round(tex.w * k));
		const height = Math.max(1, Math.round(tex.h * k));
		let from = tex;
		if (k < 1 || lut) {
			from = textures.take(width, height, gl.RGBA8, { target: true });
			gl.bindFramebuffer(gl.FRAMEBUFFER, from.fbo);
			gl.viewport(0, 0, width, height);
			this.pass(tex, lut, open);
		}
		const px = this.x.read(from);
		if (from !== tex) textures.give(from);
		return { width, height, data: straight(px) };
	}

	/** `size` × `size` pixels around a point given in the units of `frame`; null = outside. */
	block(
		tex: Tex,
		{ x, y, size }: { x: number; y: number; size: number },
		frame: { width: number; height: number },
	): ReadReply {
		const px = Math.floor((x / frame.width) * tex.w);
		const py = Math.floor((y / frame.height) * tex.h);
		if (px < 0 || py < 0 || px >= tex.w || py >= tex.h) return null;
		const n = Math.min(size, tex.w, tex.h);
		const x0 = Math.min(Math.max(0, px - (n >> 1)), tex.w - n);
		const y0 = Math.min(Math.max(0, py - (n >> 1)), tex.h - n);
		return { width: n, height: n, data: straight(this.x.read(tex, { x: x0, y: y0, w: n, h: n })) };
	}
}
