// Advanced 3D: its GLSL and the numbers its passes take, shared by the frame program (planner/advanced3d.ts) and the
// WebGL2 renderer of compositions (three-d/advanced.ts), which says what each part does. A frame program has row 0 at the
// top: it draws with a clip matrix whose y points down (`cameraClip(…, true)`), and the programs that read a picture by
// its rows come in two forms.
import {
	ADVANCED_MAX_SHADOW_TILES,
	basisView,
	buildTitleSolid,
	type CameraState,
	GLSL_COLOR,
	GLSL_HASH,
	GLSL_UV,
	type LightState,
	type Mat3,
	type Matrix4,
	type Mesh,
	mat4Apply,
	mat4Mul,
	type ParsedModel,
	resolveIncludes,
	type SolidGeometry,
	type SurfaceState,
	shapesOfAlpha,
	type Vec3,
} from '@jasper/project';
import { ENV_ATLAS, ENV_ROUGHNESS, HDR_SHOULDER_GLSL } from './hdr.ts';

/** Texels per light, per surface and per shadow map in their tables. */
export const LIGHT_TEXELS = 6;
export const MAT_TEXELS = 8;
export const TILE_TEXELS = 5;
/** Entries of a tint ramp. */
export const RAMP_SIZE = 256;
/** Sequence px of a feature that still counts as a point for glint rays. */
export const GLINT_DETAIL = 6;
/** Taps of the depth of field. */
export const DOF_TAPS = 96;

const FX_GLSL = resolveIncludes([GLSL_HASH, GLSL_UV, GLSL_COLOR])
	.map((c) => c.source)
	.join('\n');

const ENV_LEVEL_GLSL = /* glsl */ `
const float ENV_R[${ENV_ROUGHNESS.length}] = float[${ENV_ROUGHNESS.length}](${ENV_ROUGHNESS.map((r) => r.toFixed(3)).join(', ')});
float envLevel(float r) {
  for (int k = 1; k < ${ENV_ROUGHNESS.length}; k++)
    if (r <= ENV_R[k]) return float(k - 1) + (r - ENV_R[k - 1]) / (ENV_R[k] - ENV_R[k - 1]);
  return ${(ENV_ROUGHNESS.length - 1).toFixed(1)};
}
`;

/** `envLevelAt(map, uv, level)`: the prefiltered environment between two of its levels. */
const envReadGlsl = (atlas: boolean): string =>
	atlas
		? /* glsl */ `
const vec4 ENV_AT[${ENV_ROUGHNESS.length}] = vec4[${ENV_ROUGHNESS.length}](${ENV_ATLAS.levels.map((r) => `vec4(${r.map((v) => v.toFixed(1)).join(', ')})`).join(', ')});
vec3 envOne(sampler2D map, vec2 uv, int l) {
  vec4 r = ENV_AT[l];
  vec2 p = vec2(uv.x * r.z, clamp(uv.y * r.w, 0.5, r.w - 0.5));
  return textureLod(map, (r.xy + p) / vec2(${ENV_ATLAS.width.toFixed(1)}, ${ENV_ATLAS.height.toFixed(1)}), 0.0).rgb;
}
vec3 envLevelAt(sampler2D map, vec2 uv, float level) {
  int l = int(level);
  float f = level - float(l);
  vec3 c = envOne(map, uv, l);
  return f > 0.0 ? mix(c, envOne(map, uv, l + 1), f) : c;
}
`
		: /* glsl */ `
vec3 envLevelAt(sampler2D map, vec2 uv, float level) { return textureLod(map, uv, level).rgb; }
`;

// Procedural normals of a surface (crumpled foil, hammered, liquid): Pachislop's `materials.ts`, on the integer hashes of
// fx/hash where it used float hashes. Layer px, so a relief is the same at every resolution; the antialiasing width is
// the pixel footprint in features, computed from depth: derivatives of a varying are unstable on the sliver triangles
// of a glyph's cap.
const RELIEF_GLSL = /* glsl */ `
float rlSeed(float s) { return fract(s * 0.61803398875); }
float rlNoise(vec2 p, float seed) {
  ivec2 i = ivec2(floor(p));
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(fx_hash22(i, seed) * 2.0 - 1.0, f);
  float b = dot(fx_hash22(i + ivec2(1, 0), seed) * 2.0 - 1.0, f - vec2(1.0, 0.0));
  float c = dot(fx_hash22(i + ivec2(0, 1), seed) * 2.0 - 1.0, f - vec2(0.0, 1.0));
  float d = dot(fx_hash22(i + ivec2(1, 1), seed) * 2.0 - 1.0, f - vec2(1.0));
  return 2.0 * (a + u.x * (b - a) + u.y * (c - a) + u.x * u.y * (a - b - c + d));
}
float rlLiquid(vec2 p, float seed) {
  vec2 w = vec2(rlNoise(p * 0.5, seed), rlNoise(p * 0.5 + vec2(5.2, 1.3), seed));
  vec2 q = p + 0.9 * w;
  return rlNoise(q, seed) + 0.3 * rlNoise(q * 2.03 + vec2(1.7, 9.2), seed);
}
vec2 rlCellSlope(vec2 v, ivec2 cell, int kind, float seed) {
  vec2 r = fx_hash22(cell + ivec2(17, 41), seed);
  if (kind == 1) return r * 2.0 - 1.0;
  return v * (1.0 + 0.5 * r.x);
}
vec2 rlCells(vec2 p, float aa, int kind, float seed) {
  ivec2 c = ivec2(floor(p));
  float d1 = 1e9;
  float d2 = 1e9;
  vec2 v1 = vec2(0.0);
  vec2 v2 = vec2(0.0);
  ivec2 g1 = c;
  ivec2 g2 = c;
  for (int j = -2; j <= 2; j++)
    for (int i = -2; i <= 2; i++) {
      ivec2 g = c + ivec2(i, j);
      vec2 v = p - vec2(g) - fx_hash22(g, seed) * 0.9;
      float d = dot(v, v);
      if (d < d1) { d2 = d1; v2 = v1; g2 = g1; d1 = d; v1 = v; g1 = g; }
      else if (d < d2) { d2 = d; v2 = v; g2 = g; }
    }
  float edge = (d2 - d1) / max(2.0 * length(v2 - v1), 1e-4);
  float w = 0.5 + 0.5 * smoothstep(0.0, aa, edge);
  return mix(rlCellSlope(v2, g2, kind, seed), rlCellSlope(v1, g1, kind, seed), w);
}
float reliefTilt(int kind) { return kind == 1 ? 0.45 : kind == 2 ? 0.4 : 0.22; }
vec2 reliefSlope(vec2 pos, int kind, float scale, float seed, float aa) {
  vec2 p = pos / max(scale, 1e-3);
  float s = rlSeed(seed);
  if (kind == 3) {
    const float e = 0.02;
    float h = rlLiquid(p, s);
    return vec2(rlLiquid(p + vec2(e, 0.0), s) - h, rlLiquid(p + vec2(0.0, e), s) - h) / e;
  }
  if (kind == 1) return rlCells(p, aa, 1, s) + 0.5 * rlCells(mat2(0.8, -0.6, 0.6, 0.8) * p * 2.3 + 7.1, aa * 2.3, 1, s);
  return rlCells(p, aa, 2, s);
}
`;

