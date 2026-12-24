// Time Interpolation as GPU passes: Frame Blending, and Optical Flow with the algorithm of the CPU reference
// (`@jasper/project` time-remap/flow.ts). `topDown`: where row 0 of the TARGET is: false = the bottom of the picture (a
// browser canvas), true = its top (frame programs). Textures always have the picture's top in row 0.
import {
	FLOW_CHOICE_SHARPNESS,
	FLOW_CONSISTENCY_BASE,
	FLOW_CONSISTENCY_SLOPE,
	FLOW_DELTA,
	FLOW_PHOTO_WEIGHT,
	FLOW_SLOW_BIAS,
} from '@jasper/project';

const HEAD = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

export const FLOW_LUMA_FS = `${HEAD}
uniform sampler2D uA;
uniform sampler2D uB;
uniform ivec2 uSrc;
uniform int uK;
out vec4 o;
float L(vec4 p) { return 0.2126 * p.r + 0.7152 * p.g + 0.0722 * p.b + 0.25 * p.a; }
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  float sa = 0.0, sb = 0.0;
  for (int j = 0; j < 16; j++) {
    if (j >= uK) break;
    int yy = min(uSrc.y - 1, q.y * uK + j);
    for (int i = 0; i < 16; i++) {
      if (i >= uK) break;
      int xx = min(uSrc.x - 1, q.x * uK + i);
      sa += L(texelFetch(uA, ivec2(xx, yy), 0));
      sb += L(texelFetch(uB, ivec2(xx, yy), 0));
    }
  }
  float inv = 1.0 / float(uK * uK);
  o = vec4(sa * inv, sb * inv, 0.0, 1.0);
}`;

export const FLOW_HALF_FS = `${HEAD}
uniform sampler2D uP;
uniform ivec2 uSize;
out vec4 o;
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  int x0 = min(uSize.x - 1, q.x * 2), x1 = min(uSize.x - 1, q.x * 2 + 1);
  int y0 = min(uSize.y - 1, q.y * 2), y1 = min(uSize.y - 1, q.y * 2 + 1);
  o = (texelFetch(uP, ivec2(x0, y0), 0) + texelFetch(uP, ivec2(x1, y0), 0)
     + texelFetch(uP, ivec2(x0, y1), 0) + texelFetch(uP, ivec2(x1, y1), 0)) * 0.25;
}`;

/** Sum of absolute differences of a block (`sad` is a built-in function of native NVIDIA compilers); `dir` 0 = A→B (r = A, g = B), 1 = B→A. */
const SAD = /* glsl */ `
uniform sampler2D uLevel;
uniform ivec2 uLevelSize;
float blockDiff(int dir, int bx, int by, int bs, int dx, int dy) {
  float s = 0.0;
  for (int y = 0; y < 16; y++) {
    if (y >= bs) break;
    int ya = clamp(by + y, 0, uLevelSize.y - 1);
    int yb = clamp(by + y + dy, 0, uLevelSize.y - 1);
    for (int x = 0; x < 16; x++) {
      if (x >= bs) break;
      int xa = clamp(bx + x, 0, uLevelSize.x - 1);
      int xb = clamp(bx + x + dx, 0, uLevelSize.x - 1);
      vec2 pa = texelFetch(uLevel, ivec2(xa, ya), 0).rg;
      vec2 pb = texelFetch(uLevel, ivec2(xb, yb), 0).rg;
      float a = dir == 0 ? pa.r : pa.g;
      float b = dir == 0 ? pb.g : pb.r;
      s += abs(a - b);
    }
  }
  return s;
}`;

