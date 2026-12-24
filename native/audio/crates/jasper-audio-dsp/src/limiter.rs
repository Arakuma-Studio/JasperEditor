//! Look-ahead true-peak limiter (twin of `packages/audio-dsp/src/limiter.ts`), in two forms:
//! `Limiter` steps sample by sample (the reference of the tests); `Chain` runs blocks of a programme on every core.
//!
//! What is sequential in the limiter, and how `Chain::run` cuts it:
//! - required gain `r[t]`: a function of the 32 samples before `t`, stateless;
//! - held gain `m[t]`: the minimum of the last `window` values of `r`, stateless;
//! - release `rel[t]`: recursive. It is `m[t]` whenever `m` falls under it, and otherwise a contraction towards `m`, so
//!   a run started from the wrong value meets the true one. Each block starts `WARMUP` samples early from 1; the
//!   value it reaches is compared with the one the block before ended with and, when they differ, the block is run
//!   again from that value until both meet, until every block starts from the end of the one before;
//! - moving average: a running sum, which every block adds up anew (the twin does every 65,536 samples: the sums differ
//!   by their rounding, 1e-13).
//!
//! What a block hands to the next is the release's last values (`Limited::state`): a block's output is a function of
//! that state and of the programme under it, wherever the block lies, so blocks can be kept and only the changed ones
//! run again.
use crate::oversample::{Bank, TAPS, abs_max, peaks, true_peak_factor};
use crate::{par, simd_dispatch};

const DET_DELAY: usize = TAPS / 2;
const GUARD: usize = 8;
/// The twin's `RESUM_INTERVAL`, and the usual length of a block.
pub const BLOCK: usize = 1 << 16;
const WARMUP: usize = 12_000;
const HOP: usize = 64;

#[derive(Clone, Copy, Debug)]
pub struct Params {
    pub ceiling_db: f64,
    pub lookahead_ms: f64,
    pub release_ms: f64,
}

#[derive(Clone, Copy)]
struct Setup {
    ceiling: f64,
    attack: usize,
    window: usize,
    latency: usize,
    rel: f64,
}

/// `Math.round` of JS (ties towards +infinity).
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

impl Setup {
    fn new(sr: f64, p: Params) -> Setup {
        let attack = js_round((p.lookahead_ms.clamp(1.0, 20.0) * sr) / 1000.0).max(1.0) as usize;
        Setup {
            ceiling: 10f64.powf(p.ceiling_db / 20.0),
            attack,
            window: attack + TAPS - 1 + 2 * GUARD,
            latency: attack + TAPS - 2 + GUARD,
            rel: 1.0 - (-1.0 / ((p.release_ms * sr) / 1000.0).max(1.0)).exp(),
        }
    }
}

/// Sliding minimum over the last `window` pushed values.
struct MinWindow {
    idx: Vec<u64>,
    val: Vec<f64>,
    head: usize,
    tail: usize,
    window: u64,
}

impl MinWindow {
    fn new(window: usize) -> MinWindow {
        let cap = (window + 1).next_power_of_two();
        MinWindow {
            idx: vec![0; cap],
            val: vec![0.0; cap],
            head: 0,
            tail: 0,
            window: window as u64,
        }
    }
    #[inline(always)]
    fn push(&mut self, t: u64, r: f64) -> f64 {
        let mask = self.idx.len() - 1;
        while self.tail > self.head && self.val[(self.tail - 1) & mask] >= r {
            self.tail -= 1;
        }
        self.idx[self.tail & mask] = t;
        self.val[self.tail & mask] = r;
        self.tail += 1;
        while self.idx[self.head & mask] + self.window <= t {
            self.head += 1;
        }
        self.val[self.head & mask]
    }
}

/// The streaming limiter: output delayed by `latency` samples.
pub struct Limiter {
    s: Setup,
    bank: Bank,
    hist: Vec<Vec<f64>>,
    delay: Vec<Vec<f32>>,
    pos: usize,
    t: u64,
    min: MinWindow,
    rel: f64,
    boxed: Vec<f64>,
    box_pos: usize,
    box_sum: f64,
    since: usize,
    pub gain: f64,
}

