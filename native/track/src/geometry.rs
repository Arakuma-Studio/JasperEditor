//! Homographies, quads, feature masks, edge refinement and hold-out masks: `apps/engine/src/tracking/geometry.ts`.
use crate::corners::Mask;
use crate::homography::H;
use serde::Deserialize;

pub type Quad = [f64; 8];
pub const IDENTITY: H = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0];

/// `Math.round`.
#[inline(always)]
pub fn js_round(v: f64) -> f64 {
    (v + 0.5).floor()
}

#[inline(always)]
pub fn apply(h: &H, x: f64, y: f64) -> [f64; 2] {
    let w = h[6] * x + h[7] * y + h[8];
    [
        (h[0] * x + h[1] * y + h[2]) / w,
        (h[3] * x + h[4] * y + h[5]) / w,
    ]
}

pub fn normalize(h: H) -> H {
    let s = if h[8].abs() > 1e-12 { h[8] } else { 1.0 };
    h.map(|v| v / s)
}

pub fn mul(a: &H, b: &H) -> H {
    normalize(std::array::from_fn(|i| {
        let (r, c) = (i / 3 * 3, i % 3);
        a[r] * b[c] + a[r + 1] * b[3 + c] + a[r + 2] * b[6 + c]
    }))
}

pub fn inv(m: &H) -> H {
    let [a, b, c, d, e, f, g, h, i] = *m;
    let (x, y, z) = (e * i - f * h, -(d * i - f * g), d * h - e * g);
    let det = a * x + b * y + c * z;
    normalize([
        x / det,
        -(b * i - c * h) / det,
        (b * f - c * e) / det,
        y / det,
        (a * i - c * g) / det,
        -(a * f - c * d) / det,
        z / det,
        -(a * h - b * g) / det,
        (a * e - b * d) / det,
    ])
}

pub fn finite(h: &H) -> bool {
    h.iter().all(|v| v.is_finite())
}

pub fn quad_apply(h: &H, q: &Quad) -> Quad {
    let mut o = [0.0; 8];
    for k in 0..4 {
        let p = apply(h, q[2 * k], q[2 * k + 1]);
        (o[2 * k], o[2 * k + 1]) = (p[0], p[1]);
    }
    o
}

pub fn quad_area(q: &Quad) -> f64 {
    (0..4)
        .map(|k| {
            let j = (k + 1) % 4;
            q[2 * k] * q[2 * j + 1] - q[2 * j] * q[2 * k + 1]
        })
        .sum::<f64>()
        / 2.0
}

pub fn quad_is_convex(q: &Quad) -> bool {
    let mut sign = 0.0;
    for a in 0..4 {
        let (b, c) = ((a + 1) % 4, (a + 2) % 4);
        let cross = (q[2 * b] - q[2 * a]) * (q[2 * c + 1] - q[2 * b + 1])
            - (q[2 * b + 1] - q[2 * a + 1]) * (q[2 * c] - q[2 * b]);
        if !cross.is_finite() || cross.abs() < 1e-9 || (sign != 0.0 && cross.signum() != sign) {
            return false;
        }
        sign = cross.signum();
    }
    true
}

fn centroid(q: &Quad) -> [f64; 2] {
    [
        (q[0] + q[2] + q[4] + q[6]) / 4.0,
        (q[1] + q[3] + q[5] + q[7]) / 4.0,
    ]
}

pub fn quad_scale(q: &Quad, k: f64) -> Quad {
    let c = centroid(q);
    std::array::from_fn(|i| c[i % 2] + (q[i] - c[i % 2]) * k)
}

/// x0, y0, x1, y1.
pub fn bounds(p: &[f64]) -> [f64; 4] {
    p.chunks_exact(2).fold(
        [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ],
        |b, q| {
            [
                b[0].min(q[0]),
                b[1].min(q[1]),
                b[2].max(q[0]),
                b[3].max(q[1]),
            ]
        },
    )
}

pub fn quad_distance(a: &Quad, b: &Quad) -> f64 {
    (0..4).fold(0.0, |m, k| {
        f64::max(m, (a[2 * k] - b[2 * k]).hypot(a[2 * k + 1] - b[2 * k + 1]))
    })
}

