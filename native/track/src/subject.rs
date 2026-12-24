//! The `subject` job (Auto Reframe): where the subject of each frame is, by the saliency of
//! `apps/engine/src/gaps/reframe.ts`: what moves on its own, centre-surround contrast of luma and chroma, skin tones,
//! a weak centre bias; the weighted centroid of the top 15 % of the map. One line `{"subject":[x, y, confidence]}`
//! per frame (0…1 of the picture), with the pixels (`rgb`, base64) of the frames asked for: the engine looks for
//! faces in them.
use crate::decode::{Failure, Span, fail};
use crate::multiversion;
use crate::output::Lines;
use crate::track::stream;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Deserialize)]
pub struct SubjectJob {
    ffmpeg: String,
    /// The frames as rgb24.
    span: Span,
    width: usize,
    height: usize,
    /// Every how many frames the picture itself is wanted too (0: never).
    keep: usize,
}

/// Largest camera move looked for between two frames (px).
const SHIFT: usize = 8;
const SHARE: f64 = 0.15;

multiversion! {
    /// `s += entering − leaving; out = s / n` for the columns of a row.
    fn slide(s: &mut [f64], out: &mut [f32], enter: &[f32], leave: &[f32], n: f64) {
        let w = s.len();
        let (out, enter, leave) = (&mut out[..w], &enter[..w], &leave[..w]);
        for x in 0..w {
            out[x] = (s[x] / n) as f32;
            s[x] += enter[x] as f64 - leave[x] as f64;
        }
    }
}

/// Box blur of a plane (radius `r`, edges repeated).
fn blur(src: &[f32], w: usize, h: usize, r: usize) -> Vec<f32> {
    let n = (2 * r + 1) as f64;
    let mut tmp = vec![0f32; w * h];
    for (row, out) in src.chunks_exact(w).zip(tmp.chunks_exact_mut(w)) {
        let at = |i: usize| row[i.min(w - 1)] as f64;
        let mut s = 0.0;
        for i in 0..=2 * r {
            s += row[i.saturating_sub(r).min(w - 1)] as f64;
        }
        for (x, o) in out.iter_mut().enumerate() {
            *o = (s / n) as f32;
            s += at(x + r + 1) - row[x.saturating_sub(r)] as f64;
        }
    }
    let row = |y: usize| &tmp[y.min(h - 1) * w..][..w];
    let mut s = vec![0f64; w];
    for i in 0..=2 * r {
        for (s, v) in s.iter_mut().zip(row(i.saturating_sub(r))) {
            *s += *v as f64;
        }
    }
    let mut out = vec![0f32; w * h];
    for (y, o) in out.chunks_exact_mut(w).enumerate() {
        slide(&mut s, o, row(y + r + 1), row(y.saturating_sub(r)), n);
    }
    out
}

/// What the subject of a frame, and of the next one, is found from.
struct Picture {
    luma: Vec<f32>,
    /// Luma blurred by one pixel.
    soft: Vec<f32>,
    /// Centre-surround contrast, scaled to its peak.
    contrast: Vec<f32>,
    skin: Vec<f32>,
    /// Blur radius of the map.
    r: usize,
}

fn to_peak(a: &mut [f32]) {
    let m = a.iter().fold(0f32, |m, v| m.max(*v)) as f64;
    if m > 1e-6 {
        a.iter_mut().for_each(|v| *v = (*v as f64 / m) as f32);
    }
}

impl Picture {
    fn new(rgb: &[u8], w: usize, h: usize) -> Picture {
        let n = w * h;
        let mut planes = [(); 3].map(|()| Vec::with_capacity(n));
        let mut skin = Vec::with_capacity(n);
        for p in rgb.as_chunks::<3>().0 {
            let [r, g, b] = p.map(|v| v as f64);
            let y = 0.299 * r + 0.587 * g + 0.114 * b;
            let cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b;
            let cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b;
            for (p, v) in planes.iter_mut().zip([y, cb, cr]) {
                p.push((v / 255.0) as f32);
            }
            let is = (77.0..=127.0).contains(&cb) && (133.0..=173.0).contains(&cr) && y > 40.0;
            skin.push(if is { 1.0 } else { 0.0 });
        }
        let round = |v: f64| (v + 0.5).floor() as usize;
        let (r1, r2) = (round(w as f64 / 64.0).max(1), round(w as f64 / 10.0).max(3));
        let mut contrast = vec![0f32; n];
        for p in &planes {
            let (a, b) = (blur(p, w, h, r1), blur(p, w, h, r2));
            for ((c, a), b) in contrast.iter_mut().zip(&a).zip(&b) {
                *c = (*c as f64 + (*a as f64 - *b as f64).abs()) as f32;
            }
        }
        to_peak(&mut contrast);
        let [luma, _, _] = planes;
        Picture {
            soft: blur(&luma, w, h, 1),
            skin: blur(&skin, w, h, r1),
            luma,
            contrast,
            r: r1,
        }
    }
}

multiversion! {
    /// Σ |cur − prev| of every second pixel, in four partial sums.
    fn row_error(cur: &[f32], prev: &[f32]) -> f64 {
        let mut s = [0f64; 4];
        let (cur, prev) = (cur.as_chunks::<8>(), prev.as_chunks::<8>());
        for (c, p) in cur.0.iter().zip(prev.0) {
            for k in 0..4 {
                s[k] += (c[2 * k] as f64 - p[2 * k] as f64).abs();
            }
        }
        let rest: f64 = cur.1.iter().zip(prev.1).step_by(2).map(|(c, p)| (*c as f64 - *p as f64).abs()).sum();
        s.iter().sum::<f64>() + rest
    }
}