impl Limiter {
    pub fn new(sr: f64, channels: usize, p: Params) -> Limiter {
        let s = Setup::new(sr, p);
        Limiter {
            s,
            bank: Bank::new(true_peak_factor(sr)),
            hist: vec![vec![0.0; TAPS]; channels],
            delay: vec![vec![0.0; s.latency + 1]; channels],
            pos: 0,
            t: 0,
            min: MinWindow::new(s.window),
            rel: 1.0,
            boxed: vec![1.0; s.attack],
            box_pos: 0,
            box_sum: s.attack as f64,
            since: 0,
            gain: 1.0,
        }
    }
    pub fn latency(&self) -> usize {
        self.s.latency
    }
    pub fn process(&mut self, planar: &mut [&mut [f32]]) {
        let n = planar.iter().map(|c| c.len()).min().unwrap_or(0);
        let dlen = self.s.latency + 1;
        for i in 0..n {
            let mut det = 0f64;
            for (c, ch) in planar.iter().enumerate() {
                let x = ch[i];
                let h = &mut self.hist[c];
                h.copy_within(1.., 0);
                h[TAPS - 1] = x as f64;
                self.delay[c][self.pos] = x;
                let mut pk = [0f64];
                peaks(&self.bank, h, &mut pk);
                let a = self.delay[c][(self.pos + dlen - DET_DELAY) % dlen].abs() as f64;
                det = det.max(pk[0]).max(a);
            }
            let r = if det > self.s.ceiling {
                self.s.ceiling / det
            } else {
                1.0
            };
            let m = self.min.push(self.t, r);
            self.rel = release(self.rel, m, self.s.rel);
            self.box_sum += self.rel - self.boxed[self.box_pos];
            self.boxed[self.box_pos] = self.rel;
            self.box_pos = if self.box_pos + 1 == self.boxed.len() {
                0
            } else {
                self.box_pos + 1
            };
            self.since += 1;
            if self.since >= BLOCK {
                self.since = 0;
                self.box_sum = self.boxed.iter().fold(0.0, |s, v| s + v);
            }
            let g = (self.box_sum / self.boxed.len() as f64).min(1.0);
            self.gain = g;
            let out = (self.pos + 1) % dlen;
            for (c, ch) in planar.iter_mut().enumerate() {
                ch[i] =
                    (self.delay[c][out] as f64 * g).clamp(-self.s.ceiling, self.s.ceiling) as f32;
            }
            self.pos = out;
            self.t += 1;
        }
    }
}

#[inline(always)]
fn release(rel: f64, m: f64, k: f64) -> f64 {
    if m < rel { m } else { rel + (m - rel) * k }
}

/// The held gain of a block; `One`: nothing in it is over the ceiling.
enum Held {
    One,
    Some(Vec<f64>),
}

impl Held {
    #[inline(always)]
    fn at(&self, i: usize) -> f64 {
        match self {
            Held::One => 1.0,
            Held::Some(v) => v.get(i).copied().unwrap_or(1.0),
        }
    }
}

/// Reads samples `[from, to)` of a channel of the programme (silence outside it) into a buffer it clears first.
pub type Source<'a> = &'a (dyn Fn(usize, i64, i64, &mut Vec<f32>) + Sync);

/// One block of the limited programme: the samples of its steps, `latency` before them.
pub struct Limited {
    pub planar: Vec<Vec<f32>>,
    /// The last release values, oldest first, that the next block starts from (`Chain::rest` before the first one).
    pub state: Vec<f64>,
    /// The gain at the end of every `Chain::every` steps of the programme that end in the block.
    pub gains: Vec<f64>,
}

/// A gain and the limiter over a programme, block by block: `run` limits consecutive blocks side by side.
/// The gain is applied first (rounded to f32, as the delivery pass does).
pub struct Chain {
    s: Setup,
    bank: Bank,
    gain: f64,
    /// Steps between the gains it reports.
    pub every: usize,
}

impl Chain {
    pub fn new(sr: f64, gain: f64, p: Params, every: usize) -> Chain {
        Chain {
            s: Setup::new(sr, p),
            bank: Bank::new(true_peak_factor(sr)),
            gain,
            every: every.max(1),
        }
    }
    /// The output of step `t` is the sample `t - latency`.
    pub fn latency(&self) -> usize {
        self.s.latency
    }
    /// Samples before a block that it reads.
    pub fn history(&self) -> usize {
        self.s.latency.max(self.s.window - 1 + TAPS - 1)
    }
    /// The state before the first block.
    pub fn rest(&self) -> Vec<f64> {
        vec![1.0; self.s.attack]
    }

