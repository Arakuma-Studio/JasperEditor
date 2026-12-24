// The floating-point half of Advanced 3D (spec 19 TL-075 to TL-077): the GLSL and the numbers of environment
// prefiltering, the tone-map-aware MSAA resolve, supersampling, glints, and the tone mapped composite over the backdrop;
// shared by the frame program and the WebGL2 renderer of compositions. Ported from Pachislop `src/engine/three/{tonemap,
// hdrResolve,resample,glint}.ts` (licenses/ported/pachislop-three-d.md), with three.js's PMREM replaced by our own GGX
// prefilter.
import {
	GLSL_COLOR,
	GLSL_HASH,
	GLSL_TL_ENV,
	GLSL_UV,
	resolveIncludes,
	type ToneMapping,
} from '@jasper/project';

const glsl = (chunks: Parameters<typeof resolveIncludes>[0]) =>
	resolveIncludes(chunks)
		.map((c) => c.source)
		.join('\n');

/**
 * The knee of the tone curves (Neutral's shoulder start) and the headroom of the resolve's shoulder: every sample is
 * written through it, so a hot edge averages what the tone map would show, and `EXPAND_FS` inverts it after the resolve
 * (Karis, "Tone mapping", 2013). Pachislop measured h = 0.75 against 4× supersampled renders.
 */
export const HDR_SHOULDER_GLSL = /* glsl */ `
const float HDR_KNEE = 0.76;
const float HDR_H = 0.75;
vec3 hdrCompress(vec3 premult, float a, float exposure) {
  float x = max(max(premult.r, premult.g), premult.b) / max(a, 1e-6) * exposure;
  if (x > HDR_KNEE) premult *= (HDR_KNEE + HDR_H * (x - HDR_KNEE) / (HDR_H + x - HDR_KNEE)) / x;
  return premult;
}
`;

export const EXPAND_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_src;
uniform float u_exposure;
out vec4 o;
${HDR_SHOULDER_GLSL}
void main() {
  vec4 c = texelFetch(u_src, ivec2(gl_FragCoord.xy), 0);
  float a = clamp(c.a, 0.0, 1.0);
  if (a <= 0.0 || u_exposure <= 0.0) { o = c; return; }
  float y = max(max(c.r, c.g), c.b) / a * u_exposure;
  if (y > HDR_KNEE) {
    float t = min((y - HDR_KNEE) / HDR_H, 1.0 - 1.0 / 4096.0);
    float x = HDR_KNEE + HDR_H * t / (1.0 - t);
    c.rgb *= x / y;
  }
  o = c;
}
`;

export const DOWNSAMPLE_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_src;
uniform int u_k;
uniform ivec2 u_axis;
out vec4 o;
float mitchell(float x) {
  x = abs(x);
  const float B = 1.0 / 3.0;
  const float C = 1.0 / 3.0;
  if (x < 1.0) return ((12.0 - 9.0 * B - 6.0 * C) * x * x * x + (-18.0 + 12.0 * B + 6.0 * C) * x * x + (6.0 - 2.0 * B)) / 6.0;
  if (x < 2.0) return ((-B - 6.0 * C) * x * x * x + (6.0 * B + 30.0 * C) * x * x + (-12.0 * B - 48.0 * C) * x + (8.0 * B + 24.0 * C)) / 6.0;
  return 0.0;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(u_src, 0);
  bool horizontal = u_axis.x == 1;
  float k = float(u_k);
  int last = (horizontal ? size.x : size.y) - 1;
  float c = (float(horizontal ? p.x : p.y) + 0.5) * k;
  ivec2 base = horizontal ? ivec2(0, p.y) : ivec2(p.x, 0);
  int j0 = int(floor(c - 2.0 * k));
  int j1 = int(ceil(c + 2.0 * k));
  vec4 s = vec4(0.0);
  float ws = 0.0;
  for (int j = j0; j <= j1; j++) {
    float w = mitchell((float(j) + 0.5 - c) / k);
    if (w == 0.0) continue;
    s += texelFetch(u_src, base + u_axis * clamp(j, 0, last), 0) * w;
    ws += w;
  }
  o = s / ws;
  o = vec4(max(o.rgb, vec3(0.0)), clamp(o.a, 0.0, 1.0));
}
`;