export const FLOW_MATCH_FS = `${HEAD}
${SAD}
uniform sampler2D uPrev;
uniform ivec2 uGrid;
uniform int uK;
uniform int uLbs;
uniform int uR;
uniform int uTop;
uniform int uBs;
out vec4 o;
ivec2 search(int dir, int c, int rr) {
  int bx = (c * uBs) / uK;
  int by = (rr * uBs) / uK;
  ivec2 seeds[6];
  int n = 0;
  seeds[n++] = ivec2(0);
  if (uTop == 0) {
    ivec2 nb[5] = ivec2[5](ivec2(0, 0), ivec2(-1, 0), ivec2(1, 0), ivec2(0, -1), ivec2(0, 1));
    for (int i = 0; i < 5; i++) {
      ivec2 g = ivec2(c, rr) + nb[i];
      if (g.x < 0 || g.y < 0 || g.x >= uGrid.x || g.y >= uGrid.y) continue;
      vec4 pv = texelFetch(uPrev, g, 0);
      vec2 v = dir == 0 ? pv.xy : pv.zw;
      seeds[n++] = ivec2(round(v)) * 2;
    }
  }
  // insertion sort (x, then y), like the CPU's lexicographic sort
  for (int i = 1; i < 6; i++) {
    if (i >= n) break;
    ivec2 key = seeds[i];
    int j = i - 1;
    while (j >= 0 && (seeds[j].x > key.x || (seeds[j].x == key.x && seeds[j].y > key.y))) {
      seeds[j + 1] = seeds[j];
      j--;
    }
    seeds[j + 1] = key;
  }
  ivec2 best = ivec2(0);
  float bestE = 3.0e38;
  for (int s = 0; s < 6; s++) {
    if (s >= n) break;
    if (s > 0 && seeds[s] == seeds[s - 1]) continue;
    for (int dy = -4; dy <= 4; dy++) {
      if (dy < -uR || dy > uR) continue;
      for (int dx = -4; dx <= 4; dx++) {
        if (dx < -uR || dx > uR) continue;
        ivec2 d = seeds[s] + ivec2(dx, dy);
        float e = blockDiff(dir, bx, by, uLbs, d.x, d.y) + 1.0e-4 * float(abs(d.x) + abs(d.y));
        if (e < bestE) { bestE = e; best = d; }
      }
    }
  }
  return best;
}
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  o = vec4(vec2(search(0, q.x, q.y)), vec2(search(1, q.x, q.y)));
}`;

export const FLOW_FINE_FS = `${HEAD}
${SAD}
uniform sampler2D uVec;
uniform int uBs;
out vec4 o;
float fit(float em, float e0, float ep) {
  float den = em - 2.0 * e0 + ep;
  return den > 1.0e-6 ? clamp((0.5 * (em - ep)) / den, -0.5, 0.5) : 0.0;
}
vec2 refine(int dir, ivec2 t, vec2 dv) {
  int bx = t.x * uBs, by = t.y * uBs;
  int dx = int(round(dv.x)), dy = int(round(dv.y));
  float e0 = blockDiff(dir, bx, by, uBs, dx, dy);
  float sx = fit(blockDiff(dir, bx, by, uBs, dx - 1, dy), e0, blockDiff(dir, bx, by, uBs, dx + 1, dy));
  float sy = fit(blockDiff(dir, bx, by, uBs, dx, dy - 1), e0, blockDiff(dir, bx, by, uBs, dx, dy + 1));
  return vec2(float(dx) + sx, float(dy) + sy);
}
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  vec4 v = texelFetch(uVec, q, 0);
  o = vec4(refine(0, q, v.xy), refine(1, q, v.zw));
}`;

export const FLOW_MEDIAN_FS = `${HEAD}
uniform sampler2D uFine;
uniform ivec2 uGrid;
out vec4 o;
float med(float v[9], int n) {
  for (int i = 1; i < 9; i++) {
    if (i >= n) break;
    float key = v[i];
    int j = i - 1;
    while (j >= 0 && v[j] > key) { v[j + 1] = v[j]; j--; }
    v[j + 1] = key;
  }
  return v[n >> 1];
}
void main() {
  ivec2 q = ivec2(gl_FragCoord.xy);
  float a[9]; float b[9]; float c[9]; float d[9];
  int n = 0;
  for (int dr = -1; dr <= 1; dr++)
    for (int dc = -1; dc <= 1; dc++) {
      ivec2 g = q + ivec2(dc, dr);
      if (g.x < 0 || g.y < 0 || g.x >= uGrid.x || g.y >= uGrid.y) continue;
      vec4 v = texelFetch(uFine, g, 0);
      a[n] = v.x; b[n] = v.y; c[n] = v.z; d[n] = v.w;
      n++;
    }
  o = vec4(med(a, n), med(b, n), med(c, n), med(d, n));
}`;

