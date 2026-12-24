//! BS.1770-4 / EBU R128 loudness (twin of `packages/audio-dsp/src/loudness.ts`). The programme is measured in pieces on
//! the meter's own 100 ms grid (`energies`), put together by `summarize`. K-weighting state is recursive, so a piece
//! warms its filters up on the samples before it: the poles (|z| <= 0.995 at 48 kHz) shrink the missing history below
//! 1e-100 of the signal in a second, and the energies differ from the sequential meter's by rounding only (~1e-16).
const HIST_MIN: f64 = -70.0;
const HIST_STEP: f64 = 0.01;
const HIST_BINS: usize = 9000;
const ST: usize = 30;
const M: usize = 4;
#[derive(Clone, Copy, Debug)]
pub struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
}

fn section(sr: f64, f0: f64, q: f64, n: [f64; 3]) -> Biquad {
    let k = ((std::f64::consts::PI * f0) / sr).tan();
    let a0 = 1.0 + k / q + k * k;
    Biquad {
        b: [
            (n[0] + (n[1] * k) / q + n[2] * k * k) / a0,
            (2.0 * (n[2] * k * k - n[0])) / a0,
            (n[0] - (n[1] * k) / q + n[2] * k * k) / a0,
        ],
        a: [(2.0 * (k * k - 1.0)) / a0, (1.0 - k / q + k * k) / a0],
    }
}