const TONEMAP_GLSL = /* glsl */ `
vec3 RRTAndODTFit(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}
vec3 acesFilmic(vec3 color) {
  const mat3 ACESInputMat = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777));
  const mat3 ACESOutputMat = mat3(
    vec3(1.60475, -0.10208, -0.00327),
    vec3(-0.53108, 1.10813, -0.07276),
    vec3(-0.07367, -0.00605, 1.07602));
  color /= 0.6;
  color = ACESInputMat * color;
  color = RRTAndODTFit(color);
  color = ACESOutputMat * color;
  return clamp(color, 0.0, 1.0);
}
const mat3 LINEAR_REC2020_TO_LINEAR_SRGB = mat3(
  vec3(1.6605, -0.1246, -0.0182),
  vec3(-0.5876, 1.1329, -0.1006),
  vec3(-0.0728, -0.0083, 1.1187));
const mat3 LINEAR_SRGB_TO_LINEAR_REC2020 = mat3(
  vec3(0.6274, 0.0691, 0.0164),
  vec3(0.3293, 0.9195, 0.0880),
  vec3(0.0433, 0.0113, 0.8956));
vec3 agxContrast(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 agx(vec3 color) {
  const mat3 AgXInsetMatrix = mat3(
    vec3(0.856627153315983, 0.137318972929847, 0.11189821299995),
    vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903),
    vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 AgXOutsetMatrix = mat3(
    vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826),
    vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294),
    vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  const float AgxMinEv = -12.47393;
  const float AgxMaxEv = 4.026069;
  color = LINEAR_SRGB_TO_LINEAR_REC2020 * color;
  color = AgXInsetMatrix * color;
  color = max(color, 1e-10);
  color = log2(color);
  color = (color - AgxMinEv) / (AgxMaxEv - AgxMinEv);
  color = clamp(color, 0.0, 1.0);
  color = agxContrast(color);
  color = AgXOutsetMatrix * color;
  color = pow(max(vec3(0.0), color), vec3(2.2));
  color = LINEAR_REC2020_TO_LINEAR_SRGB * color;
  return clamp(color, 0.0, 1.0);
}
vec3 neutral(vec3 color) {
  const float StartCompression = 0.8 - 0.04;
  const float Desaturation = 0.15;
  float x = min(color.r, min(color.g, color.b));
  float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  color -= offset;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < StartCompression) return color;
  float d = 1.0 - StartCompression;
  float newPeak = 1.0 - d * d / (peak + d - StartCompression);
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / (Desaturation * (peak - newPeak) + 1.0);
  return mix(color, vec3(newPeak), g);
}
// Hue-preserving: the shoulder compresses the brightest channel and every channel scales by the same factor, so the
// RGB ratios survive where ACES, AgX and Neutral pull saturated gold and red towards grey. Only light several times
// white blends to white, so highlights still read hot.
vec3 hueKeep(vec3 color) {
  const float Start = 0.8 - 0.04;
  const float HotFrom = 3.0;
  const float HotTo = 16.0;
  float x = min(color.r, min(color.g, color.b));
  color -= x < 0.08 ? x - 6.25 * x * x : 0.04;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < Start) return color;
  float d = 1.0 - Start;
  float newPeak = 1.0 - d * d / (peak + d - Start);
  color *= newPeak / peak;
  return mix(color, vec3(newPeak), smoothstep(HotFrom, HotTo, peak));
}
vec3 toneMap(vec3 col, int mode) {
  if (mode == 1) return acesFilmic(col);
  if (mode == 2) return agx(col);
  if (mode == 3) return neutral(col);
  if (mode == 4) return hueKeep(col);
  return clamp(col, 0.0, 1.0);
}
`;