/// Inward side lines `n · p + c` (positive inside); side k runs from corner k to k + 1.
fn inward_lines(q: &Quad) -> [[f64; 3]; 4] {
    let [cx, cy] = centroid(q);
    std::array::from_fn(|k| {
        let j = (k + 1) % 4;
        let (px, py) = (q[2 * k], q[2 * k + 1]);
        let (dx, dy) = (q[2 * j] - px, q[2 * j + 1] - py);
        let len = dx.hypot(dy);
        let len = if len == 0.0 || len.is_nan() { 1.0 } else { len };
        let (mut nx, mut ny) = (-dy / len, dx / len);
        if nx * (cx - px) + ny * (cy - py) < 0.0 {
            (nx, ny) = (-nx, -ny);
        }
        [nx, ny, -(nx * px + ny * py)]
    })
}

fn inside_distance(l: &[[f64; 3]; 4], x: f64, y: f64) -> f64 {
    l.iter()
        .fold(f64::INFINITY, |d, l| d.min(l[0] * x + l[1] * y + l[2]))
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Features {
    Inside,
    Surroundings,
    Both,
}

/// Feature region over a `w × h` picture whose pixel (0, 0) is at (`x`, `y`).
pub fn feature_mask(
    quad: &Quad,
    x: f64,
    y: f64,
    w: usize,
    h: usize,
    mode: Features,
    inset: f64,
) -> Vec<u8> {
    let inner = inward_lines(quad);
    let ring_in = inward_lines(&quad_scale(quad, 1.05));
    let ring_out = inward_lines(&quad_scale(quad, 1.25));
    let mut m = vec![0u8; w * h];
    for (r, row) in m.chunks_exact_mut(w).enumerate() {
        let py = y + r as f64;
        for (c, o) in row.iter_mut().enumerate() {
            let px = x + c as f64;
            let on = (mode != Features::Surroundings && inside_distance(&inner, px, py) >= inset)
                || (mode != Features::Inside
                    && inside_distance(&ring_out, px, py) >= 0.0
                    && inside_distance(&ring_in, px, py) < 0.0);
            *o = if on { 255 } else { 0 };
        }
    }
    m
}

/// Integer rectangle x, y, w, h around the feature region, clipped to the picture.
pub fn feature_roi(
    quad: &Quad,
    mode: Features,
    margin: f64,
    w: usize,
    h: usize,
) -> Option<[usize; 4]> {
    let b = bounds(&if mode == Features::Inside {
        *quad
    } else {
        quad_scale(quad, 1.25)
    });
    let x0 = (b[0] - margin).floor().max(0.0);
    let y0 = (b[1] - margin).floor().max(0.0);
    let x1 = (b[2] + margin).ceil().min(w as f64);
    let y1 = (b[3] + margin).ceil().min(h as f64);
    (x1 - x0 >= 16.0 && y1 - y0 >= 16.0).then_some([
        x0 as usize,
        y0 as usize,
        (x1 - x0) as usize,
        (y1 - y0) as usize,
    ])
}

/// An 8-bit picture read row by row (tightly packed or with a border).
#[derive(Clone, Copy)]
pub struct View<'a> {
    pub im: &'a crate::image::Img,
}

impl View<'_> {
    fn sample(&self, x: f64, y: f64) -> f64 {
        let (w, h) = (self.im.w, self.im.h);
        if !(x >= 0.0 && y >= 0.0 && x <= (w - 1) as f64 && y <= (h - 1) as f64) {
            return f64::NAN;
        }
        let x0 = (w - 2).min(x.floor() as usize);
        let y0 = (h - 2).min(y.floor() as usize);
        let (fx, fy) = (x - x0 as f64, y - y0 as f64);
        let (p, q) = (self.im.row(y0), self.im.row(y0 + 1));
        let (a, b) = (
            p[x0] as f64 + (p[x0 + 1] as f64 - p[x0] as f64) * fx,
            q[x0] as f64 + (q[x0 + 1] as f64 - q[x0] as f64) * fx,
        );
        a + (b - a) * fy
    }
}

#[derive(Clone, Copy, PartialEq)]
pub enum Edge {
    Rise,
    Fall,
    Valley,
}

struct Samples {
    t: Vec<f64>,
    off: Vec<f64>,
    strength: Vec<f64>,
}

#[derive(Clone, Copy)]
pub struct EdgeOptions {
    pub band: f64,
    pub n: usize,
    pub max_shift: f64,
    pub max_residual: f64,
    pub min_fraction: f64,
    pub min_contrast: f64,
}

