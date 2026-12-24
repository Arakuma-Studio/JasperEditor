//! Dense planar alignment (`apps/engine/src/tracking/align.ts`): robust second-order minimisation of a template's
//! pixels against a frame, coarse to fine. The sums run in fixed blocks added in order, so the result does not depend
//! on the number of threads.
use crate::geometry::{js_round, mul};
use crate::homography::H;
use crate::image::Img;
use crate::multiversion;
use crate::team::{Slots, Team};

/// Level 0 of a frame smoothed by [1 4 6 4 1]² (×256, exact), tightly packed.
pub struct Smooth {
    pub w: usize,
    pub h: usize,
    pub px: Vec<u16>,
}

multiversion! {
    fn blur_row(r: [&[u8]; 5], tmp: &mut [u16], out: &mut [u16]) {
        let n = out.len();
        let [a, b, c, d, e] = r.map(|v| &v[..n + 4]);
        let t = &mut tmp[..n + 4];
        for x in 0..n + 4 {
            t[x] = a[x] as u16 + e[x] as u16 + 4 * (b[x] as u16 + d[x] as u16) + 6 * c[x] as u16;
        }
        for (x, o) in out.iter_mut().enumerate() {
            *o = t[x] + t[x + 4] + 4 * (t[x + 1] + t[x + 3]) + 6 * t[x + 2];
        }
    }
}

/// The smoothed picture, its edges replicated.
pub fn smooth(im: &Img) -> Smooth {
    let (w, h) = (im.w, im.h);
    let mut px = vec![0u16; w * h];
    let mut tmp = vec![0u16; w + 4];
    let pad = |y: isize| {
        let row = im.row(y.clamp(0, h as isize - 1) as usize);
        let mut v = vec![0u8; w + 4];
        v[2..w + 2].copy_from_slice(row);
        (v[0], v[1], v[w + 2], v[w + 3]) = (row[0], row[0], row[w - 1], row[w - 1]);
        v
    };
    let mut ring: Vec<Vec<u8>> = (-2..3).map(pad).collect();
    for (y, out) in px.chunks_exact_mut(w).enumerate() {
        blur_row(
            [&ring[0], &ring[1], &ring[2], &ring[3], &ring[4]],
            &mut tmp,
            out,
        );
        ring.remove(0);
        ring.push(pad(y as isize + 3));
    }
    Smooth { w, h, px }
}

/// The pixels of one pyramid level of a frame.
#[derive(Clone, Copy)]
pub enum Pixels<'a> {
    Smooth(&'a Smooth),
    Grey(&'a Img),
}

impl Pixels<'_> {
    fn size(&self) -> (usize, usize) {
        match self {
            Pixels::Smooth(s) => (s.w, s.h),
            Pixels::Grey(g) => (g.w, g.h),
        }
    }
}

/// One pyramid level of a template (positions in level px).
pub struct Level {
    level: u32,
    x: Vec<f32>,
    y: Vec<f32>,
    t: Vec<f32>,
    gx: Vec<f32>,
    gy: Vec<f32>,
    c: [f64; 2],
    s: f64,
}

impl Level {
    pub fn len(&self) -> usize {
        self.x.len()
    }