    /// Required gain of a block's steps and its sliding minimum.
    fn held(&self, channels: usize, t0: i64, len: usize, src: Source) -> Held {
        let s = &self.s;
        let skip = s.window - 1;
        let base = t0 - skip as i64 - (TAPS as i64 - 1);
        let n = skip + len;
        let mut r = vec![1f64; n];
        let mut any = false;
        let (mut x32, mut x, mut pk) = (Vec::new(), Vec::new(), vec![0f64; HOP]);
        for c in 0..channels {
            src(c, base, t0 + len as i64, &mut x32);
            for v in &mut x32 {
                *v = (*v as f64 * self.gain) as f32;
            }
            for (h, r) in r.chunks_mut(HOP).enumerate() {
                let (lo, k) = (h * HOP, r.len());
                let part = &x32[lo..lo + k + TAPS - 1];
                if abs_max(part) as f64 * self.bank.l1 <= s.ceiling {
                    continue;
                }
                any = true;
                x.clear();
                x.extend(part.iter().map(|v| *v as f64));
                peaks(&self.bank, &x, &mut pk[..k]);
                for (i, r) in r.iter_mut().enumerate() {
                    // (x[i + 31] is the newest sample; the detected sample is 16 behind it)
                    let det = pk[i].max(x[i + TAPS - 1 - DET_DELAY].abs());
                    let g = if det > s.ceiling {
                        s.ceiling / det
                    } else {
                        1.0
                    };
                    if g < *r {
                        *r = g;
                    }
                }
            }
        }
        if !any {
            return Held::One;
        }
        let mut w = MinWindow::new(s.window);
        let mut m = Vec::with_capacity(len);
        for (i, v) in r.iter().enumerate() {
            let y = w.push(i as u64, *v);
            if i >= skip {
                m.push(y);
            }
        }
        if m.iter().all(|v| *v == 1.0) {
            Held::One
        } else {
            Held::Some(m)
        }
    }

    /// Limits consecutive blocks: block `i` is the steps `[starts[i], starts[i + 1])`. `state` is the one the block
    /// before the first ended with.
    pub fn run(
        &self,
        channels: usize,
        starts: &[usize],
        state: &[f64],
        src: Source,
    ) -> Vec<Limited> {
        let s = &self.s;
        let a = s.attack;
        let count = starts.len().saturating_sub(1);
        let len = |b: usize| starts[b + 1] - starts[b];
        let held = &par::map(count, |b| {
            self.held(channels, starts[b] as i64, len(b), src)
        });
        let entry = state.last().copied().unwrap_or(1.0);
        // release: speculative per block, then checked against the block before
        let mut rel: Vec<Vec<f64>> = par::map(count, |b| {
            let mut v = 1f64;
            if b == 0 {
                v = entry;
            } else {
                let before = len(b - 1);
                for t in before.saturating_sub(WARMUP)..before {
                    v = release(v, held[b - 1].at(t), s.rel);
                }
            }
            let mut out = Vec::with_capacity(len(b) + 1);
            out.push(v); // the state the block started from
            match &held[b] {
                Held::One => {
                    while out.len() <= len(b) {
                        let n = release(v, 1.0, s.rel);
                        if n == v {
                            break; // at the fixed point: it stays
                        }
                        v = n;
                        out.push(v);
                    }
                    out.resize(len(b) + 1, v);
                }
                Held::Some(m) => {
                    for x in m {
                        v = release(v, *x, s.rel);
                        out.push(v);
                    }
                }
            }
            out
        });
        // Every block whose start was wrong runs again from the end of the block before; an end that changes makes the
        // next block's start wrong, so this repeats until every start is the end before it: the sequential run.
        loop {
            let wrong: Vec<(usize, f64)> = (1..count)
                .map(|b| (b, rel[b - 1][len(b - 1)]))
                .filter(|(b, v)| rel[*b][0] != *v)
                .collect();
            if wrong.is_empty() {
                break;
            }
            let fixed = par::map(wrong.len(), |i| {
                let (b, mut v) = wrong[i];
                let mut r = rel[b].clone();
                r[0] = v;
                for i in 1..r.len() {
                    v = release(v, held[b].at(i - 1), s.rel);
                    if v == r[i] {
                        break;
                    }
                    r[i] = v;
                }
                r
            });
            for ((b, _), r) in wrong.into_iter().zip(fixed) {
                rel[b] = r;
            }
        }
        // moving average and output
        let rel = &rel;
        par::map(count, |b| {
            let (t0, n) = (starts[b], len(b));
            // the last `a` values before the block, oldest first, then its own
            let mut line = if b == 0 {
                let mut r = vec![1.0; a.saturating_sub(state.len())];
                r.extend_from_slice(&state[state.len().saturating_sub(a)..]);
                r
            } else {
                // (a block shorter than that starts from the ones before it, too)
                let mut r = Vec::with_capacity(a + n);
                for i in (0..b).rev() {
                    let own = &rel[i][1..];
                    r.extend(own.iter().rev().take(a - r.len()));
                    if r.len() == a {
                        break;
                    }
                }
                r.extend(state.iter().rev().take(a - r.len()));
                r.resize(a, 1.0);
                r.reverse();
                r
            };
            line.extend_from_slice(&rel[b][1..]);
            let mut sum = line[..a].iter().fold(0.0, |s, v| s + v);
            let mut g: Vec<f64> = (0..n)
                .map(|i| {
                    sum += line[a + i] - line[i];
                    sum
                })
                .collect();
            average(&mut g, a as f64);
            let from = t0 as i64 - s.latency as i64;
            let mut x = Vec::new();
            let planar = (0..channels)
                .map(|c| {
                    src(c, from, from + n as i64, &mut x);
                    let mut o = vec![0f32; n];
                    apply(&mut o, &x, &g, self.gain, s.ceiling);
                    o
                })
                .collect();
            let first = self.every - 1 - t0 % self.every;
            Limited {
                planar,
                state: line.split_off(n),
                gains: g.iter().skip(first).step_by(self.every).copied().collect(),
            }
        })
    }
}