export const TONE_MODE: Record<ToneMapping, number> = { none: 0, aces: 1, agx: 2, neutral: 3, hue: 4 };

/** `top`: every picture has row 0 at the top (frame program); else only the backdrop has. */
export const compositeFs = (top: boolean): string => /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_scene;
uniform sampler2D u_trans;
uniform sampler2D u_glint;
uniform sampler2D u_back;
uniform int u_hasTrans;
uniform int u_hasGlint;
uniform int u_hasBack;
uniform int u_mode;
uniform float u_exposure;
uniform int u_linearOut;
out vec4 o;
${glsl([GLSL_COLOR])}
${TONEMAP_GLSL}
void main() {
  vec2 st = v_ndc * 0.5 + 0.5;
  vec4 c = texture(u_scene, st);
  if (u_hasGlint == 1) {
    vec3 g = texture(u_glint, st).rgb;
    c.rgb += g;
    c.a += (1.0 - clamp(c.a, 0.0, 1.0)) * clamp(max(g.r, max(g.g, g.b)), 0.0, 1.0);
  }
  vec4 t = u_hasTrans == 1 ? texture(u_trans, st) : vec4(0.0);
  vec4 b = u_hasBack == 1 ? texture(u_back, ${top ? 'st' : 'vec2(st.x, 1.0 - st.y)'}) : vec4(0.0);
  float a = clamp(c.a, 0.0, 1.0);
  float cover = clamp(t.a, 0.0, 1.0 - a);
  // Where nothing is drawn the backdrop passes through untouched, to the last bit.
  if (a <= 1e-5 && cover <= 1e-5 && u_linearOut == 0) { o = b; return; }
  vec3 lit = vec3(0.0);
  if (a > 1e-5) lit = toneMap(max(c.rgb / a, vec3(0.0)) * u_exposure, u_mode) * a;
  float ba = clamp(b.a, 0.0, 1.0);
  vec3 bl = ba > 1e-5 ? fx_srgbToLinear(clamp(b.rgb / ba, 0.0, 1.0)) * ba : vec3(0.0);
  vec3 rgb = lit + t.rgb + bl * (1.0 - a - cover);
  // A transmitted backdrop keeps its own coverage: glass over nothing stays see-through.
  float oa = a + (1.0 - a) * ba;
  if (u_linearOut == 1) { o = vec4(rgb, oa); return; }
  vec3 s = oa > 1e-5 ? fx_linearToSrgb(clamp(rgb / oa, 0.0, 1.0)) * oa : vec3(0.0);
  o = vec4(s, oa);
}
`;

const LUMA_CLAMP = 64;
const KNEE = 4;
const STREAK_PEAK = 1.2;
const STREAK_TAIL = 0.02;
const MIP_SIGMA = 5;
const DETAIL_SIGMA = 3;
const MAX_LEVEL = 6;

export const BRIGHT_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_src;
uniform float u_threshold;
uniform float u_exposure;
uniform int u_factor;
out vec4 o;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy) * u_factor;
  ivec2 size = textureSize(u_src, 0);
  vec4 c = vec4(0.0);
  for (int y = 0; y < u_factor; y++)
    for (int x = 0; x < u_factor; x++) {
      ivec2 q = p + ivec2(x, y);
      if (all(lessThan(q, size))) c += texelFetch(u_src, q, 0);
    }
  c /= float(u_factor * u_factor);
  o = vec4(0.0, 0.0, 0.0, 1.0);
  if (c.a <= 1e-4) return;
  float l = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722)) / c.a * u_exposure;
  float e = min(l, ${LUMA_CLAMP.toFixed(1)}) - u_threshold;
  if (e <= 0.0) return;
  o.rgb = c.rgb * u_exposure * (e * e / (e + ${KNEE.toFixed(1)})) / max(l, 1e-4);
}
`;

