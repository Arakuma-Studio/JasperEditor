//! The `scenes` job (Scene Edit Detection): how much each frame differs from the one before, and the flash test of
//! the frames that differ enough. The measures are those of `packages/project/src/time-remap/scenes.ts` and
//! `flow.ts` to the last bit (after effectcraft's `cuts.rs` and `flow.rs`, licenses/ported/time-effectcraft.md); which frames
//! become cuts is decided there. One line `{"score","flash"}` per frame.
use crate::decode::{Failure, Span, fail};
use crate::multiversion;
use crate::output::Lines;
use crate::track::stream;
use serde::Deserialize;
use std::collections::VecDeque;
use std::sync::Arc;

#[derive(Deserialize)]
pub struct ScenesJob {
    ffmpeg: String,
    /// The frames as rgba.
    span: Span,
    width: usize,
    height: usize,
    /// Score from which a frame is a candidate for a cut.
    threshold: f64,
}

const BINS: usize = 4;
/// Long side of the motion thumbnail.
const THUMB: usize = 96;
const BLOCK: usize = 8;
const RADIUS: i32 = 4;
const MAX_LEVELS: usize = 4;

struct Plane {
    w: usize,
    h: usize,
    d: Vec<f32>,
}
impl Plane {
    /// 2×2 box reduction.
    fn half(&self) -> Plane {
        let (w, h) = (self.w / 2, self.h / 2);
        let at = |x: usize, y: usize| self.d[y * self.w + x] as f64;
        let cell =
            |x: usize, y: usize| (at(x, y) + at(x + 1, y) + at(x, y + 1) + at(x + 1, y + 1)) * 0.25;
        let d = (0..h)
            .flat_map(|y| (0..w).map(move |x| (2 * x, 2 * y)))
            .map(|(x, y)| cell(x, y) as f32)
            .collect();
        Plane { w, h, d }
    }
}

/// What two frames are compared by: a joint RGB histogram, and a small luma picture with its pyramid.
struct Signature {
    hist: [f32; BINS * BINS * BINS],
    luma: Vec<Plane>,
}

impl Signature {
    fn new(px: &[u8], w: usize, h: usize) -> Signature {
        let n = w * h;
        let mut hist = [0f32; BINS * BINS * BINS];
        // Each channel splits its weight between the two nearest bin centres.
        let split: Vec<(usize, f64)> = (0..256)
            .map(|v| {
                let p = (v as f64 / 255.0 * BINS as f64).clamp(0.5, BINS as f64 - 0.5) - 0.5;
                let i = (p.floor() as usize).min(BINS - 2);
                (i, p - i as f64)
            })
            .collect();
        let px = px.as_chunks::<4>().0;
        for p in px {
            let [(r, wr), (g, wg), (b, wb)] = [0, 1, 2].map(|c| split[p[c] as usize]);
            for (r, wr) in [(r, 1.0 - wr), (r + 1, wr)] {
                if wr == 0.0 {
                    continue;
                }
                for (g, wg) in [(g, wr * (1.0 - wg)), (g + 1, wr * wg)] {
                    if wg == 0.0 {
                        continue;
                    }
                    let at = r * BINS * BINS + g * BINS + b;
                    hist[at] = (hist[at] as f64 + wg * (1.0 - wb)) as f32;
                    hist[at + 1] = (hist[at + 1] as f64 + wg * wb) as f32;
                }
            }
        }
        hist = hist.map(|v| (v as f64 / n as f64) as f32);
        let long = w.max(h);
        let s = if long > THUMB {
            THUMB as f64 / long as f64
        } else {
            1.0
        };
        let side = |v: usize| ((v as f64 * s + 0.5).floor() as usize).max(8);
        let (tw, th) = (side(w), side(h));
        let range = |i: usize, t: usize, n: usize| {
            let from = i * n / t;
            from..((i + 1) * n / t).max(from + 1).min(n)
        };
        let mut d = Vec::with_capacity(tw * th);
        for y in 0..th {
            for x in 0..tw {
                let (mut sum, mut count) = (0.0, 0);
                for row in range(y, th, h) {
                    for p in &px[row * w..][range(x, tw, w)] {
                        sum += 0.2126 * p[0] as f64 + 0.7152 * p[1] as f64 + 0.0722 * p[2] as f64;
                        count += 1;
                    }
                }
                d.push((sum / count as f64 / 255.0) as f32);
            }
        }
        let mut luma = vec![Plane { w: tw, h: th, d }];
        while luma.len() < MAX_LEVELS
            && luma[luma.len() - 1].w / 2 >= BLOCK * 2
            && luma[luma.len() - 1].h / 2 >= BLOCK * 2
        {
            luma.push(luma[luma.len() - 1].half());
        }
        Signature { hist, luma }
    }
}

