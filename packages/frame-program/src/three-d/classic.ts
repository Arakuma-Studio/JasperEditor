// three-d: the Classic 3D renderer's shaders and data tables (WebGL2 preview and frame programs run the same ones). The
// algorithm is the CPU reference `compositeClassicCPU` of @jasper/project; the passes are listed in
// compositions/src/three-d/gl.ts and build/classic3d.ts.
import {
	blendModeIndex,
	type ClassicPlane,
	dofLevels,
	GLSL_LAYER_BLEND,
	type Iris,
	kernelSpans,
	type LightState,
	pictureScale,
} from '@jasper/project';

/** Per-pixel fragment limit of the composite (layers beyond it at one pixel are left out, as in EffectCraft). */
export const MAX_FRAGS = 32;

/** Texels of a plane (a row of `u_planes`) and of a light (a row of `u_lights`). */
export const PLANE_TEXELS = 20;

export const LIGHT_TEXELS = 6;

/** Texels per row of the depth of field span table. */
export const SPAN_ROW = 1024;

/** `topDown`: row 0 of the target is the top of the picture (frame programs), not the bottom (a browser canvas). */
export const classicCompositeFs = (topDown: boolean) => `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_atlas;
uniform sampler2D u_backdrop;
uniform sampler2D u_planes;
uniform sampler2D u_lights;
uniform int u_planeCount;
uniform int u_lightCount;
uniform int u_hasBackdrop;
uniform vec2 u_size;
uniform vec3 u_eye;
uniform vec3 u_fwd;
uniform int u_ortho;
out vec4 fragColor;
${GLSL_LAYER_BLEND.source}
const int MAX_FRAGS = ${MAX_FRAGS};
const float NEAR3 = 1.0;
vec4 P(int i, int k) { return texelFetch(u_planes, ivec2(k, i), 0); }
vec4 L(int i, int k) { return texelFetch(u_lights, ivec2(k, i), 0); }

vec4 atlasGet(vec4 rect, int x, int y) {
  if (x < 0 || y < 0 || x >= int(rect.z) || y >= int(rect.w)) return vec4(0.0);
  return texelFetch(u_atlas, ivec2(int(rect.x) + x, int(rect.y) + y), 0);
}
// Bilinear sample of plane i at layer (u, v), transparent outside its picture (= samplePicture).
vec4 texel(int i, float u, float v) {
  vec4 a = P(i, 6);
  vec4 b = P(i, 7);
  vec4 rect = P(i, 8);
  vec4 c = P(i, 19);
  float w = c.y * u + c.z * v + c.w;
  float x = (a.x * u + a.y * v + a.z) / w;
  float y = (b.x * u + b.y * v + b.z) / w;
  float fx = x - 0.5;
  float fy = y - 0.5;
  float x0 = floor(fx);
  float y0 = floor(fy);
  int xi = int(x0);
  int yi = int(y0);
  float tx = fx - x0;
  float ty = fy - y0;
  vec4 p00 = atlasGet(rect, xi, yi);
  vec4 p10 = atlasGet(rect, xi + 1, yi);
  vec4 p01 = atlasGet(rect, xi, yi + 1);
  vec4 p11 = atlasGet(rect, xi + 1, yi + 1);
  vec4 top = p00 + (p10 - p00) * tx;
  vec4 bot = p01 + (p11 - p01) * tx;
  return top + (bot - top) * ty;
}
vec3 affine(vec4 r0, vec4 r1, vec4 r2, vec3 p) {
  return vec3(dot(r0.xyz, p) + r0.w, dot(r1.xyz, p) + r1.w, dot(r2.xyz, p) + r2.w);
}
// (u, v, depth, ok)
vec4 unproject(int i, float sx, float sy) {
  vec4 h0 = P(i, 0);
  vec4 h1 = P(i, 1);
  vec4 h2 = P(i, 2);
  bool ortho = u_ortho == 1;
  float qz = h2.x * sx + h2.y * sy + h2.z;
  if ((!ortho && qz <= 0.0) || qz == 0.0) return vec4(0.0);
  float u = (h0.x * sx + h0.y * sy + h0.z) / qz;
  float v = (h1.x * sx + h1.y * sy + h1.z) / qz;
  vec4 d = P(i, 3);
  float z = d.x * u + d.y * v + d.z;
  if (!ortho && z < NEAR3) return vec4(0.0);
  return vec4(u, v, z, 1.0);
}
// (unit vector to the light, distance; -1 = infinite)
vec4 toLight(int l, vec3 p) {
  vec4 t = L(l, 0);
  if (int(t.x) == 1) return vec4(-L(l, 2).xyz, -1.0);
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
vec3 occlusion(int c, vec3 p, int l) {
  vec4 lt = L(l, 0);
  bool parallel = int(lt.x) == 1;
  vec3 dir = L(l, 2).xyz;
  vec3 target = parallel ? p - dir * 1.0e6 : L(l, 1).xyz;
  vec4 w0 = P(c, 12);
  vec4 w1 = P(c, 13);
  vec4 w2 = P(c, 14);
  vec3 a = affine(w0, w1, w2, p);
  vec3 b = affine(w0, w1, w2, target);
  if (a.z == b.z || sign(a.z) == sign(b.z)) return vec3(1.0);
  float t = a.z / (a.z - b.z);
  if (t <= 1e-6 || t >= 1.0 - 1e-9) return vec3(1.0);
  vec2 hit = a.xy + (b.xy - a.xy) * t;
  float seg = length(target - p);
  float dPc = seg * t;
  float dCl = parallel ? 1000.0 : max(seg * (1.0 - t), 1.0);
  float r = L(l, 5).y * min(dPc / dCl, 4.0);
  vec4 bd = P(c, 5);
  if (hit.x < bd.x - r || hit.y < bd.y - r || hit.x > bd.z + r || hit.y > bd.w + r) return vec3(1.0);
  float s = P(c, 7).w;
  vec4 px = vec4(0.0);
  if (r * s < 0.5) px = texel(c, hit.x, hit.y);
  else {
    for (int j = -1; j <= 1; j++)
      for (int i = -1; i <= 1; i++)
        px += texel(c, hit.x + float(i) * r * 0.66, hit.y + float(j) * r * 0.66) / 9.0;
  }
  float alpha = clamp(px.a * P(c, 3).w, 0.0, 1.0);
  if (alpha <= 0.0) return vec3(1.0);
  float tr = P(c, 17).x;
  float dark = L(l, 5).x;
  vec3 straight = px.a > 0.0 ? clamp(px.rgb / px.a, 0.0, 1.0) : vec3(0.0);
  vec3 pass = (1.0 - alpha) + alpha * tr * straight;
  return 1.0 - dark * (1.0 - pass);
}
vec4 shade(int it, float u, float v, vec4 t) {
  vec4 m2 = P(it, 17);
  int acceptsShadows = int(m2.z);
  if (u_lightCount == 0 || m2.w < 0.5) return acceptsShadows == 2 ? vec4(0.0) : t;
  float a = t.a;
  vec3 rgb = t.rgb / a;
  vec3 p = affine(P(it, 9), P(it, 10), P(it, 11), vec3(u, v, 0.0));
  vec3 view = u_ortho == 1 ? -u_fwd : normalize(u_eye - p);
  vec4 nm = P(it, 15);
  vec3 n = nm.xyz;
  if (dot(n, view) < 0.0) n = -n;
  vec4 m1 = P(it, 16);
  float metal = nm.w;
  float transmission = m2.x;
  float specular = m1.z;
  float ex = m1.w;
  vec3 amb = vec3(0.0);
  vec3 diff = vec3(0.0);
  vec3 spec = vec3(0.0);
  float shadowAmt = 0.0;
  for (int l = 0; l < u_lightCount; l++) {
    vec4 lt = L(l, 0);
    vec3 color = L(l, 3).xyz;
    if (int(lt.x) == 0) { amb += color; continue; }
    float k = attenuation(l, p);
    if (k <= 0.0) continue;
    vec3 lv = toLight(l, p).xyz;
    float ndl = dot(n, lv);
    bool front = ndl > 0.0;
    float lambert = front ? ndl : -ndl * transmission;
    if (lambert <= 0.0) continue;
    vec3 sh = vec3(1.0);
    if (lt.z > 0.5 && acceptsShadows != 0) {
      for (int c = 0; c < u_planeCount; c++) {
        // A plane never shadows itself (nor the other planes of its layer: per-character planes share the order).
        if (c == it || P(c, 17).y < 0.5 || P(c, 18).w == P(it, 18).w) continue;
        sh *= occlusion(c, p, l);
      }
    }
    shadowAmt = max(shadowAmt, 1.0 - (sh.x + sh.y + sh.z) / 3.0);
    diff += color * (lambert * k) * sh;
    if (front && specular > 0.0) {
      vec3 hv = normalize(lv + view);
      float s = pow(max(dot(n, hv), 0.0), ex) * k;
      vec3 tint = vec3(1.0) + (rgb - vec3(1.0)) * metal;
      spec += color * s * sh * tint;
    }
  }
  if (acceptsShadows == 2) return vec4(0.0, 0.0, 0.0, a * shadowAmt);
  return vec4((rgb * (m1.x * amb + m1.y * diff) + specular * spec) * a, a);
}
bool before(float za, float oa, float zb, float ob) {
  float tol = 1e-5 * max(max(abs(za), abs(zb)), 1.0);
  if (abs(za - zb) <= tol) return oa < ob;
  return za > zb;
}
void main() {
  float fx = floor(gl_FragCoord.x);
  float fy = floor(${topDown ? 'gl_FragCoord.y' : 'u_size.y - gl_FragCoord.y'});
  float sx = fx + 0.5;
  float sy = fy + 0.5;
  vec4 d = u_hasBackdrop == 1 ? texelFetch(u_backdrop, ivec2(int(fx), int(fy)), 0) : vec4(0.0);
  float fz[MAX_FRAGS];
  float fo[MAX_FRAGS];
  int fi[MAX_FRAGS];
  vec4 fp[MAX_FRAGS];
  int nf = 0;
  for (int i = 0; i < u_planeCount; i++) {
    vec4 bbox = P(i, 4);
    if (P(i, 19).x < 0.5) continue;
    if (fx < bbox.x || fx >= bbox.z || fy < bbox.y || fy >= bbox.w) continue;
    vec4 q = unproject(i, sx, sy);
    if (q.w == 0.0) continue;
    vec4 t = texel(i, q.x, q.y);
    if (t.a <= 1e-6) continue;
    vec4 px = shade(i, q.x, q.y, t);
    if (!(px.a > 0.0 || px.r != 0.0 || px.g != 0.0 || px.b != 0.0) || nf >= MAX_FRAGS) continue;
    float order = P(i, 18).w;
    int j = nf;
    while (j > 0 && before(q.z, order, fz[j - 1], fo[j - 1])) {
      fz[j] = fz[j - 1];
      fo[j] = fo[j - 1];
      fi[j] = fi[j - 1];
      fp[j] = fp[j - 1];
      j--;
    }
    fz[j] = q.z;
    fo[j] = order;
    fi[j] = i;
    fp[j] = px;
    nf++;
  }
  for (int k = 0; k < nf; k++) {
    int i = fi[k];
    vec4 s = fp[k] * P(i, 3).w;
    vec4 md = P(i, 18);
    int mode = int(md.x);
    float noise = 0.5;
    if (mode == FX_LAYER_DISSOLVE) {
      uint seed = (uint(md.y) << 16u) | uint(md.z);
      noise = fx_blendNoise(uvec2(uint(fx), uint(fy)), seed);
    }
    d = fx_layerBlend(mode, d, s, noise);
  }
  fragColor = fx_clampPremul(d);
}
`;