export const MESH_VS = `#version 300 es
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec3 a_normal;
layout(location = 2) in vec2 a_uv;
layout(location = 3) in float a_kind;
uniform mat4 u_world;
uniform mat3 u_normalMat;
uniform mat4 u_viewProj;
out vec3 v_world;
out vec3 v_normal;
out vec2 v_uv;
out float v_kind;
out vec3 v_layer;
void main() {
  vec4 w = u_world * vec4(a_pos, 1.0);
  v_world = w.xyz;
  v_normal = u_normalMat * a_normal;
  v_uv = a_uv;
  v_kind = a_kind;
  v_layer = a_pos;
  gl_Position = u_viewProj * w;
}
`;

/** Colour of a fragment: the picture at the layer point (faces), the opaque fill colour (walls). */
const SURFACE = `
uniform sampler2D u_pic;
uniform mat3 u_l2p;
uniform vec2 u_picSize;
uniform float u_opacity;
uniform int u_solid;
uniform int u_model;
uniform vec4 u_baseColor;
uniform sampler2D u_baseTex;
uniform int u_hasBaseTex;
uniform int u_alphaMode;
uniform float u_alphaCutoff;
vec4 surface(vec2 uv, float kind) {
  if (u_model == 1) {
    // Linear: base colour factors are, and base colour textures are read through sRGB texture formats.
    vec4 c = u_baseColor * (u_hasBaseTex == 1 ? texture(u_baseTex, uv) : vec4(1.0));
    float ma = u_alphaMode == 2 ? c.a : (u_alphaMode == 1 ? step(u_alphaCutoff, c.a) : 1.0);
    return vec4(clamp(c.rgb, 0.0, 1.0), ma * u_opacity);
  }
  vec3 q = u_l2p * vec3(uv, 1.0);
  vec2 pp = q.xy / q.z;
  vec2 tc = pp / u_picSize;
  vec4 t = (tc.x < 0.0 || tc.y < 0.0 || tc.x > 1.0 || tc.y > 1.0) ? vec4(0.0) : texture(u_pic, tc);
  vec3 rgb = t.a > 1e-4 ? clamp(t.rgb / t.a, 0.0, 1.0) : vec3(0.0);
  float a = (u_solid == 1 || kind > 0.5) ? 1.0 : t.a;
  return vec4(rgb, a * u_opacity);
}
`;