    /// The template of a `w × h` picture whose pixel (0, 0) is at `o`: at most `max` of the textured pixels where
    /// `mask` is set, evenly spaced in reading order.
    pub fn build(
        img: &[f32],
        w: usize,
        h: usize,
        o: [f64; 2],
        level: u32,
        mask: &[u8],
        max: usize,
    ) -> Option<Level> {
        let grad = |i: usize| {
            (
                0.5 * (img[i + 1] as f64 - img[i - 1] as f64),
                0.5 * (img[i + w] as f64 - img[i - w] as f64),
            )
        };
        let mut at = vec![];
        for r in 1..h.saturating_sub(1) {
            for c in 1..w - 1 {
                let i = r * w + c;
                if mask[i] != 0 {
                    let (gx, gy) = grad(i);
                    if !(gx * gx + gy * gy < 4.0) {
                        at.push(i);
                    }
                }
            }
        }
        if at.len() < 24 {
            return None;
        }
        let stride = (at.len() as f64 / max as f64).max(1.0);
        let mut next = 0.0;
        let at: Vec<usize> = at
            .into_iter()
            .enumerate()
            .filter(|(k, _)| {
                let take = *k as f64 >= next;
                if take {
                    next += stride;
                }
                take
            })
            .map(|(_, i)| i)
            .collect();
        let n = at.len();
        if n < 24 {
            return None;
        }
        let xy: Vec<[f64; 2]> = at
            .iter()
            .map(|i| [o[0] + (i % w) as f64, o[1] + (i / w) as f64])
            .collect();
        let mean = |k: usize| xy.iter().map(|p| p[k]).sum::<f64>() / n as f64;
        let c = [mean(0), mean(1)];
        let ss: f64 = xy
            .iter()
            .map(|p| (p[0] - c[0]).powi(2) + (p[1] - c[1]).powi(2))
            .sum();
        let s = (ss / n as f64).sqrt();
        let s = if s > 0.0 { s } else { 1.0 };
        Some(Level {
            level,
            x: xy.iter().map(|p| p[0] as f32).collect(),
            y: xy.iter().map(|p| p[1] as f32).collect(),
            t: at.iter().map(|i| img[*i]).collect(),
            gx: at.iter().map(|i| (grad(*i).0 * s) as f32).collect(),
            gy: at.iter().map(|i| (grad(*i).1 * s) as f32).collect(),
            c,
            s,
        })
    }
}

/// Hold-out mask at tracking size.
pub struct Hold {
    pub w: usize,
    pub h: usize,
    pub on: Vec<u8>,
}

impl Hold {
    pub fn covers(&self, x: f64, y: f64) -> bool {
        let (x, y) = (js_round(x), js_round(y));
        x >= 0.0
            && y >= 0.0
            && x < self.w as f64
            && y < self.h as f64
            && self.on[y as usize * self.w + x as usize] != 0
    }
}

const BLOCK: usize = 512;

/// Per template pixel of a block: the frame's value (then the residual) and gradient, whether it is visible (1 or
/// 0), and its weight.
struct Samples {
    v: [f32; BLOCK],
    gx: [f32; BLOCK],
    gy: [f32; BLOCK],
    w: [f32; BLOCK],
    seen: [f32; BLOCK],
}
impl Samples {
    const NEW: Samples = Samples {
        v: [0.0; BLOCK],
        gx: [0.0; BLOCK],
        gy: [0.0; BLOCK],
        w: [1.0; BLOCK],
        seen: [0.0; BLOCK],
    };
}

pub struct Fit {
    pub h: H,
    pub visible: usize,
    pub inliers: usize,
    pub zncc: f64,
}

/// Σ a·b in sixteen partial sums.
#[inline(always)]
fn dot(a: &[f64], b: &[f64]) -> f64 {
    let mut s = [0f64; 16];
    for (a, b) in a.as_chunks::<16>().0.iter().zip(b.as_chunks::<16>().0) {
        for k in 0..16 {
            s[k] += a[k] * b[k];
        }
    }
    s.iter().sum()
}

/// Pixels of a block handled at once by `accumulate`: its columns stay in the first cache.
const PART: usize = 128;