/// The camera's move: the whole-pixel shift that brings `prev` closest to `cur`.
fn dominant_shift(prev: &[f32], cur: &[f32], w: usize, h: usize) -> [i32; 2] {
    let r = SHIFT as i32;
    if w <= 2 * SHIFT || h <= 2 * SHIFT {
        return [0, 0];
    }
    let count = ((h - 2 * SHIFT).div_ceil(2) * (w - 2 * SHIFT).div_ceil(2)) as f64;
    let mut best = (f64::INFINITY, [0, 0]);
    for dy in -r..=r {
        for dx in -r..=r {
            let mut s = 0.0;
            for y in (SHIFT..h - SHIFT).step_by(2) {
                let from = &prev[y * w + SHIFT..(y + 1) * w - SHIFT];
                let at = (y as i32 + dy) as usize * w + (SHIFT as i32 + dx) as usize;
                s += row_error(&cur[at..at + from.len()], from);
            }
            let e = s / count + 1e-4 * (dx.abs() + dy.abs()) as f64;
            if e < best.0 {
                best = (e, [dx, dy]);
            }
        }
    }
    best.1
}

/// Weighted centroid of the top share of a map, and how concentrated it is.
fn top_centroid(map: &[f32], w: usize, h: usize) -> [f64; 3] {
    let mut sorted = map.to_vec();
    let k = (map.len() as f64 * (1.0 - SHARE)).floor() as usize;
    let threshold = *sorted
        .select_nth_unstable_by(k.min(map.len() - 1), f32::total_cmp)
        .1 as f64;
    let above = || {
        map.iter().enumerate().filter_map(move |(i, v)| {
            let v = *v as f64 - threshold;
            (v > 0.0).then_some(((i % w) as f64 + 0.5, (i / w) as f64 + 0.5, v))
        })
    };
    let (sx, sy, sw) = above().fold((0.0, 0.0, 0.0), |(a, b, c), (x, y, v)| {
        (a + v * x, b + v * y, c + v)
    });
    if sw <= 1e-9 {
        return [0.5, 0.5, 0.0];
    }
    let (cx, cy, w, h) = (sx / sw, sy / sw, w as f64, h as f64);
    let spread: f64 = above()
        .map(|(x, y, v)| v * ((x - cx) / w).hypot((y - cy) / h))
        .sum();
    [cx / w, cy / h, (1.0 - spread / sw / 0.35).clamp(0.05, 1.0)]
}

fn subject(prev: Option<&Picture>, cur: &Picture, w: usize, h: usize) -> [f64; 3] {
    let mut motion = vec![0f32; w * h];
    if let Some(prev) = prev {
        let [sx, sy] = dominant_shift(&prev.luma, &cur.luma, w, h);
        for (y, (out, row)) in motion
            .chunks_exact_mut(w)
            .zip(cur.soft.chunks_exact(w))
            .enumerate()
        {
            let from = &prev.soft[(y as i32 - sy).clamp(0, h as i32 - 1) as usize * w..][..w];
            for (x, (o, v)) in out.iter_mut().zip(row).enumerate() {
                *o = (*v as f64 - from[(x as i32 - sx).clamp(0, w as i32 - 1) as usize] as f64)
                    .abs() as f32;
            }
        }
        to_peak(&mut motion);
    }
    let offset = |i: usize, n: usize| {
        let d = (i as f64 + 0.5) / n as f64 - 0.5;
        d * d
    };
    let mut map = Vec::with_capacity(w * h);
    for i in 0..w * h {
        let bias = 0.75 + 0.25 * (-(offset(i % w, w) + offset(i / w, h)) / (2.0 * 0.3 * 0.3)).exp();
        let v = 0.6 * cur.contrast[i] as f64 + 1.4 * motion[i] as f64 + 0.5 * cur.skin[i] as f64;
        map.push((v * bias) as f32);
    }
    top_centroid(&blur(&map, w, h, cur.r), w, h)
}

fn base64(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for c in bytes.chunks(3) {
        let v = c
            .iter()
            .enumerate()
            .fold(0u32, |v, (i, b)| v | (*b as u32) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= c.len() {
                DIGITS[(v >> (18 - 6 * i)) as usize & 63] as char
            } else {
                '='
            });
        }
    }
    out
}

#[derive(Serialize)]
struct SubjectLine {
    subject: [f64; 3],
    #[serde(skip_serializing_if = "Option::is_none")]
    rgb: Option<String>,
}

pub fn run(job: &SubjectJob, out: &Lines) -> Result<(), Failure> {
    let (w, h) = (job.width, job.height);
    if w == 0 || h == 0 || w.saturating_mul(h) > 1 << 24 {
        return Err(fail("VALIDATION_FAILED", "Invalid analysis size"));
    }
    let mut prev: Option<Arc<Picture>> = None;
    let keep = job.keep;
    let mut n = 0;
    let prepare = move |rgb: Vec<u8>| {
        (
            Arc::new(Picture::new(&rgb, w, h)),
            (keep > 0).then_some(rgb),
        )
    };
    stream(&job.ffmpeg, &job.span, w * h * 3, prepare, |(cur, rgb)| {
        let before = prev.replace(cur.clone());
        let rgb = rgb.filter(|_| n % keep == 0);
        n += 1;
        out.compute(move || {
            let subject = subject(before.as_deref(), &cur, w, h);
            serde_json::to_string(&SubjectLine {
                subject,
                rgb: rgb.as_deref().map(base64),
            })
            .expect("plain numbers")
        });
    })
}