fn edge_samples(
    v: View,
    p: [f64; 2],
    q: [f64; 2],
    inward: [f64; 2],
    o: &EdgeOptions,
    mode: Edge,
) -> Samples {
    let mut out = Samples {
        t: vec![],
        off: vec![],
        strength: vec![],
    };
    let steps = (js_round(o.band * 2.0) as usize).max(4);
    let m = 2 * steps + 1;
    let (mut raw, mut prof, mut score) = (vec![0f64; m], vec![0f64; m], vec![0f64; m]);
    for s in 0..o.n {
        let t = 0.1 + (0.8 * s as f64) / (o.n - 1).max(1) as f64;
        let c = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
        for (i, r) in raw.iter_mut().enumerate() {
            let d = (i as f64 - steps as f64) * 0.5;
            *r = v.sample(c[0] + inward[0] * d, c[1] + inward[1] * d);
        }
        if raw.iter().any(|v| v.is_nan()) {
            continue;
        }
        for i in 0..m {
            prof[i] =
                0.25 * raw[i.saturating_sub(1)] + 0.5 * raw[i] + 0.25 * raw[(i + 1).min(m - 1)];
        }
        if mode == Edge::Valley {
            for i in 0..m {
                score[i] = -prof[i];
            }
        } else {
            let sign = if mode == Edge::Rise { 1.0 } else { -1.0 };
            (score[0], score[m - 1]) = (0.0, 0.0);
            for i in 1..m - 1 {
                score[i] = (sign * (prof[i + 1] - prof[i - 1])) / 2.0;
            }
        }
        let flank = |r: std::ops::Range<usize>| prof[r].iter().fold(0f64, |a, b| a.max(*b));
        let mut cand: Vec<(usize, f64)> = vec![];
        for i in 2..m - 2 {
            if score[i] < score[i - 1] || score[i] < score[i + 1] {
                continue;
            }
            let (st, floor) = if mode == Edge::Valley {
                (
                    flank(0..i).min(flank(i + 1..m)) - prof[i],
                    o.min_contrast * 3.0,
                )
            } else {
                (score[i], o.min_contrast)
            };
            if !(st < floor) {
                cand.push((i, st));
            }
        }
        let strongest = cand.iter().fold(0f64, |a, c| a.max(c.1));
        let mut pick: Option<(usize, f64)> = None;
        for &(i, st) in &cand {
            if st >= 0.5 * strongest
                && pick.is_none_or(|(k, _)| i.abs_diff(steps) < k.abs_diff(steps))
            {
                pick = Some((i, st));
            }
        }
        let Some((k, st)) = pick else { continue };
        let pos = if mode == Edge::Valley {
            let level_l = 0.5 * (prof[k] + flank(0..k));
            let level_r = 0.5 * (prof[k] + flank(k + 1..m));
            let (mut l, mut r) = (k, k);
            while l > 0 && prof[l] < level_l {
                l -= 1;
            }
            while r < m - 1 && prof[r] < level_r {
                r += 1;
            }
            if prof[l] < level_l || prof[r] < level_r || l + 1 >= m || r == 0 {
                continue;
            }
            let xl = l as f64 + (level_l - prof[l]) / (prof[l + 1] - prof[l]);
            let xr = r as f64 - (level_r - prof[r]) / (prof[r - 1] - prof[r]);
            (xl + xr) / 2.0
        } else {
            let (a, b, c) = (score[k - 1], score[k], score[k + 1]);
            let den = a - 2.0 * b + c;
            k as f64
                + if den.abs() > 1e-9 {
                    ((0.5 * (a - c)) / den).clamp(-0.5, 0.5)
                } else {
                    0.0
                }
        };
        out.t.push(t);
        out.off.push((pos - steps as f64) * 0.5);
        out.strength.push(st);
    }
    out
}

struct Fit {
    a: f64,
    b: f64,
    median: f64,
    inliers: usize,
}

fn sorted(v: &[f64]) -> Vec<f64> {
    let mut s = v.to_vec();
    s.sort_by(f64::total_cmp);
    s
}