multiversion! {
    /// Adds a block's part of JᵀWJ (upper triangle) and JᵀWr; returns its inliers. Weights are updated.
    fn accumulate(tl: &Level, r: std::ops::Range<usize>, s: &mut Samples, cut2: f64, sa: f64, hs: &mut [[f64; 8]; 8], g: &mut [f64; 8]) -> usize {
        let mut inliers = 0;
        for at in (0..r.len()).step_by(PART) {
            let n = PART.min(r.len() - at);
            let i = r.start + at;
            let (x, y, gx, gy) = (&tl.x[i..i + n], &tl.y[i..i + n], &tl.gx[i..i + n], &tl.gy[i..i + n]);
            let (v, qx, qy) = (&s.v[at..at + n], &s.gx[at..at + n], &s.gy[at..at + n]);
            let (weight, seen) = (&mut s.w[at..at + n], &s.seen[at..at + n]);
            // Columns beyond `n` stay zero.
            let mut w = [0f64; PART];
            let mut e = [0f64; PART];
            let mut j = [[0f64; PART]; 8];
            for k in 0..n {
                let r = v[k] as f64;
                let r2 = r * r;
                let uu = 1.0 - r2 / cut2;
                let u2 = if r2 >= cut2 { 0.0 } else { uu * uu };
                let on = seen[k] != 0.0;
                weight[k] = if on { u2 as f32 } else { weight[k] };
                w[k] = if on { u2 } else { 0.0 };
                e[k] = r;
            }
            inliers += w.iter().filter(|w| **w > 0.5).count();
            for k in 0..n {
                let tx = 0.5 * (gx[k] as f64 + qx[k] as f64 * sa);
                let ty = 0.5 * (gy[k] as f64 + qy[k] as f64 * sa);
                let u = (x[k] as f64 - tl.c[0]) / tl.s;
                let v = (y[k] as f64 - tl.c[1]) / tl.s;
                let d = tx * u + ty * v;
                j[0][k] = tx * u;
                j[1][k] = tx * v;
                j[2][k] = tx;
                j[3][k] = ty * u;
                j[4][k] = ty * v;
                j[5][k] = ty;
                j[6][k] = -u * d;
                j[7][k] = -v * d;
            }
            for p in 0..8 {
                let mut wj = [0f64; PART];
                for k in 0..PART {
                    wj[k] = w[k] * j[p][k];
                }
                g[p] += dot(&wj, &e);
                for m in p..8 {
                    hs[p][m] += dot(&wj, &j[m]);
                }
            }
        }
        inliers
    }
}

fn solve8(mut a: [[f64; 8]; 8], b: [f64; 8]) -> Option<[f64; 8]> {
    for r in 0..8 {
        for c in 0..r {
            a[r][c] = a[c][r];
        }
        a[r][r] = a[r][r] * (1.0 + 1e-6) + 1e-9;
    }
    let mut l = [[0f64; 8]; 8];
    for j in 0..8 {
        let d = a[j][j] - (0..j).map(|k| l[j][k] * l[j][k]).sum::<f64>();
        if !(d > 0.0) {
            return None;
        }
        l[j][j] = d.sqrt();
        for i in j + 1..8 {
            l[i][j] = (a[i][j] - (0..j).map(|k| l[i][k] * l[j][k]).sum::<f64>()) / l[j][j];
        }
    }
    let mut y = [0f64; 8];
    for i in 0..8 {
        y[i] = (b[i] - (0..i).map(|k| l[i][k] * y[k]).sum::<f64>()) / l[i][i];
    }
    let mut x = [0f64; 8];
    for i in (0..8).rev() {
        x[i] = (y[i] - (i + 1..8).map(|k| l[k][i] * x[k]).sum::<f64>()) / l[i][i];
    }
    x.iter().all(|v| v.is_finite()).then_some(x)
}