/// The two K-weighting stages at `sr`.
pub fn k_weighting(sr: f64) -> [Biquad; 2] {
    let vh = 10f64.powf(3.999843853973347 / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let pre = section(sr, 1681.974450955533, 0.7071752369554196, [vh, vb, 1.0]);
    let mut rlb = section(sr, 38.13547087602444, 0.5003270373238773, [1.0, 0.0, 0.0]);
    rlb.b = [1.0, -2.0, 1.0];
    [pre, rlb]
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Summary {
    pub integrated: f64,
    pub lra: f64,
    pub true_peak_db: f64,
    pub sample_peak_db: f64,
    pub max_momentary: f64,
    pub max_short_term: f64,
}

fn lufs(e: f64) -> f64 {
    if e <= 0.0 {
        f64::NEG_INFINITY
    } else {
        -0.691 + 10.0 * e.log10()
    }
}

struct Hist {
    count: Vec<f64>,
    energy: Vec<f64>,
}

impl Hist {
    fn new() -> Hist {
        Hist {
            count: vec![0.0; HIST_BINS],
            energy: vec![0.0; HIST_BINS],
        }
    }
    fn bin(l: f64) -> usize {
        (((l - HIST_MIN) / HIST_STEP).floor().max(0.0) as usize).min(HIST_BINS - 1)
    }
    fn add(&mut self, e: f64) {
        let l = lufs(e);
        if l >= HIST_MIN {
            let b = Hist::bin(l);
            self.count[b] += 1.0;
            self.energy[b] += e;
        }
    }
    fn mean_from(&self, from: usize) -> Option<f64> {
        let (mut e, mut n) = (0.0, 0.0);
        for i in from..HIST_BINS {
            e += self.energy[i];
            n += self.count[i];
        }
        (n > 0.0).then(|| e / n)
    }
    fn gate(&self, rel: f64) -> Option<usize> {
        let thr = lufs(self.mean_from(0)?) + rel;
        Some(if thr < HIST_MIN { 0 } else { Hist::bin(thr) })
    }
}

/// BS.1770 weights by channel count (5.1 order L R C LFE Ls Rs).
pub fn weights(channels: usize) -> Vec<f64> {
    match channels {
        5 => vec![1.0, 1.0, 1.0, 1.41, 1.41],
        6 => vec![1.0, 1.0, 1.0, 0.0, 1.41, 1.41],
        8 => vec![1.0, 1.0, 1.0, 0.0, 1.41, 1.41, 1.41, 1.41],
        n => vec![1.0; n],
    }
}

type State = [[f64; 2]; 4]; // s1, s2 of the pre-filter and of the RLB filter, per lane

/// Filters two channels at once; returns each one's sum of squares.
#[inline(always)]
fn feed(k: &[Biquad; 2], st: &mut State, l: &[f32], r: &[f32]) -> [f64; 2] {
    #[inline(always)]
    fn flush(x: f64) -> f64 {
        if x > -1e-30 && x < 1e-30 { 0.0 } else { x }
    }
    let mut acc = [0f64; 2];
    let [p, q] = k;
    let mut s = *st;
    for (a, b) in l.iter().zip(r) {
        let x = [*a as f64, *b as f64];
        for c in 0..2 {
            let y = p.b[0] * x[c] + s[0][c];
            s[0][c] = flush(p.b[1] * x[c] - p.a[0] * y + s[1][c]);
            s[1][c] = flush(p.b[2] * x[c] - p.a[1] * y);
            let z = q.b[0] * y + s[2][c];
            s[2][c] = flush(q.b[1] * y - q.a[0] * z + s[3][c]);
            s[3][c] = flush(q.b[2] * y - q.a[1] * z);
            acc[c] += z * z;
        }
    }
    *st = s;
    acc
}

/// 100 ms sub-block of the meter, in samples.
pub fn sub_block(sr: f64) -> usize {
    crate::limiter::js_round(sr * 0.1).max(1.0) as usize
}

/// The weighted energy of consecutive 100 ms sub-blocks: `planar` holds `warm` samples (the filters settle on them)
/// and then whole sub-blocks.
pub fn energies(sr: f64, planar: &[&[f32]], warm: usize) -> Vec<f64> {
    let sub = sub_block(sr);
    let k = k_weighting(sr);
    let w = weights(planar.len());
    let len = planar.iter().map(|c| c.len()).min().unwrap_or(0);
    let mut e = vec![0f64; len.saturating_sub(warm) / sub];
    if e.is_empty() {
        return e;
    }
    let mut acc = vec![vec![0f64; planar.len()]; e.len()];
    for (p, pair) in planar.chunks(2).enumerate() {
        let (l, r) = (pair[0], pair[pair.len() - 1]);
        let mut st: State = [[0.0; 2]; 4];
        feed(&k, &mut st, &l[..warm], &r[..warm]);
        for (s, acc) in acc.iter_mut().enumerate() {
            let at = warm + s * sub;
            let a = feed(&k, &mut st, &l[at..at + sub], &r[at..at + sub]);
            for (c, v) in a.iter().enumerate().take(pair.len()) {
                acc[2 * p + c] = *v;
            }
        }
    }
    for (v, a) in e.iter_mut().zip(&acc) {
        for (w, a) in w.iter().zip(a) {
            *v += w * a;
        }
    }
    e
}

/// The measurements of a programme from the energies of its sub-blocks and its largest peaks (linear).
pub fn summarize(sr: f64, e: &[f64], true_peak: f64, sample_peak: f64) -> Summary {
    let sub = sub_block(sr);
    let (mut integ, mut lra) = (Hist::new(), Hist::new());
    let (mut max_m, mut max_s) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
    for i in 0..e.len() {
        let win = |n: usize| {
            let mut s = 0.0;
            for d in 0..n.min(i + 1) {
                s += e[i - d];
            }
            s / (n * sub) as f64
        };
        if i + 1 >= M {
            let em = win(M);
            integ.add(em);
            max_m = max_m.max(lufs(em));
        }
        if i + 1 >= ST {
            let es = win(ST);
            lra.add(es);
            max_s = max_s.max(lufs(es));
        }
    }
    let integrated = integ
        .gate(-10.0)
        .and_then(|b| integ.mean_from(b))
        .map_or(f64::NEG_INFINITY, lufs);
    let range = lra.gate(-20.0).map_or(0.0, |start| {
        let n: f64 = lra.count[start..].iter().sum();
        if n == 0.0 {
            return 0.0;
        }
        let pct = |p: f64| {
            let rank = (p * n + 0.5).floor().max(1.0).min(n);
            let mut c = 0.0;
            for i in start..HIST_BINS {
                c += lra.count[i];
                if c >= rank {
                    return HIST_MIN + (i as f64 + 0.5) * HIST_STEP;
                }
            }
            HIST_MIN + (HIST_BINS as f64 - 0.5) * HIST_STEP
        };
        (pct(0.95) - pct(0.1)).max(0.0)
    });
    Summary {
        integrated,
        lra: range,
        true_peak_db: 20.0 * true_peak.log10(),
        sample_peak_db: 20.0 * sample_peak.log10(),
        max_momentary: max_m,
        max_short_term: max_s,
    }
}