export const CLASSIC_DOF_INIT_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_atlas;
uniform vec4 u_rect;
uniform vec3 u_highlight; // gain, threshold, saturation
out vec4 fragColor;
float lum709(vec3 c) { return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b; }
void main() {
  int x = int(gl_FragCoord.x) - 1;
  int y = int(gl_FragCoord.y);
  if (x < 0 || x >= int(u_rect.z)) { fragColor = vec4(0.0); return; }
  vec4 p = texelFetch(u_atlas, ivec2(int(u_rect.x) + x, int(u_rect.y) + y), 0);
  float gain = u_highlight.x;
  if (gain > 0.0 && p.a > 0.0) {
    vec3 c = p.rgb / p.a;
    float l = lum709(c);
    float thr = clamp(u_highlight.y, 0.0, 1.0);
    if (!(l < thr || (thr >= 1.0 && l < 1.0))) {
      float over = thr < 1.0 ? clamp((l - thr) / (1.0 - thr), 0.0, 1.0) : 1.0;
      float k = 1.0 + gain * 4.0 * max(over, 0.25);
      float sat = 1.0 + u_highlight.z;
      p = vec4(max(vec3(l) + (c - vec3(l)) * sat, 0.0) * k * p.a, p.a);
    }
  }
  fragColor = p;
}
`;

export const CLASSIC_COPY_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_src;
out vec4 fragColor;
void main() { fragColor = texelFetch(u_src, ivec2(gl_FragCoord.xy), 0); }
`;