/// The 4 × 4 neighbourhood around (`c`, `r`) interpolated: value and central differences.
#[inline(always)]
fn sample<T: Copy>(
    d: &[T],
    stride: usize,
    base: usize,
    c: f64,
    r: f64,
    f: impl Fn(T) -> f32,
) -> (f32, f32, f32) {
    let (c0, r0) = (c as usize, r as usize);
    let (fx, fy) = ((c - c0 as f64) as f32, (r - r0 as f64) as f32);
    let o = base + r0 * stride + c0;
    let px = &d[o - stride - 1..o + 2 * stride + 3];
    let at = |dx: usize, dy: usize| f(px[dy * stride + dx]);
    // Rows of horizontal interpolations, x offsets −1, 0, +1.
    let lerp = |dx: usize, dy: usize| {
        let a = at(dx, dy);
        a + (at(dx + 1, dy) - a) * fx
    };
    let mix = |a: f32, b: f32| a + (b - a) * fy;
    let (m0, m1, m2, m3) = (lerp(1, 0), lerp(1, 1), lerp(1, 2), lerp(1, 3));
    let v = mix(m1, m2);
    let gx = 0.5 * (mix(lerp(2, 1), lerp(2, 2)) - mix(lerp(0, 1), lerp(0, 2)));
    let gy = 0.5 * (mix(m2, m3) - mix(m0, m1));
    (v, gx, gy)
}

multiversion! {
    /// Where the template pixels are in a `w × h` frame; `seen` where their neighbourhood is inside it.
    fn project(h: &H, px: &[f32], py: &[f32], w: f64, hh: f64, at: &mut [[f64; BLOCK]; 3], seen: &mut [f32]) {
        let n = px.len();
        let [x, y, z] = at;
        let (py, x, y, z, seen) = (&py[..n], &mut x[..n], &mut y[..n], &mut z[..n], &mut seen[..n]);
        for i in 0..n {
            let (px, py) = (px[i] as f64, py[i] as f64);
            let zw = h[6] * px + h[7] * py + h[8];
            let (u, v) = ((h[0] * px + h[1] * py + h[2]) / zw, (h[3] * px + h[4] * py + h[5]) / zw);
            seen[i] = if (u >= 1.0) & (v >= 1.0) & (u < w - 2.0) & (v < hh - 2.0) & (zw > 0.0) { 1.0 } else { 0.0 };
            (x[i], y[i], z[i]) = (u, v, zw);
        }
    }
}

multiversion! {
    /// Takes the gradients back to the template, and adds up the photometric sums of the visible pixels.
    fn compare(h: &H, at: &[[f64; BLOCK]; 3], t: &[f32], s: &mut Samples) -> [f64; 6] {
        let n = t.len();
        let [x, y, z] = at;
        let mut c = [[0f64; BLOCK]; 3];
        for i in 0..n {
            let (gx, gy) = (s.gx[i] as f64, s.gy[i] as f64);
            let (x, y, z) = (x[i], y[i], z[i]);
            s.gx[i] = (gx * ((h[0] - x * h[6]) / z) + gy * ((h[3] - y * h[6]) / z)) as f32;
            s.gy[i] = (gx * ((h[1] - x * h[7]) / z) + gy * ((h[4] - y * h[7]) / z)) as f32;
            c[0][i] = if s.seen[i] != 0.0 { s.w[i] as f64 } else { 0.0 };
            c[1][i] = t[i] as f64;
            c[2][i] = s.v[i] as f64;
        }
        let [w, t, v] = &c;
        let mut wt = [0f64; BLOCK];
        let mut wv = [0f64; BLOCK];
        for i in 0..BLOCK {
            wt[i] = w[i] * t[i];
            wv[i] = w[i] * v[i];
        }
        let sum = |a: &[f64; BLOCK]| {
            let mut s = [0f64; 16];
            for a in a.as_chunks::<16>().0 {
                for k in 0..16 {
                    s[k] += a[k];
                }
            }
            s.iter().sum::<f64>()
        };
        [sum(w), sum(&wt), sum(&wv), dot(&wt, t), dot(&wt, v), dot(&wv, v)]
    }
}

