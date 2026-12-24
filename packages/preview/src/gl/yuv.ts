// Decoded frames as RGB pictures: the matrix equation of `VideoColor` on the exact code values the decoder gave, so that a
// paused frame has the pixels of the export.
import type { VideoColor } from '@jasper/frame-program';
import type { Executor } from './executor.ts';
import type { Tex } from './textures.ts';

/** Planes of a decoded frame on the GPU. */
export type Planes = {
	/** Visible picture, luma pixels. */
	w: number;
	h: number;
	/** Bits per sample; more than 8 lie in 16-bit textures. */
	depth: number;
	/** `planar`: U above V in one texture; `semi`: UV pairs; `rgba`: one picture, no chroma. */
	layout: 'planar' | 'semi' | 'rgba';
	/** Luma pixels per chroma pixel. */
	sub: [number, number];
	luma: Tex;
	chroma: Tex | null;
	/** Opacity, as large as luma: its samples from 0 to the most the depth holds, whatever the range of the colours. */
	alpha: Tex | null;
	bytes: number;
};

const MATRIX = { bt601: [0.299, 0.114], bt709: [0.2126, 0.0722], bt2020: [0.2627, 0.0593] } as const;

/** What a use makes of the opacity of its file: `none` = opaque. */
export type Opacity = { alpha: 'none' | 'straight' | 'premultiplied'; invert: boolean };

const fragment = (layout: 'planar' | 'semi', wide: boolean, clear: boolean) => `#version 300 es
precision highp float;
precision highp int;
precision highp ${wide ? 'usampler2D' : 'sampler2D'};
uniform ${wide ? 'usampler2D' : 'sampler2D'} u_y;
uniform ${wide ? 'usampler2D' : 'sampler2D'} u_c;
uniform ivec2 u_size;
uniform ivec2 u_sub;
uniform vec2 u_site;
uniform int u_turn;
uniform vec3 u_low;
uniform vec3 u_gain;
uniform vec2 u_k;
${
	clear
		? `uniform ${wide ? 'usampler2D' : 'sampler2D'} u_a;
uniform float u_a_top;
uniform bvec2 u_a_mode;`
		: ''
}
in vec2 v_uv;
out vec4 fragColor;
${
	wide
		? 'float y(ivec2 p) { return float(texelFetch(u_y, p, 0).r); }'
		: 'float y(ivec2 p) { return floor(texelFetch(u_y, p, 0).r * 255.0 + 0.5); }'
}
vec2 c(ivec2 p, ivec2 n) {
  p = clamp(p, ivec2(0), n - 1);
${
	layout === 'planar'
		? `  vec2 s = vec2(texelFetch(u_c, p, 0).r, texelFetch(u_c, p + ivec2(0, n.y), 0).r);`
		: `  vec2 s = vec2(texelFetch(u_c, p, 0).rg);`
}
  return ${wide ? 's' : 'floor(s * 255.0 + 0.5)'};
}
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  ivec2 p = u_turn == 0 ? t
    : u_turn == 1 ? ivec2(t.y, u_size.y - 1 - t.x)
    : u_turn == 2 ? u_size - 1 - t
    : ivec2(u_size.x - 1 - t.y, t.x);
  ivec2 n = (u_size + u_sub - 1) / u_sub;
  vec2 q = (vec2(p) + 0.5 - u_site) / vec2(u_sub) - (vec2(0.5) - u_site);
  ivec2 i = ivec2(floor(q));
  vec2 f = q - vec2(i);
  vec2 uv = mix(mix(c(i, n), c(i + ivec2(1, 0), n), f.x), mix(c(i + ivec2(0, 1), n), c(i + ivec2(1, 1), n), f.x), f.y);
  vec3 s = (vec3(y(p), uv) - u_low) * u_gain;
  float r = s.x + 2.0 * (1.0 - u_k.x) * s.z;
  float b = s.x + 2.0 * (1.0 - u_k.y) * s.y;
  float g = (s.x - u_k.x * r - u_k.y * b) / (1.0 - u_k.x - u_k.y);
  vec3 rgb = clamp(vec3(r, g, b), 0.0, 1.0);
${
	clear
		? `  float a = float(texelFetch(u_a, p, 0).r) / u_a_top;
  if (u_a_mode.y) a = 1.0 - a;
  fragColor = vec4(u_a_mode.x ? rgb * a : min(rgb, a), a);`
		: '  fragColor = vec4(rgb, 1.0);'
}
}
`;