export const CLASSIC_DOF_SCAN_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_prev;
uniform int u_step;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 v = texelFetch(u_prev, p, 0);
  if (p.x >= u_step) v += texelFetch(u_prev, ivec2(p.x - u_step, p.y), 0);
  fragColor = v;
}
`;

export const CLASSIC_DOF_GATHER_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_prefix;
uniform sampler2D u_spans;
uniform vec2 u_origin;      // region origin in the target
uniform vec2 u_regionSize;  // padded picture size
uniform vec3 u_zPlane;
uniform float u_k;          // radius = coc(z)·z·k
uniform vec3 u_dof;         // aperture, focus, blur level
uniform float u_maxRadius;
uniform int u_levelCount;
uniform float u_levels[8];
uniform int u_spanCount[8];
uniform float u_norm[8];
uniform int u_rowsPerLevel;
out vec4 fragColor;
const int SPAN_ROW = ${SPAN_ROW};
vec4 prefixAt(int y, float t) {
  float n = u_regionSize.x;
  if (t <= 0.0) return vec4(0.0);
  if (t >= n) return texelFetch(u_prefix, ivec2(int(n), y), 0);
  float i = floor(t);
  float f = t - i;
  vec4 a = texelFetch(u_prefix, ivec2(int(i), y), 0);
  vec4 b = texelFetch(u_prefix, ivec2(int(i) + 1, y), 0);
  return a + (b - a) * f;
}
vec4 gather(int level, float x, float y) {
  vec4 acc = vec4(0.0);
  int n = u_spanCount[level];
  for (int s = 0; s < n; s++) {
    vec4 sp = texelFetch(u_spans, ivec2(s % SPAN_ROW, level * u_rowsPerLevel + s / SPAN_ROW), 0);
    int sy = int(y) + int(sp.x);
    if (sy < 0 || sy >= int(u_regionSize.y)) continue;
    acc += (prefixAt(sy, x + sp.z + 0.5) - prefixAt(sy, x + sp.y + 0.5)) * sp.w;
  }
  return acc / u_norm[level];
}
float radiusAt(float px, float py) {
  float z = u_zPlane.x + u_zPlane.y * px + u_zPlane.z * py;
  if (z <= 1.0 || u_dof.y <= 0.0) return 0.0;
  float coc = u_dof.x * abs(z - u_dof.y) / z * u_dof.z;
  return min(u_maxRadius, coc * z * u_k);
}
void main() {
  float x = floor(gl_FragCoord.x - u_origin.x);
  float y = floor(gl_FragCoord.y - u_origin.y);
  if (u_levelCount == 1) { fragColor = gather(0, x, y); return; }
  float r = radiusAt(x + 0.5, y + 0.5);
  float lo = u_levels[0];
  float hi = u_levels[u_levelCount - 1];
  float n1 = float(u_levelCount - 1);
  float f = clamp((r - lo) / (hi - lo) * n1, 0.0, n1);
  int k = min(u_levelCount - 2, int(floor(f)));
  float t = f - float(k);
  vec4 a = gather(k, x, y);
  vec4 b = gather(k + 1, x, y);
  fragColor = a + (b - a) * t;
}
`;