/// Robust fit of `off = a + b t` (Huber, then Tukey).
fn offset_fit(t: &[f64], off: &[f64], tol: f64) -> Fit {
    let n = t.len();
    if n == 0 {
        return Fit {
            a: 0.0,
            b: 0.0,
            median: f64::INFINITY,
            inliers: 0,
        };
    }
    let (mut a, mut b) = (sorted(off)[n / 2], 0.0);
    for iter in 0..10 {
        let [mut sw, mut st, mut so, mut stt, mut sto] = [0f64; 5];
        for (&t, &o) in t.iter().zip(off) {
            let r = (o - (a + b * t)).abs();
            let w = if iter >= 4 {
                let c = 2.0 * tol;
                if r < c {
                    (1.0 - (r / c).powi(2)).powi(2)
                } else {
                    0.0
                }
            } else if r <= tol {
                1.0
            } else {
                tol / r
            };
            sw += w;
            st += w * t;
            so += w * o;
            stt += w * t * t;
            sto += w * t * o;
        }
        if sw < 1e-9 {
            break;
        }
        let det = sw * stt - st * st;
        if det.abs() < 1e-12 {
            (a, b) = (so / sw, 0.0);
        } else {
            b = (sw * sto - st * so) / det;
            a = (so - b * st) / sw;
        }
    }
    let r: Vec<f64> = t
        .iter()
        .zip(off)
        .map(|(t, o)| (o - (a + b * t)).abs())
        .collect();
    Fit {
        a,
        b,
        median: sorted(&r)[n / 2],
        inliers: r.iter().filter(|r| **r <= tol).count(),
    }
}

fn intersect(a: [[f64; 2]; 2], b: [[f64; 2]; 2]) -> Option<[f64; 2]> {
    let d1 = [a[1][0] - a[0][0], a[1][1] - a[0][1]];
    let d2 = [b[1][0] - b[0][0], b[1][1] - b[0][1]];
    let den = d1[0] * d2[1] - d1[1] * d2[0];
    if den.abs() < 1e-12 {
        return None;
    }
    let s = ((b[0][0] - a[0][0]) * d2[1] - (b[0][1] - a[0][1]) * d2[0]) / den;
    Some([a[0][0] + s * d1[0], a[0][1] + s * d1[1]])
}

fn enough(fit: &Fit, o: &EdgeOptions) -> bool {
    fit.inliers >= ((o.n as f64 * o.min_fraction).ceil() as usize).max(6)
        && fit.median <= o.max_residual
}

pub type Modes = [Option<Edge>; 4];

/// The quad with every side that has a mode moved onto the edge found near it.
pub fn refine_edges(v: View, quad: &Quad, modes: &Modes, o: &EdgeOptions) -> Quad {
    let lines = inward_lines(quad);
    let mut any = false;
    let sides: [[[f64; 2]; 2]; 4] = std::array::from_fn(|k| {
        let j = (k + 1) % 4;
        let (p, q) = (
            [quad[2 * k], quad[2 * k + 1]],
            [quad[2 * j], quad[2 * j + 1]],
        );
        let nrm = [lines[k][0], lines[k][1]];
        let Some(mode) = modes[k] else { return [p, q] };
        let s = edge_samples(v, p, q, nrm, o, mode);
        let f = offset_fit(&s.t, &s.off, 1.0);
        let shift = f.a.abs().max((f.a + f.b).abs());
        if s.t.is_empty() || !enough(&f, o) || !(shift <= o.max_shift) {
            return [p, q];
        }
        any = true;
        let e = f.a + f.b;
        [
            [p[0] + nrm[0] * f.a, p[1] + nrm[1] * f.a],
            [q[0] + nrm[0] * e, q[1] + nrm[1] * e],
        ]
    });
    if !any {
        return *quad;
    }
    let mut out = [0.0; 8];
    for k in 0..4 {
        let Some(x) = intersect(sides[(k + 3) % 4], sides[k]) else {
            return *quad;
        };
        if (x[0] - quad[2 * k]).hypot(x[1] - quad[2 * k + 1]) > o.max_shift * 3.0 {
            return *quad;
        }
        (out[2 * k], out[2 * k + 1]) = (x[0], x[1]);
    }
    if quad_is_convex(&out) { out } else { *quad }
}

/// The kind of edge each side of the reference quad lies on.
pub fn choose_modes(v: View, quad: &Quad, o: &EdgeOptions) -> Modes {
    let lines = inward_lines(quad);
    std::array::from_fn(|k| {
        let j = (k + 1) % 4;
        let (p, q) = (
            [quad[2 * k], quad[2 * k + 1]],
            [quad[2 * j], quad[2 * j + 1]],
        );
        let nrm = [lines[k][0], lines[k][1]];
        let (mut best, mut dist, mut strength) = (None, f64::INFINITY, 0.0);
        for mode in [Edge::Rise, Edge::Fall, Edge::Valley] {
            let s = edge_samples(v, p, q, nrm, o, mode);
            let f = offset_fit(&s.t, &s.off, 1.0);
            if !enough(&f, o) {
                continue;
            }
            let d = (f.a + f.b * 0.5).abs();
            let st = sorted(&s.strength)[s.strength.len() / 2];
            if d < dist - 0.5 || (d < dist + 0.5 && st > strength) {
                (best, dist, strength) = (Some(mode), d.min(dist), st);
            }
        }
        best
    })
}

