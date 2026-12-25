// The planner's own programs: placing a picture, cutting and mixing layers. Coordinates are target pixels from
// the top-left corner; every picture is premultiplied.
const PRE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_uv;
out vec4 fragColor;
`;

/**
 * A layer's picture on the frame: frame px → picture px (projective), edge coverage, opacity, over the colour `u_under`
 * (premultiplied; none where the pass blends onto the stack), inside `u_clip` (x0, y0, x1, y1 of the target). The
 * formulas of the compositor (`planComposite`).
 */
export const PLACE_FS = `${PRE}uniform sampler2D u_in;
uniform vec2 u_compSize;
uniform mat3 u_place;
uniform vec2 u_placeSize;
uniform float u_placeOpacity;
uniform vec4 u_under;
uniform vec4 u_clip;
void main() {
  vec2 p = v_uv * u_compSize;
  vec3 q = u_place * vec3(p, 1.0);
  float w = abs(q.z) < 1e-6 ? 1e-6 : q.z;
  vec2 c = q.xy / w;
  vec2 fw = max(fwidth(c), vec2(1e-6));
  vec2 e = min(c, u_placeSize - c) / fw;
  float cov = q.z > 1e-6 ? clamp(min(e.x, e.y) + 0.5, 0.0, 1.0) : 0.0;
  vec2 k = clamp(p - u_clip.xy + 0.5, 0.0, 1.0) * clamp(u_clip.zw - p + 0.5, 0.0, 1.0);
  // A pixel-aligned layer reads texel centres exactly.
  vec2 snap = floor(c) + 0.5;
  vec2 cc = mix(c, snap, step(abs(c - snap), vec2(1e-3)));
  vec2 dx = dFdx(c);
  vec2 dy = dFdy(c);
  float m = sqrt(max(dot(dx, dx), dot(dy, dy)));
  vec4 s;
  if (m > 2.0) {
    // Four quarters of the output pixel, each from the mip level of its own size: one sample at the level of the whole
    // pixel is visibly softer. From 2 to 2.5 picture pixels per output pixel they part gradually.
    float apart = 0.25 * min(2.0 * (m - 2.0), 1.0);
    vec2 a = (dx + dy) * apart / u_placeSize;
    vec2 b = (dx - dy) * apart / u_placeSize;
    vec2 uv = cc / u_placeSize;
    vec2 gx = 0.5 * dx / u_placeSize;
    vec2 gy = 0.5 * dy / u_placeSize;
    s = 0.25 * (textureGrad(u_in, uv + a, gx, gy) + textureGrad(u_in, uv - a, gx, gy) +
      textureGrad(u_in, uv + b, gx, gy) + textureGrad(u_in, uv - b, gx, gy));
  } else s = texture(u_in, cc / u_placeSize);
  s *= cov * k.x * k.y * u_placeOpacity;
  fragColor = s + u_under * (1.0 - s.a);
}
`;

/** A source picture in the canvas of an effect chain, at `u_rect` (canvas px). */
export const INGEST_FS = `${PRE}uniform sampler2D u_in;
uniform vec2 u_size;
uniform vec4 u_rect;
void main() {
  vec2 p = v_uv * u_size - u_rect.xy;
  vec2 e = min(p, u_rect.zw - p);
  fragColor = texture(u_in, clamp(p / u_rect.zw, 0.0, 1.0)) * clamp(min(e.x, e.y) + 0.5, 0.0, 1.0);
}
`;

/** A hard crop with the area coverage of its edges (x0, y0, x1, y1). */
export const CROP_FS = `${PRE}uniform sampler2D u_in;
uniform vec2 u_size;
uniform vec4 u_edges;
void main() {
  vec2 p = v_uv * u_size;
  vec2 a = clamp(p - u_edges.xy + 0.5, 0.0, 1.0) * clamp(u_edges.zw - p + 0.5, 0.0, 1.0);
  fragColor = texture(u_in, v_uv) * (a.x * a.y);
}
`;

/** Most feathered crops of one adjustment layer that one pass applies. */
export const MIX_MAX_FEATHERS = 4;

/**
 * An adjustment layer's result over the picture below: mix(original, adjusted, k · coverage of the crop region). The
 * feathered windows use the profile of `cropEdgeCoverage` (render/crop.ts).
 */
export const ADJUST_MIX_FS = `${PRE}uniform sampler2D u_orig;
uniform sampler2D u_adj;
uniform vec2 u_size;
uniform vec2 u_adjSize;
uniform vec2 u_pad;
uniform vec4 u_region;
uniform float u_k;
uniform int u_feathers;
uniform vec4 u_window[${MIX_MAX_FEATHERS}];
uniform float u_feather[${MIX_MAX_FEATHERS}];
float ramp(float t, float f) { return t <= 0.0 ? 0.0 : t >= f ? t - 0.5 * f : t * t / (2.0 * f); }
float edge(float d, float f) { return clamp(ramp(d + 0.5, f) - ramp(d - 0.5, f), 0.0, 1.0); }
void main() {
  vec2 p = v_uv * u_size;
  vec2 a = clamp(p - u_region.xy + 0.5, 0.0, 1.0) * clamp(u_region.zw - p + 0.5, 0.0, 1.0);
  float k = u_k * a.x * a.y;
  for (int i = 0; i < u_feathers; i++) {
    vec4 r = u_window[i];
    float f = u_feather[i];
    k *= edge(p.x - r.x, f) * edge(r.z - p.x, f) * edge(p.y - r.y, f) * edge(r.w - p.y, f);
  }
  fragColor = mix(texture(u_orig, v_uv), texture(u_adj, (p + u_pad) / u_adjSize), k);
}
`;

/** Copies a picture of `u_size` pixels to `u_offset` of the target. */
export const COPY_FS = `${PRE}uniform sampler2D u_in;
uniform vec2 u_offset;
uniform vec2 u_size;
void main() { fragColor = texture(u_in, (gl_FragCoord.xy - u_offset) / u_size); }
`;

/** A picture premultiplied over the colour `u_matte` (After Effects' "matted with color"), premultiplied over black. */
export const UNMATTE_FS = `${PRE}uniform sampler2D u_in;
uniform vec3 u_matte;
uniform int u_invert;
void main() {
  vec4 c = texelFetch(u_in, ivec2(gl_FragCoord.xy), 0);
  vec3 s = clamp((c.rgb - (1.0 - c.a) * u_matte) / max(c.a, 1.0 / 255.0), 0.0, 1.0);
  float a = u_invert == 1 ? 1.0 - c.a : c.a;
  fragColor = vec4(s * a, a);
}
`;