export type AtlasSlot = { x: number; y: number; w: number; h: number };

/** Shelf packing of rectangles (tallest first); null when it does not fit `max`×`max`. */
export function packAtlas(
	sizes: { w: number; h: number }[],
	max: number,
): { slots: AtlasSlot[]; width: number; height: number } | null {
	const order = sizes.map((_s, i) => i).sort((a, b) => sizes[b]!.h - sizes[a]!.h);
	const area = sizes.reduce((s, x) => s + x.w * x.h, 0);
	const widest = sizes.reduce((m, x) => Math.max(m, x.w), 1);
	const width = Math.min(max, Math.max(widest, Math.ceil(Math.sqrt(area) * 1.2)));
	if (widest > max) return null;
	const slots: AtlasSlot[] = new Array(sizes.length);
	let x = 0;
	let y = 0;
	let shelf = 0;
	for (const i of order) {
		const s = sizes[i]!;
		if (x + s.w > width) {
			y += shelf;
			x = 0;
			shelf = 0;
		}
		slots[i] = { x, y, w: s.w, h: s.h };
		x += s.w;
		shelf = Math.max(shelf, s.h);
	}
	const height = Math.max(1, y + shelf);
	return height > max ? null : { slots, width, height };
}

/** The rows of `u_planes`. */
export function classicPlaneTexels(
	planes: readonly ClassicPlane[],
	slots: readonly AtlasSlot[],
): Float32Array {
	const pd = new Float32Array(Math.max(1, planes.length) * PLANE_TEXELS * 4);
	planes.forEach((p, i) => {
		const s = slots[i]!;
		const o = i * PLANE_TEXELS * 4;
		const put = (k: number, a: number, b: number, c: number, d: number) => pd.set([a, b, c, d], o + k * 4);
		const hv = p.hinv;
		put(0, hv[0], hv[1], hv[2], 0);
		put(1, hv[3], hv[4], hv[5], 0);
		put(2, hv[6], hv[7], hv[8], 0);
		put(3, p.depth[0], p.depth[1], p.depth[2], p.opacity);
		put(4, p.bbox[0], p.bbox[1], p.bbox[2], p.bbox[3]);
		put(5, p.bounds[0], p.bounds[1], p.bounds[2], p.bounds[3]);
		const m = p.layerToPicture;
		const sc = pictureScale(m);
		put(6, m[0], m[1], m[2], 0);
		put(7, m[3], m[4], m[5], sc);
		put(8, s.x, s.y, s.w, s.h);
		const w = p.world;
		put(9, w[0]!, w[1]!, w[2]!, w[3]!);
		put(10, w[4]!, w[5]!, w[6]!, w[7]!);
		put(11, w[8]!, w[9]!, w[10]!, w[11]!);
		const v = p.winv;
		put(12, v[0]!, v[1]!, v[2]!, v[3]!);
		put(13, v[4]!, v[5]!, v[6]!, v[7]!);
		put(14, v[8]!, v[9]!, v[10]!, v[11]!);
		const mt = p.material;
		put(15, p.normal[0], p.normal[1], p.normal[2], mt.metal);
		put(16, mt.ambient, mt.diffuse, mt.specular, Math.max(1, 256 ** mt.shininess));
		put(17, mt.lightTransmission, mt.castsShadows, mt.acceptsShadows, mt.acceptsLights ? 1 : 0);
		const seed = p.seed >>> 0;
		put(18, blendModeIndex(p.mode), seed >>> 16, seed & 0xffff, p.order);
		put(19, p.draw ? 1 : 0, m[6], m[7], m[8]);
	});
	return pd;
}