/// Sum of absolute differences of the block of `a` at (`x`, `y`) and the block of `b` displaced by (`dx`, `dy`);
/// positions outside a picture read its edge.
#[inline(always)]
fn sad(a: &Plane, b: &Plane, x: usize, y: usize, side: usize, dx: i32, dy: i32) -> f64 {
    let (bx, by) = (x as i32 + dx, y as i32 + dy);
    let s = side as i32;
    if x + side <= a.w
        && y + side <= a.h
        && bx >= 0
        && by >= 0
        && bx + s <= a.w as i32
        && by + s <= a.h as i32
    {
        // Differences of 8-bit averages are exact in double precision: their sum does not depend on the order.
        let mut lanes = [0f64; 4];
        for r in 0..side {
            let p = &a.d[(y + r) * a.w + x..][..side];
            let q = &b.d[(by as usize + r) * a.w + bx as usize..][..side];
            for (p, q) in p.as_chunks::<4>().0.iter().zip(q.as_chunks::<4>().0) {
                for k in 0..4 {
                    lanes[k] += (p[k] as f64 - q[k] as f64).abs();
                }
            }
        }
        return lanes.iter().sum();
    }
    let at = |p: &Plane, x: i32, y: i32| {
        p.d[y.clamp(0, a.h as i32 - 1) as usize * a.w + x.clamp(0, a.w as i32 - 1) as usize] as f64
    };
    let mut sum = 0.0;
    for r in 0..s {
        for c in 0..s {
            sum += (at(a, x as i32 + c, y as i32 + r) - at(b, bx + c, by + r)).abs();
        }
    }
    sum
}

multiversion! {
    /// Block-matching flow from pyramid `a` to pyramid `b`: a vector per tile, `cols` in a row.
    fn block_flow(a: &[Plane], b: &[Plane], cols: usize, rows: usize) -> Vec<[f32; 2]> {
        let n = cols * rows;
        let mut cur = vec![[0i32; 2]; n];
        for level in (0..a.len()).rev() {
            let side = (BLOCK >> level).max(4);
            let top = level + 1 == a.len();
            let r = if top { RADIUS } else { 1 };
            let prev = cur.clone();
            for (i, out) in cur.iter_mut().enumerate() {
                let (c, row) = (i % cols, i / cols);
                let (x, y) = ((c * BLOCK) >> level, (row * BLOCK) >> level);
                let mut seeds = [[0i32; 2]; 6];
                let mut count = 1;
                if !top {
                    for (dc, dr) in [(0i32, 0i32), (-1, 0), (1, 0), (0, -1), (0, 1)] {
                        let (nc, nr) = (c as i32 + dc, row as i32 + dr);
                        if nc >= 0 && nr >= 0 && nc < cols as i32 && nr < rows as i32 {
                            seeds[count] = prev[nr as usize * cols + nc as usize].map(|v| v * 2);
                            count += 1;
                        }
                    }
                }
                let seeds = &mut seeds[..count];
                seeds.sort_unstable();
                let mut best = (f64::INFINITY, [0i32; 2]);
                for (k, s) in seeds.iter().enumerate() {
                    if k > 0 && *s == seeds[k - 1] {
                        continue;
                    }
                    for dy in -r..=r {
                        for dx in -r..=r {
                            let v = [s[0] + dx, s[1] + dy];
                            let e = sad(&a[level], &b[level], x, y, side, v[0], v[1]) + 1e-4 * (v[0].abs() + v[1].abs()) as f64;
                            if e < best.0 {
                                best = (e, v);
                            }
                        }
                    }
                }
                *out = best.1;
            }
        }
        // Sub-pixel parabola, then a 3×3 median of each component.
        let fit = |em: f64, e0: f64, ep: f64| {
            let den = em - 2.0 * e0 + ep;
            if den > 1e-6 { ((0.5 * (em - ep)) / den).clamp(-0.5, 0.5) } else { 0.0 }
        };
        let fine: Vec<[f32; 2]> = cur
            .iter()
            .enumerate()
            .map(|(i, [dx, dy])| {
                let e = |x: i32, y: i32| sad(&a[0], &b[0], i % cols * BLOCK, i / cols * BLOCK, BLOCK, dx + x, dy + y);
                let e0 = e(0, 0);
                [(*dx as f64 + fit(e(-1, 0), e0, e(1, 0))) as f32, (*dy as f64 + fit(e(0, -1), e0, e(0, 1))) as f32]
            })
            .collect();
        (0..n)
            .map(|i| {
                let (c, r) = (i % cols, i / cols);
                let mut near = [[0f32; 9]; 2];
                let mut count = 0;
                for row in r.saturating_sub(1)..(r + 2).min(rows) {
                    for col in c.saturating_sub(1)..(c + 2).min(cols) {
                        for k in 0..2 {
                            near[k][count] = fine[row * cols + col][k];
                        }
                        count += 1;
                    }
                }
                near.map(|mut v| {
                    v[..count].sort_unstable_by(f32::total_cmp);
                    v[count >> 1]
                })
            })
            .collect()
    }
}