/** An upright RGB copy of a decoded frame. `rotation`: clockwise turn that makes it upright. */
export function toRgb(
	x: Executor,
	f: Planes,
	color: VideoColor,
	rotation: 0 | 90 | 180 | 270,
	opacity: Opacity = { alpha: 'none', invert: false },
): Tex {
	const { gl } = x;
	const clear = !!f.alpha && opacity.alpha !== 'none';
	const swap = rotation === 90 || rotation === 270;
	const to = x.textures.take(swap ? f.h : f.w, swap ? f.w : f.h, gl.RGBA8, { target: true, mips: true });
	gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
	gl.viewport(0, 0, to.w, to.h);
	const wide = f.depth > 8;
	const p = x.programs.get(f.layout === 'rgba' ? RGBA_FS : fragment(f.layout, wide, clear));
	p.use('video');
	const sampler = x.sampler('nearest');
	[f.luma, f.chroma ?? f.luma, ...(clear ? [f.alpha!] : [])].forEach((t, unit) => {
		gl.activeTexture(gl.TEXTURE0 + unit);
		gl.bindTexture(gl.TEXTURE_2D, t.t);
		gl.bindSampler(unit, sampler);
	});
	gl.uniform1i(p.location('u_y'), 0);
	gl.uniform2i(p.location('u_size'), f.w, f.h);
	gl.uniform1i(p.location('u_turn'), rotation / 90);
	if (f.layout !== 'rgba') {
		const one = 2 ** (f.depth - 8);
		const top = 2 ** f.depth - 1;
		if (clear) {
			gl.uniform1i(p.location('u_a'), 2);
			// 8-bit textures read as 0…1 already.
			gl.uniform1f(p.location('u_a_top'), wide ? top : 1);
			gl.uniform2i(p.location('u_a_mode'), opacity.alpha === 'straight' ? 1 : 0, opacity.invert ? 1 : 0);
		}
		const tv = color.range === 'tv';
		const [kr, kb] = MATRIX[color.matrix === 'rgb' ? 'bt709' : color.matrix];
		gl.uniform1i(p.location('u_c'), 1);
		gl.uniform2i(p.location('u_sub'), f.sub[0], f.sub[1]);
		// Where a chroma sample lies in its group of luma pixels: the middle, or on the first of them.
		gl.uniform2f(
			p.location('u_site'),
			color.siting === 'center' || f.sub[0] === 1 ? 0 : 0.5,
			color.siting !== 'topleft' || f.sub[1] === 1 ? 0 : 0.5,
		);
		gl.uniform3f(p.location('u_low'), tv ? 16 * one : 0, 128 * one, 128 * one);
		gl.uniform3f(
			p.location('u_gain'),
			1 / (tv ? 219 * one : top),
			1 / (tv ? 224 * one : top),
			1 / (tv ? 224 * one : top),
		);
		gl.uniform2f(p.location('u_k'), kr, kb);
	}
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	return to;
}

const RGBA_FS = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_y;
uniform ivec2 u_size;
uniform int u_turn;
out vec4 fragColor;
void main() {
  ivec2 t = ivec2(gl_FragCoord.xy);
  ivec2 p = u_turn == 0 ? t
    : u_turn == 1 ? ivec2(t.y, u_size.y - 1 - t.x)
    : u_turn == 2 ? u_size - 1 - t
    : ivec2(u_size.x - 1 - t.y, t.x);
  fragColor = vec4(texelFetch(u_y, p, 0).rgb, 1.0);
}
`;