/// Union of polygons (even–odd at pixel centres) grown by `grow` px; `None` when nothing is held out.
pub fn rasterize_holdout(
    polygons: &[Vec<f64>],
    w: usize,
    h: usize,
    grow: usize,
) -> Option<Vec<u8>> {
    let mut mask = vec![0u8; w * h];
    let (mut bx0, mut by0, mut bx1, mut by1) = (w as i64, h as i64, -1i64, -1i64);
    for poly in polygons {
        let n = poly.len() / 2;
        if n < 3 {
            continue;
        }
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for p in poly
            .chunks_exact(2)
            .filter(|p| p[0].is_finite() && p[1].is_finite())
        {
            (lo, hi) = (lo.min(p[1]), hi.max(p[1]));
        }
        let r0 = lo.ceil().max(0.0) as i64;
        let r1 = hi.floor().min(h as f64 - 1.0) as i64;
        for r in r0..=r1 {
            let xs = crossings(poly, r as f64);
            for k in xs.chunks_exact(2) {
                let c0 = k[0].ceil().max(0.0) as i64;
                let c1 = k[1].floor().min(w as f64 - 1.0) as i64;
                if c1 < c0 {
                    continue;
                }
                let o = r as usize * w;
                mask[o + c0 as usize..=o + c1 as usize].fill(1);
                (bx0, bx1, by0, by1) = (bx0.min(c0), bx1.max(c1), by0.min(r), by1.max(r));
            }
        }
    }
    if bx1 < 0 {
        return None;
    }
    if grow == 0 {
        return Some(mask);
    }
    let g = grow as i64;
    let (x0, x1) = ((bx0 - g).max(0), (bx1 + g).min(w as i64 - 1));
    let (y0, y1) = ((by0 - g).max(0), (by1 + g).min(h as i64 - 1));
    let mut wide = vec![0u8; w * h];
    for y in by0 as usize..=by1 as usize {
        for x in bx0..=bx1 {
            if mask[y * w + x as usize] != 0 {
                wide[y * w + (x - g).max(x0) as usize..=y * w + (x + g).min(x1) as usize].fill(1);
            }
        }
    }
    for y in y0..=y1 {
        for yy in (y - g).max(by0)..=(y + g).min(by1) {
            for x in x0 as usize..=x1 as usize {
                mask[y as usize * w + x] |= wide[yy as usize * w + x];
            }
        }
    }
    Some(mask)
}

/// Where the outline crosses the horizontal line `y`, sorted.
fn crossings(p: &[f64], y: f64) -> Vec<f64> {
    let n = p.len() / 2;
    let mut xs = vec![];
    for i in 0..n {
        let j = (i + 1) % n;
        let (ax, ay, bx, by) = (p[2 * i], p[2 * i + 1], p[2 * j], p[2 * j + 1]);
        if (ay <= y) != (by <= y) {
            xs.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
        }
    }
    xs.sort_by(f64::total_cmp);
    xs
}

/// Scanline fill of an outline (even–odd) over a rectangle of the picture, and its area in pixels.
pub fn polygon_mask(p: &[f64], x: usize, y: usize, w: usize, h: usize) -> (Mask, usize) {
    let mut on = vec![0u8; w * h];
    let mut area = 0;
    for (r, row) in on.chunks_exact_mut(w).enumerate() {
        for k in crossings(p, (y + r) as f64 + 0.5).chunks_exact(2) {
            let a = (k[0] - x as f64 - 0.5).ceil().max(0.0) as usize;
            let b = (k[1] - x as f64 - 0.5).floor().min(w as f64 - 1.0);
            if b >= a as f64 {
                let b = b as usize;
                area += row[a..=b].iter().filter(|v| **v == 0).count();
                row[a..=b].fill(255);
            }
        }
    }
    (Mask { x, y, w, h, on }, area)
}

pub fn planar_confidence(inliers: usize, total: usize, mean_error: f64, threshold: f64) -> f64 {
    if total == 0 || inliers == 0 {
        return 0.0;
    }
    let ratio = (inliers as f64 / total as f64).min(1.0);
    (ratio * (1.0 - (mean_error / threshold).clamp(0.0, 1.0))).clamp(0.0, 1.0)
}