/// Samples a block of template pixels in the frame; returns the visible count and the photometric sums.
fn observe(
    tl: &Level,
    r: std::ops::Range<usize>,
    im: Pixels,
    h: &H,
    hold: Option<&Hold>,
    s: &mut Samples,
) -> (usize, [f64; 6]) {
    let (w, hh) = im.size();
    let n = r.len();
    let mut at = [[0f64; BLOCK]; 3];
    project(
        h,
        &tl.x[r.clone()],
        &tl.y[r.clone()],
        w as f64,
        hh as f64,
        &mut at,
        &mut s.seen,
    );
    if let Some(hold) = hold {
        let scale = (1u32 << tl.level) as f64;
        for i in 0..n {
            if s.seen[i] != 0.0 && hold.covers(at[0][i] * scale, at[1][i] * scale) {
                s.seen[i] = 0.0;
            }
        }
    }
    let mut seen = 0;
    for i in 0..n {
        let (x, y) = (at[0][i], at[1][i]);
        (s.v[i], s.gx[i], s.gy[i]) = if s.seen[i] == 0.0 {
            (0.0, 0.0, 0.0)
        } else {
            seen += 1;
            match im {
                Pixels::Smooth(m) => sample(&m.px, m.w, 0, x, y, |p| p as f32 * (1.0 / 256.0)),
                Pixels::Grey(m) => {
                    sample(m.from(-1, -1), m.stride, m.stride + 1, x, y, |p| p as f32)
                }
            }
        };
    }
    (seen, compare(h, &at, &tl.t[r], s))
}

multiversion! {
    /// The values in template units minus the template, and their histogram bins (1/8 of a level).
    fn residuals(t: &[f32], a: f64, b: f64, v: &mut [f32; BLOCK]) -> [i32; BLOCK] {
        let mut bins = [0i32; BLOCK];
        for ((v, t), bin) in v.iter_mut().zip(t).zip(&mut bins) {
            let r = (*v as f64 - b) / a - *t as f64;
            *v = r as f32;
            *bin = (r.abs() * 8.0).min(511.0) as i32;
        }
        bins
    }
}

