//! Pyramidal Lucas–Kanade of sparse points: a port of OpenCV 4.12 `calcOpticalFlowPyrLK`
//! (modules/video/src/lkpyramid.cpp, Apache-2.0; licenses/ported/opencv-tracking.md) with the same fixed-point
//! arithmetic. Differences: the derivatives are computed per window instead of per image, and the sums are exact
//! integers where OpenCV rounds them to single precision.
use crate::image::Img;
use crate::team::{Slots, Team};

#[derive(Clone, Copy)]
pub struct LkParams {
    /// Window side (odd, at most 31).
    pub win: usize,
    /// Iterations per level.
    pub iters: usize,
    pub eps: f32,
}

pub const MAX_WIN: usize = 31;
/// Row length of the window buffers: `MAX_WIN` rounded up to whole vectors.
const LANES: usize = 32;
const W_BITS: i32 = 14;
const FLT_SCALE: f32 = 1.0 / (1 << 20) as f32;
const MIN_EIG: f32 = 1e-4;

/// The previous image's window: intensities (×32) and derivatives. Lanes beyond the window hold zeros.
struct Window {
    i: [[i16; LANES]; MAX_WIN],
    dx: [[i16; LANES]; MAX_WIN],
    dy: [[i16; LANES]; MAX_WIN],
}

/// `(1 − a)(1 − b), a(1 − b), (1 − a) b, a b` in 14-bit fixed point.
#[inline(always)]
fn weights(a: f32, b: f32) -> [i32; 4] {
    let one = (1 << W_BITS) as f32;
    let w00 = ((1.0 - a) * (1.0 - b) * one).round_ties_even() as i32;
    let w01 = (a * (1.0 - b) * one).round_ties_even() as i32;
    let w10 = ((1.0 - a) * b * one).round_ties_even() as i32;
    [w00, w01, w10, (1 << W_BITS) - w00 - w01 - w10]
}

/// Fills the window at (`x`, `y`) of `im` and returns the sums of dx·dx, dx·dy, dy·dy.
#[inline(always)]
fn fill_window(
    im: &Img,
    x: isize,
    y: isize,
    w: [i32; 4],
    win: usize,
    out: &mut Window,
) -> [i64; 3] {
    // Scharr derivatives of the (win + 1)² pixels the interpolation reads; zero outside the picture.
    let mut gx = [[0i16; LANES + 1]; MAX_WIN + 1];
    let mut gy = [[0i16; LANES + 1]; MAX_WIN + 1];
    let x0 = (-x).clamp(0, win as isize + 1) as usize;
    let x1 = (im.w as isize - x).clamp(0, win as isize + 1) as usize;
    for r in 0..=win {
        let py = y + r as isize;
        if py < 0 || py >= im.h as isize || x0 >= x1 {
            continue;
        }
        let (a, b, c) = (
            im.from(x - 1, py - 1),
            im.from(x - 1, py),
            im.from(x - 1, py + 1),
        );
        let (a, b, c) = (&a[..LANES + 3], &b[..LANES + 3], &c[..LANES + 3]);
        let (gx, gy) = (&mut gx[r], &mut gy[r]);
        for k in x0..x1 {
            let v = |i: usize| (a[i] as i16 + c[i] as i16) * 3 + b[i] as i16 * 10;
            let d = |i: usize| c[i] as i16 - a[i] as i16;
            gx[k] = v(k + 2) - v(k);
            gy[k] = (d(k + 2) + d(k)) * 3 + d(k + 1) * 10;
        }
    }
    let mut sums = [0i64; 3];
    let round_i = 1 << (W_BITS - 5 - 1);
    let round_d = 1 << (W_BITS - 1);
    for r in 0..win {
        let (p, q) = (im.from(x, y + r as isize), im.from(x, y + r as isize + 1));
        let (p, q) = (&p[..LANES + 1], &q[..LANES + 1]);
        let (oi, ox, oy) = (&mut out.i[r], &mut out.dx[r], &mut out.dy[r]);
        let mix = |g: &[[i16; LANES + 1]; MAX_WIN + 1], k: usize| {
            (g[r][k] as i32 * w[0]
                + g[r][k + 1] as i32 * w[1]
                + g[r + 1][k] as i32 * w[2]
                + g[r + 1][k + 1] as i32 * w[3]
                + round_d)
                >> W_BITS
        };
        let mut s = [0i32; 3];
        for k in 0..win {
            let v = p[k] as i32 * w[0]
                + p[k + 1] as i32 * w[1]
                + q[k] as i32 * w[2]
                + q[k + 1] as i32 * w[3];
            oi[k] = ((v + round_i) >> (W_BITS - 5)) as i16;
            let (dx, dy) = (mix(&gx, k), mix(&gy, k));
            ox[k] = dx as i16;
            oy[k] = dy as i16;
            s[0] += dx * dx;
            s[1] += dx * dy;
            s[2] += dy * dy;
        }
        for k in win..LANES {
            ox[k] = 0;
            oy[k] = 0;
        }
        for (t, v) in sums.iter_mut().zip(s) {
            *t += v as i64;
        }
    }
    sums
}

