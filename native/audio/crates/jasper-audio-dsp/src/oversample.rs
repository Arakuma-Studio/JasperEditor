//! Polyphase FIR interpolator of the true-peak meter and limiter (twin of `packages/audio-dsp/src/oversample.ts`):
//! 32 taps per phase, Kaiser beta 9, folded mirrored pairs, f64. The convolution is stateless, so blocks run in any
//! order once they can read the 31 samples before them; four consecutive points are computed per step.
use crate::simd_dispatch;

pub const TAPS: usize = 32;
const HALF: usize = TAPS / 2;
const KAISER_BETA: f64 = 9.0;

pub fn true_peak_factor(sample_rate: f64) -> usize {
    if !(sample_rate > 0.0) {
        return 4;
    }
    ((176400.0 / sample_rate - 1e-9).ceil() as usize).max(1)
}

fn bessel_i0(x: f64) -> f64 {
    let (mut sum, mut term) = (1.0, 1.0);
    let q = (x * x) / 4.0;
    for k in 1..200 {
        term *= q / (k * k) as f64;
        sum += term;
        if term < sum * 1e-17 {
            break;
        }
    }
    sum
}

pub struct Bank {
    pub factor: usize,
    pub pairs: usize,
    /// `fold[(j * pairs + k - 1) * 2 + {0: A, 1: B}]`
    pub fold: Vec<f64>,
    pub l1: f64,
}

impl Bank {
    pub fn new(factor: usize) -> Bank {
        let f = factor.max(1);
        let i0b = bessel_i0(KAISER_BETA);
        let mut c = vec![0f64; (f - 1) * TAPS];
        for k in 1..f {
            let u = k as f64 / f as f64;
            let mut sum = 0.0;
            let row = &mut c[(k - 1) * TAPS..k * TAPS];
            for (j, v) in row.iter_mut().enumerate() {
                let t = HALF as f64 - u - j as f64;
                let a = std::f64::consts::PI * t;
                let sinc = if a.abs() < 1e-12 { 1.0 } else { a.sin() / a };
                let r = t / HALF as f64;
                let w = bessel_i0(KAISER_BETA * (1.0 - r * r).max(0.0).sqrt()) / i0b;
                *v = sinc * w;
                sum += sinc * w;
            }
            for v in row.iter_mut() {
                *v /= sum;
            }
        }
        let mut l1 = 1f64;
        for row in c.chunks(TAPS) {
            let mut s = 0.0;
            for v in row {
                s += v.abs();
            }
            if s > l1 {
                l1 = s;
            }
        }
        let pairs = f >> 1;
        let mut fold = vec![0f64; HALF * pairs * 2];
        for k in 1..=pairs {
            for j in 0..HALF {
                let a = c[(k - 1) * TAPS + j];
                let b = c[(k - 1) * TAPS + TAPS - 1 - j];
                fold[(j * pairs + k - 1) * 2] = a + b;
                fold[(j * pairs + k - 1) * 2 + 1] = a - b;
            }
        }
        Bank {
            factor: f,
            pairs,
            fold,
            l1: l1 * (1.0 + 1e-9),
        }
    }
}

simd_dispatch! {
    /// `out[i]` = the largest absolute interpolated value of the window ending at `x[i + 31]` (what the twin's
    /// `pushPeak` returns when that sample is pushed). `x.len() == out.len() + 31`.
    pub fn peaks / peaks_avx2 / peaks_body(bank: &Bank, x: &[f64], out: &mut [f64])
}