export const SHADOW_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec3 v_world;
in vec3 v_normal;
in vec2 v_uv;
in float v_kind;
${SURFACE}
out vec4 o;
void main() {
  if (surface(v_uv, v_kind).a < 0.5) discard;
  o = vec4(1.0);
}
`;

/**
 * Lit surfaces. It has two outputs: the light of the scene, and what glass lets through. `both` writes them to two
 * targets and reads the prefiltered environment from the mip levels of one texture; the frame program draws one target
 * at a time (`scene`, `glass`) and reads the environment from an atlas.
 */
export const mainFs = (output: 'both' | 'scene' | 'glass'): string => `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec3 v_world;
in vec3 v_normal;
in vec2 v_uv;
in float v_kind;
in vec3 v_layer;
${SURFACE}
uniform int u_pass;
uniform int u_hdr;
uniform vec3 u_eye;
uniform vec3 u_fwd;
uniform int u_ortho;
uniform int u_lit;
uniform sampler2D u_lights;
uniform int u_lightCount;
uniform vec4 u_m0; // ambient, diffuse, specular, shininess
uniform vec4 u_m1; // metal, reflection, reflectionSharpness, acceptsShadows
uniform highp sampler2D u_shadowAtlas;
uniform sampler2D u_tiles;
uniform vec3 u_atlas; // tile size, columns, atlas size
uniform sampler2D u_env;
uniform int u_hasEnv;
uniform vec4 u_envColor; // rgb, rotation
uniform float u_envLod;
uniform vec2 u_mr; // model: metallic, roughness
uniform vec3 u_emissive;
uniform sampler2D u_irr;
uniform sampler2D u_mats;
uniform int u_matBase;
uniform sampler2D u_ramps;
uniform float u_rampRows;
uniform vec4 u_bounds; // layer px of the solid
uniform vec3 u_axisX; // the layer's x and y in world space
uniform vec3 u_axisY;
uniform float u_exposure;
uniform sampler2D u_transBack;
uniform mat4 u_viewProj;
uniform vec2 u_targetSize;
uniform float u_zoomPx; // output px per world unit at distance 1
${
	output === 'both'
		? 'layout(location = 0) out vec4 o;\nlayout(location = 1) out vec4 o1;'
		: output === 'scene'
			? 'layout(location = 0) out vec4 o;\nvec4 o1;'
			: 'vec4 o;\nlayout(location = 0) out vec4 o1;'
}
const float PI = 3.14159265;
${FX_GLSL}
${HDR_SHOULDER_GLSL}
${ENV_LEVEL_GLSL}
${envReadGlsl(output !== 'both')}
${RELIEF_GLSL}
vec4 L(int l, int k) { return texelFetch(u_lights, ivec2(k, l), 0); }
vec4 T(int t, int k) { return texelFetch(u_tiles, ivec2(k, t), 0); }
vec4 toLight(int l, vec3 p) {
  if (int(L(l, 0).x) == 1) return vec4(-L(l, 2).xyz, -1.0);
  vec3 d = L(l, 1).xyz - p;
  float len = length(d);
  if (len < 1e-9) return vec4(0.0, 0.0, -1.0, 0.0);
  return vec4(d / len, len);
}
float smoothFall(float t) { return 1.0 - t * t * (3.0 - 2.0 * t); }
float attenuation(int l, vec3 p) {
  vec4 t = L(l, 0);
  vec4 cone = L(l, 4);
  vec4 tl = toLight(l, p);
  float dist = tl.w;
  bool finite = dist >= 0.0;
  float radius = cone.z;
  float fd = cone.w;
  float k = 1.0;
  int falloff = int(t.y);
  if (falloff == 1 && finite) {
    if (dist <= radius) k = 1.0;
    else if (fd <= 0.0) k = 0.0;
    else k = smoothFall(clamp((dist - radius) / fd, 0.0, 1.0));
  } else if (falloff == 2 && finite) {
    if (dist <= radius || (radius <= 0.0 && dist <= 1.0)) k = 1.0;
    else { float q = max(radius, 1.0) / dist; k = q * q; }
  }
  if (int(t.x) == 3) {
    float cosA = clamp(dot(-tl.xyz, L(l, 2).xyz), -1.0, 1.0);
    float a = acos(cosA);
    float outer = cone.x;
    float inner = outer * (1.0 - cone.y);
    if (a >= outer) k = 0.0;
    else if (a > inner) k *= smoothFall((a - inner) / max(outer - inner, 1e-9));
  }
  return k;
}
/** Fraction of light l reaching p (1 = lit) from its shadow map tiles (PCF over Shadow Diffusion). */
float lit(int l, vec3 p, vec3 n) {
  vec4 t0 = L(l, 0);
  if (t0.z < 0.5 || t0.w < 0.0) return 1.0;
  int first = int(t0.w);
  int tile = first;
  if (int(t0.x) == 2) {
    vec3 d = p - L(l, 1).xyz;
    vec3 a = abs(d);
    int face = a.x >= a.y && a.x >= a.z ? (d.x > 0.0 ? 0 : 1) : a.y >= a.z ? (d.y > 0.0 ? 2 : 3) : (d.z > 0.0 ? 4 : 5);
    tile = first + face;
  }
  mat4 vp = mat4(T(tile, 0), T(tile, 1), T(tile, 2), T(tile, 3));
  vec4 info = T(tile, 4); // texel world size (at distance 1 for perspective tiles), perspective flag
  vec4 c = vp * vec4(p, 1.0);
  if (c.w <= 0.0) return 1.0;
  vec3 ndc = c.xyz / c.w;
  if (any(greaterThan(abs(ndc.xy), vec2(1.0))) || ndc.z > 1.0) return 1.0;
  float size = u_atlas.x;
  float cols = u_atlas.y;
  vec2 origin = vec2(mod(float(tile), cols), floor(float(tile) / cols)) * size;
  vec2 pix = origin + (ndc.xy * 0.5 + 0.5) * size;
  float depth = ndc.z * 0.5 + 0.5;
  vec4 tl = toLight(l, p);
  float dist = tl.w < 0.0 ? 1.0 : tl.w;
  float texelWorld = info.x * (info.y > 0.5 ? dist : 1.0);
  float r = clamp(L(l, 5).y / max(texelWorld, 1e-6), 0.0, 6.0);
  float slope = 1.0 - abs(dot(n, tl.xyz));
  float bias = (1.5 + 3.0 * slope) / 16777216.0 * 64.0;
  float sum = 0.0;
  float cnt = 0.0;
  for (int j = -2; j <= 2; j++)
    for (int i = -2; i <= 2; i++) {
      vec2 q = clamp(pix + vec2(float(i), float(j)) * max(r, 0.5) * 0.5, origin + 0.5, origin + size - 0.5);
      float sd = texelFetch(u_shadowAtlas, ivec2(q), 0).r;
      sum += depth - bias <= sd ? 1.0 : 0.0;
      cnt += 1.0;
    }
  return sum / cnt;
}
vec2 envUV(vec3 d) {
  float lat = asin(clamp(-d.y, -1.0, 1.0));
  float lon = atan(d.x, d.z) + u_envColor.w;
  return vec2(fract(0.5 + lon / (2.0 * PI)), 0.5 - lat / PI);
}
vec3 envAt(vec3 d, float lod) { return textureLod(u_env, envUV(normalize(d)), lod).rgb * u_envColor.rgb; }
vec4 M(int k) { return texelFetch(u_mats, ivec2(k, u_matBase + int(v_kind + 0.5)), 0); }
vec3 envSpec(vec3 d, float rough) { return envLevelAt(u_env, envUV(normalize(d)), envLevel(rough)) * u_envColor.rgb; }
vec3 envIrr(vec3 d) { return texture(u_irr, envUV(normalize(d))).rgb * u_envColor.rgb; }
// Split-sum environment BRDF, the analytic fit of Karis, "Physically Based Shading on Mobile" (2014).
vec2 envBrdf(float rough, float nv) {
  vec4 r = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
  float a004 = min(r.x * r.x, exp(-9.28 * nv * 0.6931472)) * r.x + r.y;
  return vec2(-1.04, 1.04) * a004 + r.zw;
}
// A thin film in air: two-beam interference (Born and Wolf) at three wavelengths. Not Belcour and Barla's full spectral
// integration: this is the common approximation, and it stays continuous in angle and thickness.
vec3 thinFilm(float cosI, float nm) {
  const float n = 1.33;
  float sinT2 = (1.0 - cosI * cosI) / (n * n);
  float cosT = sqrt(max(1.0 - sinT2, 0.0));
  vec3 phase = 2.0 * PI * (2.0 * n * nm * cosT) / vec3(650.0, 532.0, 450.0);
  return 0.5 - 0.5 * cos(phase);
}
vec4 finish(vec3 premult, float a) {
  if (u_hdr == 1) premult = hdrCompress(premult, a, u_exposure);
  return vec4(premult, a);
}
float ggx(float nh, float nl, float nv, float al) {
  float a2 = al * al;
  float dd = nh * nh * (a2 - 1.0) + 1.0;
  float D = a2 / (PI * dd * dd);
  float V = 0.5 / (nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2));
  return D * V * PI * nl;
}
vec3 fresnel(vec3 f0, float c) { return f0 + (1.0 - f0) * pow(1.0 - c, 5.0); }
void shadePhysical(vec4 s, vec3 p, vec3 view, vec3 geo, bool model) {
  int acceptsShadows = int(u_m1.w);
  vec4 t0 = M(0);
  vec4 t1 = M(1);
  vec4 t2 = M(2);
  vec4 t3 = M(3);
  vec4 t4 = M(4);
  vec4 t5 = M(5);
  vec4 t6 = M(6);
  vec4 t7 = M(7);
  vec3 rgb = s.rgb;
  float a = s.a;
  float metal = model ? u_mr.x : t1.x;
  float rough = clamp(model ? u_mr.y : t1.y, 0.0, 1.0);
  float reflectivity = model ? 1.0 : t1.z;
  float specBoost = model ? 1.0 : t1.w;
  if (!model) {
    if (t0.w > 0.5) rgb = t0.rgb;
    else rgb = fx_srgbToLinear(rgb);
    if (t4.z >= 0.0) {
      vec2 dir = vec2(cos(t4.w), sin(t4.w));
      vec2 c = 0.5 * (u_bounds.xy + u_bounds.zw);
      vec2 hs = max(0.5 * (u_bounds.zw - u_bounds.xy), vec2(1e-3));
      float ext = max(abs(dir.x) * hs.x + abs(dir.y) * hs.y, 1e-3);
      float t = clamp(0.5 + 0.5 * dot(v_layer.xy - c, dir) / ext, 0.0, 1.0);
      rgb = fx_srgbToLinear(texture(u_ramps, vec2(t, (t4.z + 0.5) / u_rampRows)).rgb);
    }
  }
  float footprint = (u_ortho == 1 ? 1.0 : max(dot(p - u_eye, u_fwd), 1.0)) / max(u_zoomPx, 1e-3);
  vec3 n = geo;
  // Procedural normals and flakes, projected front-on in layer space. The clearcoat stays smooth over them.
  if (!model) {
    if (t3.x > 0.5 && t3.y > 0.0) {
      vec2 slope = reliefSlope(v_layer.xy, int(t3.x + 0.5), t3.z, t3.w, footprint / max(t3.z, 1e-3));
      n -= (u_axisX * slope.x + u_axisY * slope.y) * t3.y * reliefTilt(int(t3.x + 0.5));
    }
    if (t2.z > 0.0) {
      float cellPx = max(t2.w, 1e-3);
      ivec3 cell = ivec3(floor(v_layer / cellPx));
      vec3 r = fx_hash33(cell, 0.618034);
      // Cells under a pixel would alias: they fade into roughness instead.
      float keep = smoothstep(0.75, 2.5, cellPx / max(footprint, 1e-4));
      n += (u_axisX * (r.x - 0.5) + u_axisY * (r.y - 0.5)) * 1.1 * t2.z * keep;
      rough = clamp(rough + (1.0 - keep) * t2.z * 0.3, 0.0, 1.0);
    }
  }
  n = normalize(n);
  if (dot(n, view) < 0.02) n = normalize(n + view * (0.02 - dot(n, view)));
  float nv = max(dot(n, view), 1e-4);
  float ior = model ? 1.5 : t5.y;
  float ior0 = (ior - 1.0) / (ior + 1.0);
  vec3 f0 = mix(vec3(ior0 * ior0), rgb, metal);
  if (!model && t4.x > 0.0) f0 = mix(f0, thinFilm(nv, t4.y) * mix(vec3(1.0), rgb, metal), t4.x);
  float al = max(rough * rough, 0.0016);
  vec3 diff = vec3(0.0);
  vec3 amb = vec3(0.0);
  vec3 spec = vec3(0.0);
  vec3 coatSpec = vec3(0.0);
  float coat = model ? 0.0 : t2.x;
  float coatAl = model ? 1.0 : max(t2.y * t2.y, 0.0016);
  float shadowAmt = 0.0;
  for (int l = 0; l < u_lightCount; l++) {
    vec4 lt = L(l, 0);
    vec3 color = L(l, 3).xyz;
    if (int(lt.x) == 0) { amb += color; continue; }
    float k = attenuation(l, p);
    if (k <= 0.0) continue;
    vec3 lv = toLight(l, p).xyz;
    float nl = dot(n, lv);
    if (nl <= 0.0) continue;
    float sh = acceptsShadows != 0 ? lit(l, p, n) : 1.0;
    shadowAmt = max(shadowAmt, (1.0 - sh) * L(l, 5).x);
    float vis = mix(1.0, sh, L(l, 5).x);
    diff += color * (nl * k * vis);
    vec3 h = normalize(lv + view);
    float nh = max(dot(n, h), 0.0);
    float vh = max(dot(view, h), 0.0);
    spec += color * (ggx(nh, nl, nv, al) * k * vis) * fresnel(f0, vh);
    if (coat > 0.0) {
      float gnl = max(dot(geo, lv), 1e-4);
      float gnh = max(dot(geo, h), 0.0);
      coatSpec += color * (ggx(gnh, gnl, max(dot(geo, view), 1e-4), coatAl) * k * vis) * (0.04 + 0.96 * pow(1.0 - vh, 5.0));
    }
  }
  spec *= specBoost;
  coatSpec *= specBoost;
  vec3 refl = vec3(0.0);
  vec3 coatRefl = vec3(0.0);
  vec2 ab = envBrdf(rough, nv);
  vec3 envF = f0 * ab.x + ab.y;
  if (u_hasEnv == 1) {
    diff += envIrr(n);
    refl = envSpec(reflect(-view, n), rough) * envF * reflectivity;
    if (coat > 0.0) coatRefl = envSpec(reflect(-view, geo), sqrt(coatAl)) * reflectivity;
  }
  if (acceptsShadows == 2) {
    float sa = shadowAmt * a;
    if (sa <= 0.002) discard;
    o = finish(vec3(0.0), sa);
    return;
  }
  float coatF = coat * (0.04 + 0.96 * pow(1.0 - max(dot(geo, view), 0.0), 5.0));
  float ambW = model ? u_m0.x : 1.0;
  float diffW = model ? u_m0.y : 1.0;
  float trans = model ? 0.0 : t5.x;
  vec3 body = rgb * (1.0 - metal) * (ambW * amb + diffW * diff);
  vec3 glossy = spec + refl + (model ? u_emissive : t7.rgb);
  // The base layers under the coat lose what the coat reflects.
  vec3 c = (body * (1.0 - trans) * a + glossy) * (1.0 - coatF) + coatSpec * coat + coatRefl * coatF;
  if (u_pass == 2) {
    // Refract through the solid: the ray enters here and leaves a thickness further along, and reads what lies behind
    // at that screen position (the opaque scene over the sequence's backdrop). Dispersion spreads the three channels.
    float spread = (ior - 1.0) * 0.025 * t5.w * 3.0;
    vec3 iors = vec3(ior - spread, ior, ior + spread);
    float lodR = rough * clamp(ior * 2.0 - 2.0, 0.0, 1.0);
    float lod = log2(max(u_targetSize.x, 1.0)) * lodR;
    vec3 back = vec3(0.0);
    for (int k = 0; k < 3; k++) {
      vec3 dir = refract(-view, n, 1.0 / iors[k]);
      if (dot(dir, dir) < 1e-6) dir = -view;
      vec4 clip = u_viewProj * vec4(p + dir * t5.z, 1.0);
      vec2 uv = clamp(clip.xy / max(clip.w, 1e-3) * 0.5 + 0.5, vec2(0.0), vec2(1.0));
      back[k] = textureLod(u_transBack, uv, lod)[k];
    }
    vec3 tint = rgb * t6.rgb * (1.0 - metal);
    vec3 through = back * tint * (1.0 - clamp(envF, 0.0, 1.0)) * trans * (1.0 - coatF);
    float body01 = (1.0 - trans) * a;
    // Highlights stay solid on glass over nothing.
    float glow = clamp(max(c.r, max(c.g, c.b)), 0.0, 1.0);
    o = finish(c, body01 + (1.0 - body01) * glow);
    o1 = vec4(through, trans * a);
    return;
  }
  o = finish(c, a);
}
void main() {
  vec4 s = surface(v_uv, v_kind);
  o1 = vec4(0.0);
  bool phys = u_hdr == 1 && (u_model == 1 || M(6).w > 0.5);
  float trans = u_hdr == 1 && u_model == 0 ? M(5).x : 0.0;
  if (u_pass == 2) {
    if (trans <= 0.001 || s.a < 0.5) discard;
  } else {
    if (trans > 0.001) discard;
    if (u_pass == 0 && s.a < 0.999) discard;
    if (u_pass == 1 && (s.a >= 0.999 || s.a < 0.002)) discard;
  }
  vec3 rgb = s.rgb;
  float a = s.a;
  int acceptsShadows = int(u_m1.w);
  if (u_lit == 0) {
    if (acceptsShadows == 2) discard;
    if (u_hdr == 1 && u_model == 0) rgb = fx_srgbToLinear(rgb);
    o = finish(rgb * a, a);
    return;
  }
  vec3 p = v_world;
  vec3 view = u_ortho == 1 ? -u_fwd : normalize(u_eye - p);
  vec3 n = normalize(v_normal);
  if (dot(n, view) < 0.0) n = -n;
  if (phys) {
    shadePhysical(s, p, view, n, u_model == 1);
    return;
  }
  if (u_hdr == 1) rgb = fx_srgbToLinear(rgb);
  float nv = max(dot(n, view), 1e-4);
  float rough = clamp(1.0 - u_m0.w, 0.04, 1.0);
  float al = rough * rough;
  vec3 f0 = vec3(0.04 * u_m0.z / 0.5) * mix(vec3(1.0), rgb, u_m1.x);
  vec3 amb = vec3(0.0);
  vec3 diff = vec3(0.0);
  vec3 spec = vec3(0.0);
  vec3 refl = vec3(0.0);
  float shadowAmt = 0.0;
  for (int l = 0; l < u_lightCount; l++) {
    vec4 lt = L(l, 0);
    vec3 color = L(l, 3).xyz;
    if (int(lt.x) == 0) { amb += color; continue; }
    float k = attenuation(l, p);
    if (k <= 0.0) continue;
    vec3 lv = toLight(l, p).xyz;
    float nl = dot(n, lv);
    if (nl <= 0.0) continue;
    float sh = acceptsShadows != 0 ? lit(l, p, n) : 1.0;
    shadowAmt = max(shadowAmt, (1.0 - sh) * L(l, 5).x);
    float vis = mix(1.0, sh, L(l, 5).x);
    diff += color * (nl * k * vis);
    vec3 h = normalize(lv + view);
    float nh = max(dot(n, h), 0.0);
    float vh = max(dot(view, h), 0.0);
    float a2 = al * al;
    float dd = nh * nh * (a2 - 1.0) + 1.0;
    float D = a2 / (PI * dd * dd);
    float V = 0.5 / (nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2));
    vec3 F = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
    spec += color * (D * V * PI * nl * k * vis) * F;
  }
  if (u_hasEnv == 1) {
    diff += u_hdr == 1 ? envIrr(n) : envAt(n, u_envLod - 1.0);
    if (u_m1.y > 0.0) {
      vec3 r = reflect(-view, n);
      vec3 fr = vec3(u_m1.y) + (1.0 - vec3(u_m1.y)) * pow(1.0 - nv, 5.0) * u_m1.y;
      vec3 e = u_hdr == 1 ? envSpec(r, 1.0 - u_m1.z) : envAt(r, (1.0 - u_m1.z) * u_envLod);
      refl += e * fr * mix(vec3(1.0), rgb, u_m1.x);
    }
  }
  if (acceptsShadows == 2) {
    float sa = shadowAmt * a;
    if (sa <= 0.002) discard;
    o = finish(vec3(0.0), sa);
    return;
  }
  vec3 c = rgb * (u_m0.x * amb + u_m0.y * diff) * (1.0 - u_m1.y) + spec * (u_m0.z > 0.0 ? 1.0 : 0.0) + refl;
  o = finish(c * a, a);
}
`;

/** The backdrop (premultiplied, top row first) or the environment as the background. */
export const backFs = (top: boolean): string => `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_back;
uniform int u_mode; // 0 backdrop, 1 environment
uniform mat4 u_invViewProj;
uniform vec3 u_eye;
uniform vec3 u_fwd;
uniform int u_ortho;
uniform sampler2D u_env;
uniform vec4 u_envColor;
uniform float u_exposure;
uniform int u_hdr;
out vec4 o;
const float PI = 3.14159265;
${HDR_SHOULDER_GLSL}
${envReadGlsl(top)}
void main() {
  if (u_mode == 0) {
    vec2 uv = vec2(v_ndc.x * 0.5 + 0.5, 0.5 ${top ? '+' : '-'} v_ndc.y * 0.5);
    o = texture(u_back, uv);
    return;
  }
  vec4 far = u_invViewProj * vec4(v_ndc, 1.0, 1.0);
  vec3 d = u_ortho == 1 ? u_fwd : normalize(far.xyz / far.w - u_eye);
  float lat = asin(clamp(-d.y, -1.0, 1.0));
  float lon = atan(d.x, d.z) + u_envColor.w;
  vec2 at = vec2(fract(0.5 + lon / (2.0 * PI)), 0.5 - lat / PI);
  vec3 c = (u_hdr == 1 ? envLevelAt(u_env, at, 0.0) : textureLod(u_env, at, 0.0).rgb) * u_envColor.rgb;
  o = vec4(u_hdr == 1 ? hdrCompress(c, 1.0, u_exposure) : c, 1.0);
}
`;

/** View depth of the nearest surface (alpha ≥ 0.5), for the depth of field. */
export const DEPTH_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec3 v_world;
in vec3 v_normal;
in vec2 v_uv;
in float v_kind;
${SURFACE}
uniform vec3 u_eye;
uniform vec3 u_fwd;
out vec4 o;
void main() {
  if (surface(v_uv, v_kind).a < 0.5) discard;
  o = vec4(dot(v_world - u_eye, u_fwd), 0.0, 0.0, 1.0);
}
`;