/// Aligns one template level to one frame level from `h0` (level px on both sides).
fn align_level(
    team: &Team,
    tl: &Level,
    im: Pixels,
    h0: &H,
    max_iter: usize,
    hold: Option<&Hold>,
) -> Option<Fit> {
    let n = tl.len();
    let blocks = n.div_ceil(BLOCK);
    let range = |b: usize| b * BLOCK..((b + 1) * BLOCK).min(n);
    let mut s: Vec<Samples> = (0..blocks).map(|_| Samples::NEW).collect();
    let slots = Slots::new(&mut s);
    let to = [
        1.0 / tl.s,
        0.0,
        -tl.c[0] / tl.s,
        0.0,
        1.0 / tl.s,
        -tl.c[1] / tl.s,
        0.0,
        0.0,
        1.0,
    ];
    let from = [tl.s, 0.0, tl.c[0], 0.0, tl.s, tl.c[1], 0.0, 0.0, 1.0];
    let mut fit = Fit {
        h: *h0,
        visible: 0,
        inliers: 0,
        zncc: 0.0,
    };
    let (mut a, mut b) = (1f64, 0f64);
    for _ in 0..max_iter {
        let h = fit.h;
        // SAFETY (here and below): each block of samples belongs to one task.
        let seen = team.map(blocks, |k| {
            observe(tl, range(k), im, &h, hold, unsafe { slots.get(k) })
        });
        fit.visible = seen.iter().map(|v| v.0).sum();
        if (fit.visible as f64) < f64::max(24.0, 0.05 * n as f64) {
            return None;
        }
        let [sw, st, si, stt, sti, sii] = seen
            .iter()
            .fold([0f64; 6], |acc, v| std::array::from_fn(|i| acc[i] + v.1[i]));
        if sw > 0.0 {
            let (mt, mi) = (st / sw, si / sw);
            let (vt, cti, vi) = (stt / sw - mt * mt, sti / sw - mt * mi, sii / sw - mi * mi);
            if vt > 1e-6 {
                a = (cti / vt).clamp(0.33, 3.0);
                b = mi - a * mt;
            }
            fit.zncc = if vt > 1e-6 && vi > 1e-6 {
                (cti / (vt * vi).sqrt()).max(0.0)
            } else {
                0.0
            };
        }
        // Residuals in template units and their scale (median absolute deviation from a histogram).
        let hists = team.map(blocks, |k| {
            let mut hist = [0u16; 512];
            let r = range(k);
            let s = unsafe { slots.get(k) };
            let bins = residuals(&tl.t[r], a, b, &mut s.v);
            for (bin, seen) in bins.iter().zip(&s.seen[..range(k).len()]) {
                hist[*bin as usize] += (*seen != 0.0) as u16;
            }
            hist
        });
        let (mut acc, mut med) = (0usize, 0.0);
        for k in 0..512 {
            acc += hists.iter().map(|h| h[k] as usize).sum::<usize>();
            if acc * 2 >= fit.visible {
                med = (k as f64 + 0.5) / 8.0;
                break;
            }
        }
        let cut = 4.685 * f64::max(1.5, 1.4826 * med);
        let parts = team.map(blocks, |k| {
            let (mut hs, mut g) = ([[0f64; 8]; 8], [0f64; 8]);
            let c = accumulate(
                tl,
                range(k),
                unsafe { slots.get(k) },
                cut * cut,
                tl.s / a,
                &mut hs,
                &mut g,
            );
            (c, hs, g)
        });
        let (mut hs, mut g) = ([[0f64; 8]; 8], [0f64; 8]);
        fit.inliers = 0;
        for (c, ph, pg) in &parts {
            fit.inliers += c;
            for p in 0..8 {
                g[p] += pg[p];
                for m in 0..8 {
                    hs[p][m] += ph[p][m];
                }
            }
        }
        if (fit.inliers as f64) < f64::max(16.0, 0.03 * n as f64) {
            return None;
        }
        let x = solve8(hs, g)?;
        let step = [
            1.0 - x[0],
            -x[1],
            -x[2],
            -x[3],
            1.0 - x[4],
            -x[5],
            -x[6],
            -x[7],
            1.0,
        ];
        let d = mul(&mul(&from, &step), &to);
        fit.h = mul(&fit.h, &d);
        if !fit.h.iter().all(|v| v.is_finite()) {
            return None;
        }
        let mut moved = 0f64;
        for (sx, sy) in [(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)] {
            let (x, y) = (tl.c[0] + sx * tl.s, tl.c[1] + sy * tl.s);
            let p = crate::geometry::apply(&d, x, y);
            moved = moved.max((p[0] - x).hypot(p[1] - y));
        }
        if moved < 0.01 {
            break;
        }
    }
    Some(fit)
}

/// Coarse-to-fine alignment from `h0` (tracking px), starting at level `start`.
pub fn align(
    team: &Team,
    levels: &[Option<Level>],
    images: &[Pixels],
    h0: &H,
    start: usize,
    iters: &[usize; 4],
    hold: Option<&Hold>,
) -> Option<Fit> {
    let mut h = *h0;
    let mut last = None;
    for l in (0..=start.min(levels.len() - 1).min(images.len() - 1)).rev() {
        let Some(tl) = &levels[l] else { continue };
        let k = (1u32 << l) as f64;
        let (up, down) = (
            [k, 0.0, 0.0, 0.0, k, 0.0, 0.0, 0.0, 1.0],
            [1.0 / k, 0.0, 0.0, 0.0, 1.0 / k, 0.0, 0.0, 0.0, 1.0],
        );
        let f = align_level(
            team,
            tl,
            images[l],
            &mul(&mul(&down, &h), &up),
            iters[l],
            hold,
        )?;
        h = mul(&mul(&up, &f.h), &down);
        last = Some(f);
    }
    last.map(|f| Fit { h, ..f })
}