/** The rows of `u_lights`. */
export function classicLightTexels(lights: readonly LightState[]): Float32Array {
	const ld = new Float32Array(Math.max(1, lights.length) * LIGHT_TEXELS * 4);
	const TYPE = { ambient: 0, parallel: 1, point: 2, spot: 3, environment: 0 } as const;
	lights.forEach((l, i) => {
		const o = i * LIGHT_TEXELS * 4;
		ld.set([TYPE[l.type], l.falloff, l.castsShadows ? 1 : 0, 0], o);
		ld.set([l.pos[0], l.pos[1], l.pos[2], 0], o + 4);
		ld.set([l.dir[0], l.dir[1], l.dir[2], 0], o + 8);
		ld.set([l.color[0], l.color[1], l.color[2], 0], o + 12);
		ld.set([l.coneHalf, l.feather, l.radius, l.falloffDistance], o + 16);
		ld.set([l.shadowDarkness, l.shadowDiffusion, 0, 0], o + 20);
	});
	return ld;
}

/** The span kernels of a plane's depth of field at its blur levels (null: the plane stays sharp). */
export function classicDofKernels(
	plane: Pick<ClassicPlane, 'dof' | 'width' | 'height'>,
	iris: Iris,
): {
	levels: number[];
	texels: Float32Array;
	rowsPerLevel: number;
	counts: Int32Array;
	norms: Float32Array;
} | null {
	const levels = dofLevels(plane);
	if (!levels) return null;
	const kernels = levels.map((r) => kernelSpans(iris, r));
	// A level without a kernel (radius < 0.3 px) copies the pixel: one unit span.
	const spanLists = kernels.map((k) =>
		k ? k.kernels.flatMap((kk) => kk.spans.map((s) => [s[0], s[1], s[2], kk.weight])) : [[0, -0.5, 0.5, 1]],
	);
	const maxSpans = Math.max(1, ...spanLists.map((l) => l.length));
	const rowsPerLevel = Math.ceil(maxSpans / SPAN_ROW);
	const texels = new Float32Array(SPAN_ROW * rowsPerLevel * levels.length * 4);
	spanLists.forEach((list, li) => {
		list.forEach((s, si) => {
			const x = si % SPAN_ROW;
			const y = li * rowsPerLevel + Math.floor(si / SPAN_ROW);
			texels.set(s, (y * SPAN_ROW + x) * 4);
		});
	});
	const counts = new Int32Array(8);
	const norms = new Float32Array(8).fill(1);
	kernels.forEach((k, i) => {
		counts[i] = spanLists[i]!.length;
		norms[i] = k ? k.norm : 1;
	});
	return { levels, texels, rowsPerLevel, counts, norms };
}