export const DOF_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_color;
uniform sampler2D u_depth;
uniform vec2 u_size;
uniform vec4 u_dof; // aperture, focus, blurLevel, scale
uniform float u_maxR;
uniform vec2 u_taps[96];
uniform int u_tapCount;
out vec4 o;
float coc(float z) {
  if (z <= 1.0 || u_dof.y <= 0.0) return 0.0;
  return min(u_maxR, u_dof.x * abs(z - u_dof.y) / z * u_dof.z * u_dof.w);
}
void main() {
  vec2 px = gl_FragCoord.xy;
  float z0 = texelFetch(u_depth, ivec2(px), 0).r;
  float c0 = z0 > 0.0 ? coc(z0) : 0.0;
  vec4 sum = texelFetch(u_color, ivec2(px), 0);
  float wsum = 1.0;
  for (int i = 0; i < 96; i++) {
    if (i >= u_tapCount) break;
    vec2 off = u_taps[i] * u_maxR;
    vec2 q = px + off;
    if (q.x < 0.0 || q.y < 0.0 || q.x >= u_size.x || q.y >= u_size.y) continue;
    float zk = texelFetch(u_depth, ivec2(q), 0).r;
    float ck = zk > 0.0 ? coc(zk) : 0.0;
    float reach = (zk > z0 && z0 > 0.0) ? min(ck, c0) : (z0 <= 0.0 ? ck : max(ck, c0 * step(zk, z0)));
    float d = length(off);
    float w = clamp(reach - d + 0.5, 0.0, 1.0);
    sum += texelFetch(u_color, ivec2(q), 0) * w;
    wsum += w;
  }
  o = sum / wsum;
}
`;

export const invert3 = (m: readonly number[]): number[] | null => {
	const [a, b, c, d, e, f, g, h, i] = m as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const A = e * i - f * h;
	const B = -(d * i - f * g);
	const C = d * h - e * g;
	const det = a * A + b * B + c * C;
	if (Math.abs(det) < 1e-300) return null;
	const k = 1 / det;
	return [
		A * k,
		-(b * i - c * h) * k,
		(b * f - c * e) * k,
		B * k,
		(a * i - c * g) * k,
		-(a * f - c * d) * k,
		C * k,
		-(a * h - b * g) * k,
		(a * e - b * d) * k,
	];
};

/** The layer quad covering the picture (layer px), as a mesh. */
export function pictureQuad(m: {
	layerToPicture: readonly number[];
	pictureWidth: number;
	pictureHeight: number;
}): Mesh | null {
	const inv = invert3(m.layerToPicture);
	if (!inv) return null;
	const corners = [
		[0, 0],
		[m.pictureWidth, 0],
		[m.pictureWidth, m.pictureHeight],
		[0, m.pictureHeight],
	].map(([x, y]) => {
		const X = inv[0]! * x! + inv[1]! * y! + inv[2]!;
		const Y = inv[3]! * x! + inv[4]! * y! + inv[5]!;
		const W = inv[6]! * x! + inv[7]! * y! + inv[8]!;
		return [X / W, Y / W] as [number, number];
	});
	if (!corners.every((c) => Number.isFinite(c[0]) && Number.isFinite(c[1]))) return null;
	const v: number[] = [];
	for (const [x, y] of corners) v.push(x, y, 0, 0, 0, -1, x, y, 0);
	return { vertices: Float32Array.from(v), indices: Uint32Array.from([0, 1, 2, 0, 2, 3]), stride: 9 };
}

/** Row-major 4×4 → the column-major array GL wants. */
export const colMajor = (m: readonly number[]) =>
	new Float32Array([
		m[0]!,
		m[4]!,
		m[8]!,
		m[12]!,
		m[1]!,
		m[5]!,
		m[9]!,
		m[13]!,
		m[2]!,
		m[6]!,
		m[10]!,
		m[14]!,
		m[3]!,
		m[7]!,
		m[11]!,
		m[15]!,
	]);

export const colMajor3 = (m: readonly number[]) =>
	new Float32Array([m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!]);

/** Normal matrix (inverse transpose of the upper 3×3), row-major. */
export function normalMatrix(w: Matrix4): number[] {
	const inv = invert3([w[0]!, w[1]!, w[2]!, w[4]!, w[5]!, w[6]!, w[8]!, w[9]!, w[10]!]) ?? [
		1, 0, 0, 0, 1, 0, 0, 0, 1,
	];
	return [inv[0]!, inv[3]!, inv[6]!, inv[1]!, inv[4]!, inv[7]!, inv[2]!, inv[5]!, inv[8]!];
}

/** Camera clip matrix (world → clip space). The top of the frame is NDC y = 1, or −1 with `down`. */
export function cameraClip(
	cam: CameraState,
	frame: { width: number; height: number },
	near: number,
	far: number,
	down = false,
): Matrix4 {
	const W = frame.width;
	const H = down ? -frame.height : frame.height;
	const P = cam.ortho
		? [
				(2 * cam.zoom) / W,
				0,
				0,
				0,
				0,
				(-2 * cam.zoom) / H,
				0,
				0,
				0,
				0,
				2 / (far - near),
				-(far + near) / (far - near),
				0,
				0,
				0,
				1,
			]
		: [
				(2 * cam.zoom) / W,
				0,
				0,
				0,
				0,
				(-2 * cam.zoom) / H,
				0,
				0,
				0,
				0,
				(far + near) / (far - near),
				(-2 * far * near) / (far - near),
				0,
				0,
				1,
				0,
			];
	return mat4Mul(P, cam.view);
}

export const meshBounds = (m: Mesh): [number, number, number, number] => {
	let x0 = Number.POSITIVE_INFINITY;
	let y0 = Number.POSITIVE_INFINITY;
	let x1 = Number.NEGATIVE_INFINITY;
	let y1 = Number.NEGATIVE_INFINITY;
	const v = m.vertices;
	for (let i = 0; i + 8 < v.length; i += 9) {
		if (v[i]! < x0) x0 = v[i]!;
		if (v[i]! > x1) x1 = v[i]!;
		if (v[i + 1]! < y0) y0 = v[i + 1]!;
		if (v[i + 1]! > y1) y1 = v[i + 1]!;
	}
	return x1 >= x0 ? [x0, y0, x1, y1] : [0, 0, 1, 1];
};

export const linearOf = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** The material table: `MAT_TEXELS` floats × 4 per slot, see `shadePhysical`. */
export function writeSurface(o: Float32Array, at: number, s: SurfaceState, rampRow: number): void {
	const b = s.baseColor;
	o.set([linearOf(b[0]), linearOf(b[1]), linearOf(b[2]), s.useColor ? 1 : 0], at);
	o.set([s.metalness, s.roughness, s.reflectivity, s.specularBoost], at + 4);
	o.set([s.clearcoat, s.clearcoatRoughness, s.flakes, s.flakeScale], at + 8);
	o.set([s.relief, s.reliefAmount, s.reliefScale, s.reliefSeed], at + 12);
	o.set([s.iridescence, s.iridescenceThickness, rampRow, ((s.ramp?.angle ?? 90) * Math.PI) / 180], at + 16);
	o.set([s.transmission, s.ior, s.thickness, s.dispersion], at + 20);
	const c = s.attenuationColor;
	o.set([linearOf(c[0]), linearOf(c[1]), linearOf(c[2]), 1], at + 24);
	const e = s.emissive;
	const k = s.emissiveIntensity;
	o.set([linearOf(e[0]) * k, linearOf(e[1]) * k, linearOf(e[2]) * k, 0], at + 28);
}

/** A tint ramp baked to `RAMP_SIZE` RGBA8 texels, in the signal as the stops are stored. */
export function bakeRamp(
	s: NonNullable<SurfaceState['ramp']>,
	o: Uint8Array | Uint8ClampedArray,
	at: number,
): void {
	const st = [...s.stops].sort((a, b) => a.at - b.at);
	for (let i = 0; i < RAMP_SIZE; i++) {
		const t = i / (RAMP_SIZE - 1);
		let k = 0;
		while (k < st.length - 2 && t > st[k + 1]!.at) k++;
		const a = st[k]!;
		const b = st[k + 1] ?? a;
		const f = b.at > a.at ? Math.min(1, Math.max(0, (t - a.at) / (b.at - a.at))) : 0;
		for (let c = 0; c < 3; c++)
			o[at + i * 4 + c] = Math.round(
				Math.min(1, Math.max(0, a.color[c]! + (b.color[c]! - a.color[c]!) * f)) * 255,
			);
		o[at + i * 4 + 3] = 255;
	}
}

/** Shadow tiles of a light: world → clip matrix, texel world size (at distance 1 when perspective), perspective. */
export function shadowTiles(
	l: LightState,
	pts: readonly Vec3[],
	size: number,
): { vp: Matrix4; texel: number; persp: boolean }[] {
	if (pts.length === 0) return [];
	const c = pts.reduce(
		(a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length, a[2] + p[2] / pts.length] as Vec3,
		[0, 0, 0] as Vec3,
	);
	const R = Math.max(1, ...pts.map((p) => Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2])));
	const persp = (eye: Vec3, fwd: Vec3, half: number): { vp: Matrix4; texel: number; persp: boolean } => {
		const view = basisView(eye, fwd, [0, 1, 0]);
		let far = 1;
		for (const p of pts) far = Math.max(far, mat4Apply(view, p)[2]);
		far *= 1.05;
		const near = Math.max(0.5, far / 20000);
		const f = 1 / Math.tan(half);
		const P = [
			f,
			0,
			0,
			0,
			0,
			f,
			0,
			0,
			0,
			0,
			(far + near) / (far - near),
			(-2 * far * near) / (far - near),
			0,
			0,
			1,
			0,
		];
		return { vp: mat4Mul(P, view), texel: (2 * Math.tan(half)) / size, persp: true };
	};
	if (l.type === 'spot') return [persp(l.pos, l.dir, Math.min(1.5, l.coneHalf * 1.05 + 0.02))];
	if (l.type === 'point') {
		const axes: Vec3[] = [
			[1, 0, 0],
			[-1, 0, 0],
			[0, 1, 0],
			[0, -1, 0],
			[0, 0, 1],
			[0, 0, -1],
		];
		// 90° faces, a little wider so PCF never reads across a face edge.
		return axes.map((a) => persp(l.pos, a, (Math.PI / 4) * 1.04));
	}
	// Parallel: orthographic over the scene's bounding sphere.
	const eye: Vec3 = [c[0] - l.dir[0] * R * 2, c[1] - l.dir[1] * R * 2, c[2] - l.dir[2] * R * 2];
	const view = basisView(eye, l.dir, [0, 1, 0]);
	const near = R;
	const far = R * 3.05;
	const s = 1 / R;
	const P = [s, 0, 0, 0, 0, s, 0, 0, 0, 0, 2 / (far - near), -(far + near) / (far - near), 0, 0, 0, 1];
	return [{ vp: mat4Mul(P, view), texel: (2 * R) / size, persp: false }];
}

/** Unit-disc taps shaped by the iris (polygon with `sides`, rotated), rings of increasing radius. */
export function irisTaps(sides: number, rotation: number, count: number): number[] {
	const out: number[] = [];
	const rings = 6;
	for (let r = 1; r <= rings && out.length / 2 < count; r++) {
		const rad = r / rings;
		const n = Math.min(count - out.length / 2, Math.round(6 * r * 1.33));
		for (let k = 0; k < n; k++) {
			const a = (k / n) * Math.PI * 2 + r * 0.37;
			let s = 1;
			if (sides >= 3) {
				// Distance to the polygon edge in direction a (unit circumradius).
				const seg = (Math.PI * 2) / sides;
				const rel = ((((a - rotation) % seg) + seg) % seg) - seg / 2;
				s = Math.cos(seg / 2) / Math.cos(rel);
			}
			out.push(Math.cos(a) * rad * s, Math.sin(a) * rad * s);
		}
	}
	return out;
}

/** The shadow maps of the lights (texels per side `size`), and the light and tile tables the shader reads. */
export function shadowPlan(
	lights: readonly LightState[],
	pts: readonly Vec3[],
	size: number,
): { tiles: { vp: Matrix4 }[]; lightTexels: Float32Array; tileTexels: Float32Array } {
	const tiles: ReturnType<typeof shadowTiles> = [];
	const TYPE = { ambient: 0, parallel: 1, point: 2, spot: 3, environment: 0 } as const;
	const ld = new Float32Array(Math.max(1, lights.length) * LIGHT_TEXELS * 4);
	lights.forEach((l, i) => {
		const o = i * LIGHT_TEXELS * 4;
		let first = -1;
		if (l.castsShadows && l.type !== 'ambient') {
			const ts = shadowTiles(l, pts, size);
			if (tiles.length + ts.length <= ADVANCED_MAX_SHADOW_TILES) {
				first = tiles.length;
				tiles.push(...ts);
			}
		}
		ld.set([TYPE[l.type], l.falloff, first >= 0 ? 1 : 0, first], o);
		ld.set([l.pos[0], l.pos[1], l.pos[2], 0], o + 4);
		ld.set([l.dir[0], l.dir[1], l.dir[2], 0], o + 8);
		ld.set([l.color[0], l.color[1], l.color[2], 0], o + 12);
		ld.set([l.coneHalf, l.feather, l.radius, l.falloffDistance], o + 16);
		ld.set([l.shadowDarkness, l.shadowDiffusion, 0, 0], o + 20);
	});
	const td = new Float32Array(Math.max(1, tiles.length) * TILE_TEXELS * 4);
	tiles.forEach((t, k) => {
		td.set(colMajor(t.vp), k * 20);
		td.set([t.texel, t.persp ? 1 : 0, 0, 0], k * 20 + 16);
	});
	return { tiles, lightTexels: ld, tileTexels: td };
}

/** Near and far of the scene's clip matrix. */
export function clipRange(cam: CameraState, pts: readonly Vec3[]): [near: number, far: number] {
	let zmin = Number.POSITIVE_INFINITY;
	let zmax = Number.NEGATIVE_INFINITY;
	for (const p of pts) {
		const z = mat4Apply(cam.view, p)[2];
		zmin = Math.min(zmin, z);
		zmax = Math.max(zmax, z);
	}
	if (!Number.isFinite(zmin)) return [1, 10];
	if (cam.ortho) return [zmin - 10, zmax + 10];
	const near = Math.max(1, zmin * 0.9);
	return [near, Math.max(near * 2, zmax * 1.1)];
}

/** Points of a mesh in the world: enough of them for bounds and depths. */
export function worldPoints(world: Matrix4, mesh: Mesh): Vec3[] {
	const out: Vec3[] = [];
	const v = mesh.vertices;
	const step = Math.max(1, Math.floor(v.length / 9 / 64));
	for (let i = 0; i < v.length / 9; i += step)
		out.push(mat4Apply(world, [v[i * 9]!, v[i * 9 + 1]!, v[i * 9 + 2]!]));
	return out;
}

export function centreOf(pts: readonly Vec3[]): Vec3 {
	return pts.reduce(
		(a, p) => [a[0] + p[0] / pts.length, a[1] + p[1] / pts.length, a[2] + p[2] / pts.length] as Vec3,
		[0, 0, 0] as Vec3,
	);
}

/** Interleaved vertices (position, normal, uv, kind) of a model primitive. */
export function primitiveMesh(p: ParsedModel['primitives'][number]): Mesh {
	const n = p.positions.length / 3;
	const v = new Float32Array(n * 9);
	for (let i = 0; i < n; i++) {
		v.set(p.positions.subarray(i * 3, i * 3 + 3), i * 9);
		v.set(p.normals.subarray(i * 3, i * 3 + 3), i * 9 + 3);
		if (p.uvs) v.set(p.uvs.subarray(i * 2, i * 2 + 2), i * 9 + 6);
	}
	return { vertices: v, indices: p.indices, stride: 9 };
}

/** Where a picture has pixels: [x0, y0, x1, y1] inclusive, or null. `each` sees every drawn pixel. */
export function inkBounds(
	data: Uint8ClampedArray | Uint8Array,
	width: number,
	height: number,
	each?: (alpha: number, x: number, y: number) => void,
): [number, number, number, number] | null {
	let x0 = width;
	let y0 = height;
	let x1 = -1;
	let y1 = -1;
	let i = 3;
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++, i += 4) {
			const a = data[i]!;
			if (a === 0) continue;
			each?.(a, x, y);
			if (x < x0) x0 = x;
			if (x > x1) x1 = x;
			if (y < y0) y0 = y;
			if (y > y1) y1 = y;
		}
	return x1 >= x0 ? [x0, y0, x1, y1] : null;
}

/** The solid (layer px) of the alpha of a picture; `toLayer` maps its pixels to the layer. */
export function tracedSolid(
	data: Uint8ClampedArray | Uint8Array,
	width: number,
	[x0, y0, x1, y1]: readonly [number, number, number, number],
	toLayer: Mat3,
	g: SolidGeometry,
	outputScale: number,
): Mesh | null {
	const alpha = (x: number, y: number) => data[((y + y0) * width + (x + x0)) * 4 + 3]!;
	const place = (p: [number, number]): [number, number] => {
		const px = p[0] + x0;
		const py = p[1] + y0;
		const X = toLayer[0]! * px + toLayer[1]! * py + toLayer[2]!;
		const Y = toLayer[3]! * px + toLayer[4]! * py + toLayer[5]!;
		const W = toLayer[6]! * px + toLayer[7]! * py + toLayer[8]!;
		return [X / W, Y / W];
	};
	const shapes = shapesOfAlpha(x1 - x0 + 1, y1 - y0 + 1, alpha).map((s) => ({
		outer: s.outer.map(place),
		holes: s.holes.map((h) => h.map(place)),
	}));
	// Bevels, plates and extrusion are in layer px, as the outline now is.
	return shapes.length ? buildTitleSolid(shapes, g, outputScale) : null;
}

/** The layer's x and y axes in the world, unit length. */
export function layerAxes(w: Matrix4): [Vec3, Vec3] {
	const axis = (x: number, y: number, z: number): Vec3 => {
		const l = Math.hypot(x, y, z) || 1;
		return [x / l, y / l, z / l];
	};
	return [axis(w[0]!, w[4]!, w[8]!), axis(w[1]!, w[5]!, w[9]!)];
}

/**
 * Model units → layer px (row-major 4×4): the model fitted to half the frame height, its bounding-box centre at the
 * frame centre (z 0); glTF's y up / +z towards the viewer become y down / +z away.
 */
export function modelToLayer(
	bounds: { min: Vec3; max: Vec3 },
	frame: { width: number; height: number },
): number[] {
	const c: Vec3 = [
		(bounds.min[0] + bounds.max[0]) / 2,
		(bounds.min[1] + bounds.max[1]) / 2,
		(bounds.min[2] + bounds.max[2]) / 2,
	];
	const ext = Math.max(
		bounds.max[0] - bounds.min[0],
		bounds.max[1] - bounds.min[1],
		bounds.max[2] - bounds.min[2],
		1e-9,
	);
	const s = (0.5 * frame.height) / ext;
	return [
		s,
		0,
		0,
		frame.width / 2 - s * c[0],
		0,
		-s,
		0,
		frame.height / 2 + s * c[1],
		0,
		0,
		-s,
		s * c[2],
		0,
		0,
		0,
		1,
	];
}