simd_dispatch! {
    fn average / average_avx2 / average_body(g: &mut [f64], a: f64)
}
#[inline(always)]
fn average_body(g: &mut [f64], a: f64) {
    for v in g {
        let y = *v / a;
        *v = if y > 1.0 { 1.0 } else { y };
    }
}

simd_dispatch! {
    fn apply / apply_avx2 / apply_body(out: &mut [f32], src: &[f32], g: &[f64], gain: f64, ceil: f64)
}
#[inline(always)]
fn apply_body(out: &mut [f32], src: &[f32], g: &[f64], gain: f64, ceil: f64) {
    for ((o, x), k) in out.iter_mut().zip(src).zip(g) {
        let y = ((*x as f64 * gain) as f32) as f64 * *k;
        let y = if y > ceil { ceil } else { y };
        *o = (if y < -ceil { -ceil } else { y }) as f32;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noise(n: usize, seed: u32) -> Vec<f32> {
        let mut s = seed;
        (0..n)
            .map(|i| {
                s = s.wrapping_mul(1664525).wrapping_add(1013904223);
                let env = if (i / 30_000) % 3 == 1 { 0.05 } else { 1.0 };
                ((s >> 8) as f32 / (1 << 23) as f32 - 1.0) * env
            })
            .collect()
    }

    /// The block limiter gives the samples of the streaming one, whatever the blocks, across idle stretches and the end.
    #[test]
    fn blocks_equal_streaming() {
        for (sr, n, ceiling_db, gain) in [
            (48000.0, 400_001, -1.0, 1.5),
            (44100.0, 200_000, -9.0, 1.0),
            (96000.0, 70_000, -1.0, 0.4),
        ] {
            let p = Params {
                ceiling_db,
                lookahead_ms: 5.0,
                release_ms: 100.0,
            };
            let (l, r) = (noise(n, 1), noise(n, 2));
            let chain = Chain::new(sr, gain, p, 480);
            let src = |c: usize, from: i64, to: i64, out: &mut Vec<f32>| {
                let x = [&l, &r][c];
                out.clear();
                out.extend((from..to).map(|i| {
                    usize::try_from(i)
                        .ok()
                        .and_then(|i| x.get(i))
                        .copied()
                        .unwrap_or(0.0)
                }));
            };
            // in groups of blocks, each from the state the group before ended with
            let mut out = [Vec::new(), Vec::new()];
            let (mut state, end) = (chain.rest(), n + chain.latency());
            let mut starts = vec![0];
            while *starts.last().unwrap() < end {
                let len = [BLOCK, 9000, 100, 7, BLOCK + 5000, 8192][starts.len() % 6];
                starts.push((starts[starts.len() - 1] + len).min(end));
            }
            for group in (0..starts.len() - 1).step_by(3) {
                let part = &starts[group..(group + 4).min(starts.len())];
                for b in chain.run(2, part, &state, &src) {
                    for (o, p) in out.iter_mut().zip(&b.planar) {
                        o.extend_from_slice(p);
                    }
                    state = b.state;
                }
            }
            let mut lim = Limiter::new(sr, 2, p);
            let lat = lim.latency();
            let mut a: Vec<Vec<f32>> = [&l, &r]
                .iter()
                .map(|c| {
                    let mut v: Vec<f32> = c.iter().map(|x| (*x as f64 * gain) as f32).collect();
                    v.resize(n + lat, 0.0);
                    v
                })
                .collect();
            let (x, y) = a.split_at_mut(1);
            lim.process(&mut [&mut x[0], &mut y[0]]);
            for c in 0..2 {
                let far = |(x, y): (&f32, &f32)| (x - y).abs() > 1.2e-7;
                let bad = out[c][lat..].iter().zip(&a[c][lat..]).position(far);
                assert_eq!(
                    (bad, out[c].len()),
                    (None, n + lat),
                    "channel {c} at {sr} Hz"
                );
            }
        }
    }
}