#[inline(always)]
fn peaks_body(bank: &Bank, x: &[f64], out: &mut [f64]) {
    let n = out.len();
    assert!(x.len() >= n + TAPS - 1);
    if bank.pairs == 0 {
        for i in 0..n {
            out[i] = x[i + TAPS - 1].abs();
        }
        return;
    }
    const L: usize = 4;
    let mut i = 0;
    while i < n {
        // the last step may overlap the one before (same values)
        let at = if i + L <= n { i } else { n.saturating_sub(L) };
        let w = L.min(n);
        let mut best = [0f64; L];
        for q in 0..bank.pairs {
            let mut p = [0f64; L];
            let mut d = [0f64; L];
            for j in 0..HALF {
                let k = (j * bank.pairs + q) * 2;
                let (ca, cb) = (bank.fold[k], bank.fold[k + 1]);
                // newest sample first: a = x[n - j], b = x[n - 31 + j]
                for l in 0..w {
                    // SAFETY: at + l < n and the window ends at at + l + 31 < x.len()
                    let (a, b) = unsafe {
                        (
                            *x.get_unchecked(at + l + TAPS - 1 - j),
                            *x.get_unchecked(at + l + j),
                        )
                    };
                    p[l] += ca * (a + b);
                    d[l] += cb * (a - b);
                }
            }
            for l in 0..w {
                let v = 0.5 * (p[l].abs() + d[l].abs());
                if v > best[l] {
                    best[l] = v;
                }
            }
        }
        out[at..at + w].copy_from_slice(&best[..w]);
        i += L;
    }
}

simd_dispatch! {
    /// The largest absolute sample.
    pub fn abs_max / abs_max_avx2 / abs_max_body(x: &[f32]) -> f32
}

#[inline(always)]
fn abs_max_body(x: &[f32]) -> f32 {
    let mut m = [0f32; 16];
    let mut it = x.chunks_exact(16);
    for c in &mut it {
        for l in 0..16 {
            let a = c[l].abs();
            m[l] = if a > m[l] { a } else { m[l] };
        }
    }
    let mut r = 0f32;
    for v in m
        .iter()
        .copied()
        .chain(it.remainder().iter().map(|v| v.abs()))
    {
        if v > r {
            r = v;
        }
    }
    r
}

/// The true peak (linear) of a whole programme per channel, the points after the last sample included (silence
/// follows). The programme's sample peak is a lower bound of the result, so only windows that can pass it are
/// convolved.
pub fn true_peak(sample_rate: f64, planar: &[&[f32]]) -> f64 {
    let bank = Bank::new(true_peak_factor(sample_rate));
    let len = planar.first().map_or(0, |c| c.len());
    const B: usize = 1 << 16;
    let nb = len.div_ceil(B).max(1);
    let sample = crate::par::map(nb, |b| {
        planar.iter().fold(0f32, |m, c| {
            m.max(abs_max(&c[(b * B).min(len)..((b + 1) * B).min(len)]))
        })
    })
    .into_iter()
    .fold(0f32, f32::max) as f64;
    let need = sample / bank.l1;
    let tail = HALF;
    let total = len + tail;
    let best = crate::par::map(total.div_ceil(B), |b| {
        let mut best = sample;
        let mut x = Vec::new();
        let mut pk = Vec::new();
        for c in planar {
            let mut t = b * B;
            let end = ((b + 1) * B).min(total);
            while t < end {
                let e = (t + 256).min(end);
                let lo = t.saturating_sub(TAPS - 1);
                let hi = e.min(len);
                if lo < hi && abs_max(&c[lo..hi]) as f64 * bank.l1 > sample && need > 0.0 {
                    window(c, t, e, &mut x);
                    pk.resize(e - t, 0.0);
                    peaks(&bank, &x, &mut pk);
                    for v in &pk {
                        if *v > best {
                            best = *v;
                        }
                    }
                }
                t = e;
            }
        }
        best
    });
    best.into_iter().fold(sample, f64::max)
}

/// `x` = the samples `[from - 31, to)` of `c` as f64, silence outside it.
pub fn window(c: &[f32], from: usize, to: usize, x: &mut Vec<f64>) {
    let n = to - from + TAPS - 1;
    x.clear();
    x.resize(n, 0.0);
    let first = from as isize - (TAPS as isize - 1);
    let lo = first.max(0) as usize;
    let hi = to.min(c.len());
    if hi > lo {
        let at = (lo as isize - first) as usize;
        for (d, s) in x[at..at + hi - lo].iter_mut().zip(&c[lo..hi]) {
            *d = *s as f64;
        }
    }
}