/// The two grid cells around `v` and the fraction between them, inside `0..n`.
fn between(v: f64, n: usize) -> (usize, usize, f64) {
    let f = v.min((n - 1) as f64).max(0.0);
    let i = f.floor() as usize;
    (i, (i + 1).min(n - 1), f - i as f64)
}

/// Dissimilarity of two frames, 0 (same) … 1 (unrelated): the histogram distance times what motion leaves
/// unexplained.
fn dissimilarity(a: &Signature, b: &Signature) -> f64 {
    let h = a
        .hist
        .iter()
        .zip(&b.hist)
        .map(|(p, q)| (*p as f64 - *q as f64).abs())
        .sum::<f64>()
        * 0.5;
    let (from, to) = (&a.luma[0], &b.luma[0]);
    let (w, height) = (to.w, to.h);
    let (cols, rows) = (w.div_ceil(BLOCK), height.div_ceil(BLOCK));
    let flow = block_flow(&b.luma, &a.luma, cols, rows);
    let mix = |a: f64, b: f64, t: f64| a + (b - a) * t;
    let mut err = 0.0;
    for y in 0..height {
        let (r0, r1, ty) = between((y as f64 + 0.5) / BLOCK as f64 - 0.5, rows);
        for x in 0..w {
            let (c0, c1, tx) = between((x as f64 + 0.5) / BLOCK as f64 - 0.5, cols);
            let v = [0, 1].map(|k| {
                let at = |r: usize, c: usize| flow[r * cols + c][k] as f64;
                mix(
                    mix(at(r0, c0), at(r0, c1), tx),
                    mix(at(r1, c0), at(r1, c1), tx),
                    ty,
                )
            });
            let (x0, x1, sx) = between(x as f64 + 0.5 + v[0] - 0.5, w);
            let (y0, y1, sy) = between(y as f64 + 0.5 + v[1] - 0.5, height);
            let at = |x: usize, y: usize| from.d[y * w + x] as f64;
            let was = mix(
                mix(at(x0, y0), at(x1, y0), sx),
                mix(at(x0, y1), at(x1, y1), sx),
                sy,
            );
            err += (was - to.d[y * w + x] as f64).abs();
        }
    }
    (h * f64::min(1.0, err / (w * height) as f64 * 4.0)).sqrt()
}

/// Signatures of frames i − 3 … i + 2 of a frame i (none outside the clip).
type Around = [Option<Arc<Signature>>; 6];
const HERE: usize = 3;

/// The score of a frame, and whether it begins or ends a flash (`sceneFlashTest`), asked of candidates only.
fn judge(s: &Around, threshold: f64) -> (f64, bool) {
    let compare = |a: usize, b: usize| {
        s[a].as_ref()
            .zip(s[b].as_ref())
            .map(|(a, b)| dissimilarity(a, b))
    };
    let score = compare(HERE - 1, HERE).unwrap_or(0.0);
    let near = |a: usize, b: usize| compare(a, b).is_some_and(|d| d < threshold * 0.5);
    let (before, here) = (HERE - 1, HERE);
    let flash = score >= threshold
        && (near(before, 4) || near(before, 5) || near(here, 1) || near(here, 0));
    (score, flash)
}

pub fn run(job: &ScenesJob, out: &Lines) -> Result<(), Failure> {
    let (w, h, threshold) = (job.width, job.height, job.threshold);
    if w == 0 || h == 0 || w.saturating_mul(h) > 1 << 24 {
        return Err(fail("VALIDATION_FAILED", "Invalid analysis size"));
    }
    let mut around: VecDeque<Option<Arc<Signature>>> = vec![None; 6].into();
    let mut enter = |s: Option<Arc<Signature>>| {
        around.pop_front();
        around.push_back(s);
        if around[HERE].is_some() {
            let around: Around = std::array::from_fn(|i| around[i].clone());
            out.compute(move || {
                let (score, flash) = judge(&around, threshold);
                serde_json::json!({ "score": score, "flash": flash }).to_string()
            });
        }
    };
    let sign = move |px: Vec<u8>| Arc::new(Signature::new(&px, w, h));
    stream(&job.ffmpeg, &job.span, w * h * 4, sign, |s| enter(Some(s)))?;
    enter(None);
    enter(None);
    Ok(())
}