// A 4 × 4 tent over the source: the taps sit between texels, so each samples a bilinear 2 × 2.
export const DOWN_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform vec2 u_texel;
out vec4 o;
void main() {
  vec2 uv = v_ndc * 0.5 + 0.5;
  vec3 s = texture(u_src, uv).rgb * 4.0;
  s += texture(u_src, uv + u_texel * vec2(-1.0, -1.0)).rgb;
  s += texture(u_src, uv + u_texel * vec2(1.0, -1.0)).rgb;
  s += texture(u_src, uv + u_texel * vec2(-1.0, 1.0)).rgb;
  s += texture(u_src, uv + u_texel * vec2(1.0, 1.0)).rgb;
  o = vec4(s / 8.0, 1.0);
}
`;

export const BLUR_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform vec2 u_step;
uniform float u_sigma;
uniform int u_radius;
out vec4 o;
void main() {
  vec2 uv = v_ndc * 0.5 + 0.5;
  vec3 s = vec3(0.0);
  float ws = 0.0;
  for (int i = -u_radius; i <= u_radius; i++) {
    float x = float(i);
    float w = exp(-0.5 * x * x / (u_sigma * u_sigma));
    s += texture(u_src, uv + u_step * x).rgb * w;
    ws += w;
  }
  o = vec4(s / ws, 1.0);
}
`;

export const HIGHPASS_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform sampler2D u_blurX;
uniform sampler2D u_blurY;
out vec4 o;
void main() {
  vec2 uv = v_ndc * 0.5 + 0.5;
  vec3 b = texture(u_src, uv).rgb;
  o = vec4(max(b - max(texture(u_blurX, uv).rgb, texture(u_blurY, uv).rgb), vec3(0.0)), 1.0);
}
`;

export const STREAK_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform vec2 u_step;
uniform float u_fall;
out vec4 o;
void main() {
  vec2 vuv = v_ndc * 0.5 + 0.5;
  vec3 s = vec3(0.0);
  float ws = 0.0;
  float w = 1.0;
  for (int i = 0; i < 4; i++) {
    vec2 uv = vuv - u_step * float(i);
    // Outside the frame there is no light: clamp-to-edge would smear the border.
    float inside = step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0);
    s += texture(u_src, uv).rgb * w * inside;
    ws += w;
    w *= u_fall;
  }
  o = vec4(s / ws, 1.0);
}
`;

export const ADD_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform vec3 u_gain;
out vec4 o;
void main() { o = vec4(texture(u_src, v_ndc * 0.5 + 0.5).rgb * u_gain, 0.0); }
`;

/** Levels of the prefiltered map and the roughness each holds; a lookup interpolates between them. */
export const ENV_ROUGHNESS = [0, 0.05, 0.12, 0.25, 0.4, 0.6, 0.8, 1] as const;
export const ENV_WIDTH = 2048;
export const ENV_HEIGHT = 1024;

const DIR_GLSL = /* glsl */ `
const float PI = 3.14159265;
vec3 dirOfUv(vec2 uv) {
  float lon = (uv.x - 0.5) * 2.0 * PI;
  float lat = (0.5 - uv.y) * PI;
  float c = cos(lat);
  return vec3(sin(lon) * c, -sin(lat), cos(lon) * c);
}
vec2 uvOfDir(vec3 d) {
  float lat = asin(clamp(-d.y, -1.0, 1.0));
  float lon = atan(d.x, d.z);
  return vec2(fract(0.5 + lon / (2.0 * PI)), 0.5 - lat / PI);
}
`;

export const ENV_PRESET_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform int u_preset;
out vec4 o;
${glsl([GLSL_HASH, GLSL_UV, GLSL_COLOR, GLSL_TL_ENV])}
${DIR_GLSL.replace('const float PI = 3.14159265;', 'const float PI = FX_PI;')}
void main() {
  vec3 d = dirOfUv(vec2(v_ndc.x * 0.5 + 0.5, v_ndc.y * 0.5 + 0.5));
  // The chunk's z points at the viewer, ours away from it.
  o = vec4(min(tl_env(u_preset, vec3(d.x, d.y, -d.z), 0.0, 0.0), vec3(60000.0)), 1.0);
}
`;