/// Sums of (J − I)·dx and (J − I)·dy over the window at (`x`, `y`) of `im`.
#[inline(always)]
fn mismatch_scalar(im: &Img, x: isize, y: isize, w: [i32; 4], win: usize, t: &Window) -> [i64; 2] {
    let round = 1 << (W_BITS - 5 - 1);
    let mut sums = [0i64; 2];
    for r in 0..win {
        let (p, q) = (im.from(x, y + r as isize), im.from(x, y + r as isize + 1));
        let (p, q) = (&p[..LANES + 1], &q[..LANES + 1]);
        let mut s = [0i32; 2];
        for k in 0..win {
            let v = p[k] as i32 * w[0]
                + p[k + 1] as i32 * w[1]
                + q[k] as i32 * w[2]
                + q[k + 1] as i32 * w[3];
            let d = ((v + round) >> (W_BITS - 5)) - t.i[r][k] as i32;
            s[0] += d * t.dx[r][k] as i32;
            s[1] += d * t.dy[r][k] as i32;
        }
        sums[0] += s[0] as i64;
        sums[1] += s[1] as i64;
    }
    sums
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
fn mismatch_avx2(im: &Img, x: isize, y: isize, w: [i32; 4], win: usize, t: &Window) -> [i64; 2] {
    use std::arch::x86_64::*;
    let pair = |a: i32, b: i32| _mm256_set1_epi32((a & 0xffff) | (b << 16));
    let (w0, w1) = (pair(w[0], w[1]), pair(w[2], w[3]));
    let round = _mm256_set1_epi32(1 << (W_BITS - 5 - 1));
    let mut wide = [_mm256_setzero_si256(); 2];
    let widen = |acc: &mut __m256i, s: __m256i| {
        let lo = _mm256_cvtepi32_epi64(_mm256_castsi256_si128(s));
        let hi = _mm256_cvtepi32_epi64(_mm256_extracti128_si256::<1>(s));
        *acc = _mm256_add_epi64(*acc, _mm256_add_epi64(lo, hi));
    };
    let mut sum = [_mm256_setzero_si256(); 2];
    for r in 0..win {
        let p = &im.from(x, y + r as isize)[..LANES + 1];
        let q = &im.from(x, y + r as isize + 1)[..LANES + 1];
        let mut k = 0;
        while k < win {
            // SAFETY: k + 17 ≤ LANES + 1 for the pixels and k + 16 ≤ LANES for the window rows (win ≤ 31).
            let (a, b, c, d, i, dx, dy) = unsafe {
                let px = |s: &[u8], o: usize| {
                    _mm256_cvtepu8_epi16(_mm_loadu_si128(s.as_ptr().add(o) as *const __m128i))
                };
                let wi = |s: &[i16; LANES]| _mm256_loadu_si256(s.as_ptr().add(k) as *const __m256i);
                (
                    px(p, k),
                    px(p, k + 1),
                    px(q, k),
                    px(q, k + 1),
                    wi(&t.i[r]),
                    wi(&t.dx[r]),
                    wi(&t.dy[r]),
                )
            };
            let half = |ab: __m256i, cd: __m256i| {
                let s = _mm256_add_epi32(_mm256_madd_epi16(ab, w0), _mm256_madd_epi16(cd, w1));
                _mm256_srai_epi32::<{ W_BITS - 5 }>(_mm256_add_epi32(s, round))
            };
            let lo = half(_mm256_unpacklo_epi16(a, b), _mm256_unpacklo_epi16(c, d));
            let hi = half(_mm256_unpackhi_epi16(a, b), _mm256_unpackhi_epi16(c, d));
            let diff = _mm256_sub_epi16(_mm256_packs_epi32(lo, hi), i);
            sum[0] = _mm256_add_epi32(sum[0], _mm256_madd_epi16(diff, dx));
            sum[1] = _mm256_add_epi32(sum[1], _mm256_madd_epi16(diff, dy));
            k += 16;
        }
        // Two vectors a row add at most 2 · 2 · 8160 · 4080 to a lane: 8 rows stay below 2³¹.
        if r % 8 == 7 {
            widen(&mut wide[0], sum[0]);
            widen(&mut wide[1], sum[1]);
            sum = [_mm256_setzero_si256(); 2];
        }
    }
    widen(&mut wide[0], sum[0]);
    widen(&mut wide[1], sum[1]);
    wide.map(|v| {
        let mut o = [0i64; 4];
        // SAFETY: `o` holds 32 bytes.
        unsafe { _mm256_storeu_si256(o.as_mut_ptr() as *mut __m256i, v) };
        o.iter().sum()
    })
}

#[inline(always)]
fn track_point(
    prev: &[Img],
    next: &[Img],
    p: [f32; 2],
    init: Option<[f32; 2]>,
    o: &LkParams,
    avx2: bool,
) -> Option<[f32; 2]> {
    let win = o.win;
    let half = (win as i32 - 1) as f32 * 0.5;
    let eps = o.eps.clamp(0.0, 10.0);
    let eps2 = (eps as f64) * (eps as f64);
    let top = prev.len().min(next.len()) - 1;
    let mut t = Window {
        i: [[0; LANES]; MAX_WIN],
        dx: [[0; LANES]; MAX_WIN],
        dy: [[0; LANES]; MAX_WIN],
    };
    let mut cur = [0f32; 2];
    let mut ok = true;
    for level in (0..=top).rev() {
        let (i, j) = (&prev[level], &next[level]);
        let s = 1.0 / (1u32 << level) as f32;
        let mut at = [p[0] * s, p[1] * s];
        if level == top {
            cur = init.map_or(at, |q| [q[0] * s, q[1] * s]);
        } else {
            cur = [cur[0] * 2.0, cur[1] * 2.0];
        }
        at = [at[0] - half, at[1] - half];
        let outside = |x: f32, y: f32, im: &Img| {
            let n = win as f32;
            !(x >= -n && y >= -n && x < im.w as f32 && y < im.h as f32)
        };
        let (fx, fy) = (at[0].floor(), at[1].floor());
        if outside(fx, fy, i) {
            ok &= level != 0;
            continue;
        }
        let w = weights(at[0] - fx, at[1] - fy);
        let a =
            fill_window(i, fx as isize, fy as isize, w, win, &mut t).map(|v| v as f32 * FLT_SCALE);
        let [a11, a12, a22] = a;
        let mut d = a11 * a22 - a12 * a12;
        let min_eig = (a22 + a11 - ((a11 - a22) * (a11 - a22) + 4.0 * a12 * a12).sqrt())
            / (2 * win * win) as f32;
        if min_eig < MIN_EIG || d < f32::EPSILON {
            ok &= level != 0;
            continue;
        }
        d = 1.0 / d;
        let mut n = [cur[0] - half, cur[1] - half];
        let mut before = [0f32; 2];
        for it in 0..o.iters {
            let (fx, fy) = (n[0].floor(), n[1].floor());
            if outside(fx, fy, j) {
                ok &= level != 0;
                break;
            }
            let w = weights(n[0] - fx, n[1] - fy);
            #[cfg(target_arch = "x86_64")]
            let b = if avx2 {
                // SAFETY: `avx2` is the CPU's answer.
                unsafe { mismatch_avx2(j, fx as isize, fy as isize, w, win, &t) }
            } else {
                mismatch_scalar(j, fx as isize, fy as isize, w, win, &t)
            };
            #[cfg(not(target_arch = "x86_64"))]
            let b = {
                let _ = avx2;
                mismatch_scalar(j, fx as isize, fy as isize, w, win, &t)
            };
            let [b1, b2] = b.map(|v| v as f32 * FLT_SCALE);
            let delta = [(a12 * b2 - a22 * b1) * d, (a12 * b1 - a11 * b2) * d];
            n = [n[0] + delta[0], n[1] + delta[1]];
            cur = [n[0] + half, n[1] + half];
            if delta[0] as f64 * delta[0] as f64 + delta[1] as f64 * delta[1] as f64 <= eps2 {
                break;
            }
            if it > 0 && (delta[0] + before[0]).abs() < 0.01 && (delta[1] + before[1]).abs() < 0.01
            {
                cur = [cur[0] - delta[0] * 0.5, cur[1] - delta[1] * 0.5];
                break;
            }
            before = delta;
        }
    }
    let last = [cur[0] - half, cur[1] - half].map(f32::floor);
    let n = win as f32;
    let b = &next[0];
    ok &= last[0] >= -n && last[1] >= -n && last[0] < b.w as f32 && last[1] < b.h as f32;
    ok.then_some(cur)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
fn track_point_avx2(
    prev: &[Img],
    next: &[Img],
    p: [f32; 2],
    init: Option<[f32; 2]>,
    o: &LkParams,
) -> Option<[f32; 2]> {
    track_point(prev, next, p, init, o, true)
}

/// Where `p` of `prev` is in `next` (pyramids of `lk_pyramid`), from `init` when given.
pub fn follow(
    prev: &[Img],
    next: &[Img],
    p: [f32; 2],
    init: Option<[f32; 2]>,
    o: &LkParams,
) -> Option<[f32; 2]> {
    assert!(o.win <= MAX_WIN && o.win % 2 == 1 && o.win > 2);
    #[cfg(target_arch = "x86_64")]
    if std::arch::is_x86_feature_detected!("avx2") {
        // SAFETY: the CPU has AVX2.
        return unsafe { track_point_avx2(prev, next, p, init, o) };
    }
    track_point(prev, next, p, init, o, false)
}

/// Points followed forward and back: the new position and the distance of the way back from the start.
pub fn follow_checked(
    team: &Team,
    prev: &[Img],
    next: &[Img],
    pts: &[[f32; 2]],
    o: &LkParams,
) -> Vec<Option<([f32; 2], f64)>> {
    let mut out = vec![None; pts.len()];
    let slots = Slots::new(&mut out);
    team.blocks(pts.len(), 8, |_, r| {
        for i in r {
            let p = pts[i];
            let hit = follow(prev, next, p, None, o).and_then(|q| {
                follow(next, prev, q, None, o).map(|b| {
                    (
                        q,
                        ((b[0] as f64) - p[0] as f64).hypot(b[1] as f64 - p[1] as f64),
                    )
                })
            });
            // SAFETY: each point belongs to one block.
            unsafe { *slots.get(i) = hit };
        }
    });
    out
}
