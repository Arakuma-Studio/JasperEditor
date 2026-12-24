// One baked colour-run LUT on a picture with the tetrahedral interpolation of `applyLut` (and FFmpeg `lut3d`).

/**
 * Fragment shader. `u_src` is sampled with `texelFetch` at the output pixel (scaled when the source size differs),
 * `u_lut` is the `size³` table in `.cube` order (x = red fastest, y = green, z = blue).
 */
export const COLOR_LUT_FS = lutFs(false);

/** The same on a premultiplied source (frame programs). */
export const PREMULTIPLIED_LUT_FS = lutFs(true);

function lutFs(premultiplied: boolean): string {
	return `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
uniform sampler2D u_src;
uniform sampler3D u_lut;
uniform int u_size;
uniform vec3 u_dmin;
uniform vec3 u_dmax;
${premultiplied ? 'in vec2 v_uv;' : 'uniform vec2 u_scale;'}
out vec4 o_color;

vec3 lutAt(ivec3 p) { return texelFetch(u_lut, p, 0).rgb; }

void main() {
${
	premultiplied
		? `  vec4 s = texture(u_src, v_uv);
  if (s.a > 0.0) s.rgb = min(s.rgb / s.a, 1.0);
`
		: `  ivec2 srcSize = textureSize(u_src, 0);
  ivec2 p = ivec2(floor(gl_FragCoord.xy * u_scale));
  p = clamp(p, ivec2(0), srcSize - 1);
  vec4 s = texelFetch(u_src, p, 0);
`
}  int n1 = u_size - 1;
  float sf = float(n1);
  vec3 x = clamp((s.rgb - u_dmin) / (u_dmax - u_dmin), 0.0, 1.0) * sf;
  ivec3 i0 = min(ivec3(floor(x)), ivec3(n1 - 1));
  vec3 f = x - vec3(i0);
  float fr = f.r; float fg = f.g; float fb = f.b;
  vec3 c000 = lutAt(i0);
  vec3 c111 = lutAt(i0 + ivec3(1, 1, 1));
  vec3 a; vec3 b; float w0; float w1; float w2; float w3;
  if (fr > fg) {
    if (fg > fb) {
      a = lutAt(i0 + ivec3(1, 0, 0)); b = lutAt(i0 + ivec3(1, 1, 0));
      w0 = 1.0 - fr; w1 = fr - fg; w2 = fg - fb; w3 = fb;
    } else if (fr > fb) {
      a = lutAt(i0 + ivec3(1, 0, 0)); b = lutAt(i0 + ivec3(1, 0, 1));
      w0 = 1.0 - fr; w1 = fr - fb; w2 = fb - fg; w3 = fg;
    } else {
      a = lutAt(i0 + ivec3(0, 0, 1)); b = lutAt(i0 + ivec3(1, 0, 1));
      w0 = 1.0 - fb; w1 = fb - fr; w2 = fr - fg; w3 = fg;
    }
  } else if (fb > fg) {
    a = lutAt(i0 + ivec3(0, 0, 1)); b = lutAt(i0 + ivec3(0, 1, 1));
    w0 = 1.0 - fb; w1 = fb - fg; w2 = fg - fr; w3 = fr;
  } else if (fb > fr) {
    a = lutAt(i0 + ivec3(0, 1, 0)); b = lutAt(i0 + ivec3(0, 1, 1));
    w0 = 1.0 - fg; w1 = fg - fb; w2 = fb - fr; w3 = fr;
  } else {
    a = lutAt(i0 + ivec3(0, 1, 0)); b = lutAt(i0 + ivec3(1, 1, 0));
    w0 = 1.0 - fg; w1 = fg - fr; w2 = fr - fb; w3 = fb;
  }
  vec3 rgb = clamp(w0 * c000 + w1 * a + w2 * b + w3 * c111, 0.0, 1.0);
  o_color = vec4(rgb * s.a, s.a);
}
`;
}