export const ENV_COPY_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform float u_lod;
uniform int u_srgb;
out vec4 o;
${glsl([GLSL_COLOR])}
void main() {
  vec2 uv = v_ndc * 0.5 + 0.5;
  vec3 c = textureLod(u_src, uv, u_lod).rgb;
  o = vec4(u_srgb == 1 ? fx_srgbToLinear(c) : c, 1.0);
}
`;

// GGX importance sampling (Karis, "Real Shading in Unreal Engine 4", 2013) with Hammersley points: deterministic, and
// the source mip of each sample is chosen by its solid angle (Křivánek and Colbert, 2008) so few samples stay smooth.
export const ENV_PREFILTER_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform float u_rough;
uniform int u_samples;
uniform float u_srcTexels;
out vec4 o;
${DIR_GLSL}
float radicalInverse(uint b) {
  b = (b << 16u) | (b >> 16u);
  b = ((b & 0x55555555u) << 1u) | ((b & 0xAAAAAAAAu) >> 1u);
  b = ((b & 0x33333333u) << 2u) | ((b & 0xCCCCCCCCu) >> 2u);
  b = ((b & 0x0F0F0F0Fu) << 4u) | ((b & 0xF0F0F0F0u) >> 4u);
  b = ((b & 0x00FF00FFu) << 8u) | ((b & 0xFF00FF00u) >> 8u);
  return float(b) * 2.3283064365386963e-10;
}
void main() {
  vec3 N = dirOfUv(vec2(v_ndc.x * 0.5 + 0.5, v_ndc.y * 0.5 + 0.5));
  vec3 up = abs(N.y) < 0.999 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 T = normalize(cross(up, N));
  vec3 B = cross(N, T);
  float a = u_rough * u_rough;
  float a2 = a * a;
  vec3 sum = vec3(0.0);
  float ws = 0.0;
  for (int i = 0; i < u_samples; i++) {
    vec2 xi = vec2(float(i) / float(u_samples), radicalInverse(uint(i)));
    float phi = 2.0 * PI * xi.x;
    float cosH = sqrt((1.0 - xi.y) / (1.0 + (a2 - 1.0) * xi.y));
    float sinH = sqrt(max(0.0, 1.0 - cosH * cosH));
    vec3 H = T * (cos(phi) * sinH) + B * (sin(phi) * sinH) + N * cosH;
    vec3 L = reflect(-N, H);
    float nl = dot(N, L);
    if (nl <= 0.0) continue;
    float d = cosH * cosH * (a2 - 1.0) + 1.0;
    float D = a2 / (PI * d * d);
    float pdf = max(D / 4.0, 1e-5);
    float saSample = 1.0 / (float(u_samples) * pdf);
    float saTexel = 4.0 * PI / u_srcTexels;
    float lod = 0.5 * log2(max(saSample / saTexel, 1.0)) + 0.5;
    sum += textureLod(u_src, uvOfDir(L), lod).rgb * nl;
    ws += nl;
  }
  o = vec4(sum / max(ws, 1e-4), 1.0);
}
`;