export const flowInterpFs = (topDown: boolean) => `${HEAD}
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uFlow;
uniform ivec2 uSize;
uniform ivec2 uGrid;
uniform float uK;
uniform float uBlock;
uniform float uW;
out vec4 o;
vec4 smp(sampler2D t, vec2 p) {
  vec2 f = clamp(p - 0.5, vec2(0.0), vec2(uSize - 1));
  ivec2 i0 = ivec2(floor(f));
  ivec2 i1 = min(i0 + 1, uSize - 1);
  vec2 w = f - vec2(i0);
  vec4 top = mix(texelFetch(t, i0, 0), texelFetch(t, ivec2(i1.x, i0.y), 0), w.x);
  vec4 bot = mix(texelFetch(t, ivec2(i0.x, i1.y), 0), texelFetch(t, i1, 0), w.x);
  return mix(top, bot, w.y);
}
// Bilinear between tile centres; dir 0 = A→B (xy), 1 = B→A (zw). Analysis px in, full px out.
vec2 flowAt(int dir, vec2 p) {
  vec2 a = p / uK;
  vec2 f = clamp(a / uBlock - 0.5, vec2(0.0), vec2(uGrid - 1));
  ivec2 i0 = ivec2(floor(f));
  ivec2 i1 = min(i0 + 1, uGrid - 1);
  vec2 w = f - vec2(i0);
  vec4 v00 = texelFetch(uFlow, i0, 0), v10 = texelFetch(uFlow, ivec2(i1.x, i0.y), 0);
  vec4 v01 = texelFetch(uFlow, ivec2(i0.x, i1.y), 0), v11 = texelFetch(uFlow, i1, 0);
  vec4 top = v00 + (v10 - v00) * w.x;
  vec4 bot = v01 + (v11 - v01) * w.x;
  vec4 v = top + (bot - top) * w.y;
  return (dir == 0 ? v.xy : v.zw) * uK;
}
vec2 tileVec(int dir, ivec2 g) {
  vec4 v = texelFetch(uFlow, clamp(g, ivec2(0), uGrid - 1), 0);
  return (dir == 0 ? v.xy : v.zw) * uK;
}
float match(vec2 u, vec2 v) {
  float err = length(u - v);
  float t0 = ${FLOW_CONSISTENCY_BASE.toFixed(6)} + ${FLOW_CONSISTENCY_SLOPE.toFixed(6)} * length(v);
  return clamp(2.0 - err / t0, 0.0, 1.0);
}
void main() {
  vec2 p = gl_FragCoord.xy;
${topDown ? '' : '  p.y = float(uSize.y) - p.y;\n'}  vec2 cand[10];
  cand[0] = flowAt(0, p);
  cand[1] = -flowAt(1, p);
  vec2 a = p / uK;
  vec2 f = clamp(a / uBlock - 0.5, vec2(0.0), vec2(uGrid - 1));
  ivec2 g0 = ivec2(floor(f));
  cand[2] = tileVec(0, g0); cand[3] = tileVec(0, g0 + ivec2(1, 0));
  cand[4] = tileVec(0, g0 + ivec2(0, 1)); cand[5] = tileVec(0, g0 + ivec2(1, 1));
  cand[6] = -tileVec(1, g0); cand[7] = -tileVec(1, g0 + ivec2(1, 0));
  cand[8] = -tileVec(1, g0 + ivec2(0, 1)); cand[9] = -tileVec(1, g0 + ivec2(1, 1));
  vec4 cols[10];
  float scores[10];
  float best = -3.0e38;
  for (int h = 0; h < 10; h++) {
    vec2 v = cand[h];
    vec2 qa = p - uW * v;
    vec2 qb = p + (1.0 - uW) * v;
    float ca = match(flowAt(0, qa), v);
    float cb = match(-flowAt(1, qb), v);
    vec4 sa = smp(uA, qa);
    vec4 sb = smp(uB, qb);
    float wa = (1.0 - uW) * (ca + ${FLOW_DELTA.toFixed(6)});
    float wb = uW * (cb + ${FLOW_DELTA.toFixed(6)});
    cols[h] = (sa * wa + sb * wb) / (wa + wb);
    vec3 dd = abs(sa.rgb - sb.rgb);
    float photo = dd.r + dd.g + dd.b;
    float s = ca + cb - ${FLOW_PHOTO_WEIGHT.toFixed(6)} * photo * ca * cb - ${FLOW_SLOW_BIAS.toFixed(6)} * length(v);
    scores[h] = s;
    best = max(best, s);
  }
  vec4 acc = vec4(0.0);
  float sum = 0.0;
  for (int h = 0; h < 10; h++) {
    float e = exp(${FLOW_CHOICE_SHARPNESS.toFixed(6)} * (scores[h] - best));
    sum += e;
    acc += cols[h] * e;
  }
  o = acc / sum;
}`;

export const frameBlendFs = (topDown: boolean) => `${HEAD}
uniform sampler2D uA;
uniform sampler2D uB;
uniform ivec2 uSize;
uniform float uW;
uniform int uOne;
out vec4 o;
${
	topDown
		? // The pictures of a frame program may have another size (a proxy).
			'vec4 at(sampler2D t) { return texture(t, gl_FragCoord.xy / vec2(uSize)); }'
		: 'vec4 at(sampler2D t) { return texelFetch(t, ivec2(gl_FragCoord.x, uSize.y - 1 - int(gl_FragCoord.y)), 0); }'
}
void main() {
  vec4 a = at(uA);
  o = uOne == 1 ? a : a + (at(uB) - a) * uW;
}`;