// The cosine convolution of the environment: the mean radiance over the hemisphere around N (Lambert's E / π).
export const ENV_IRRADIANCE_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 v_ndc;
uniform sampler2D u_src;
uniform float u_lod;
out vec4 o;
${DIR_GLSL}
void main() {
  vec3 N = dirOfUv(vec2(v_ndc.x * 0.5 + 0.5, v_ndc.y * 0.5 + 0.5));
  vec3 up = abs(N.y) < 0.999 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 T = normalize(cross(up, N));
  vec3 B = cross(N, T);
  vec3 sum = vec3(0.0);
  const int M = 12;
  const int K = 24;
  for (int j = 0; j < M; j++) {
    float u = (float(j) + 0.5) / float(M);
    float cosT = sqrt(1.0 - u);
    float sinT = sqrt(u);
    for (int i = 0; i < K; i++) {
      float phi = 2.0 * PI * (float(i) + 0.5) / float(K);
      vec3 L = T * (cos(phi) * sinT) + B * (sin(phi) * sinT) + N * cosT;
      sum += textureLod(u_src, uvOfDir(L), u_lod).rgb;
    }
  }
  o = vec4(sum / float(M * K), 1.0);
}
`;

/** Importance samples of a prefiltered level. */
export const envSamples = (level: number): number => (level <= 3 ? 48 : 96);
export const ENV_IRRADIANCE_SIZE = { width: 64, height: 32 } as const;

/** The levels in one texture, for a program that cannot write mip levels: [x, y, width, height], with a texel around. */
export const ENV_ATLAS = (() => {
	let x = 1;
	const levels = ENV_ROUGHNESS.map((_, l): [number, number, number, number] => {
		const w = ENV_WIDTH >> l;
		const h = ENV_HEIGHT >> l;
		if (l === 0) return [1, 1, w, h];
		const at = x;
		x += w + 2;
		return [at, ENV_HEIGHT + 3, w, h];
	});
	return { width: ENV_WIDTH + 2 * ENV_ROUGHNESS.length, height: ENV_HEIGHT + ENV_HEIGHT / 2 + 4, levels };
})();

export type GlintParams = {
	threshold: number;
	intensity: number;
	/** Bloom radius, output px. */
	radiusPx: number;
	rays: number;
	/** Ray length, output px. */
	lengthPx: number;
	/** Feature size that still counts as a point, output px. */
	detailPx: number;
	/** Output px per sequence px. */
	pxScale: number;
	/** Radians, counter-clockwise. */
	angle: number;
	/** Linear. */
	tint: [number, number, number];
	exposure: number;
};

/** Levels, blurs and streaks of a glint. A level is the output reduced `2 ** level` times. */
export function glintPlan(p: GlintParams) {
	const base = Math.max(0, Math.round(Math.log2(Math.max(1, p.pxScale))));
	const grid = 2 ** base;
	const levelFor = (sigma: number, min: number) =>
		base + Math.min(MAX_LEVEL, Math.max(0, Math.floor(Math.log2(Math.max(sigma / min, 1)))));
	const radius = Math.max(0, p.radiusPx) / grid;
	const detail = Math.max(1, p.detailPx / grid);
	const rays = Math.round(p.rays);
	const level = levelFor(detail, DETAIL_SIGMA);
	const len = p.lengthPx / 2 ** level;
	const bloom = (
		radius > 0
			? ([
					[radius * 0.3, 0.4],
					[radius, 0.3],
				] as const)
			: []
	).map(([s, gain]) => {
		const at = levelFor(s, MIP_SIGMA / 2);
		return { sigma: s / 2 ** (at - base), gain, level: at };
	});
	const sigma = detail / 2 ** (level - base);
	const fall = STREAK_TAIL ** (1 / len);
	const passes = Math.max(1, Math.ceil(Math.log(len + 1) / Math.log(4)));
	let kernelSum = 1;
	for (let i = 0; i < passes; i++) {
		const f = fall ** (4 ** i);
		kernelSum *= 1 + f + f * f + f * f * f;
	}
	const streaks =
		rays > 0 && len > 1
			? { level, sigma, rays, passes, fall, gain: (STREAK_PEAK * kernelSum) / Math.max(1, sigma) }
			: null;
	return {
		base,
		bloom,
		streaks,
		deepest: Math.max(base, ...bloom.map((b) => b.level), streaks?.level ?? base),
	};
}
