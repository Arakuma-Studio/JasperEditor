//! Clip effects with constant settings (twins of `packages/audio-fx/src/effects`, whose `kernel()` gives the numbers):
//! f64 arithmetic in the twin's order, f32 between effects. State starts empty at the clip's first sample.
use crate::job::Kernel;

fn flush(x: f64) -> f64 {
    if x > -1e-30 && x < 1e-30 { 0.0 } else { x }
}
fn flush32(x: f64) -> f64 {
    if x > -1e-25 && x < 1e-25 { 0.0 } else { x }
}
pub fn db_to_lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

pub fn run(chain: &[Kernel], ch: &mut [Vec<f32>]) {
    for k in chain {
        match k {
            Kernel::Sections {
                sections,
                blend,
                gain,
            } => {
                for c in ch.iter_mut() {
                    filter(sections, *blend, *gain, c);
                }
            }
            Kernel::Distortion {
                curve,
                drive,
                bias,
                dc,
                tone,
                output,
                mix,
            } => {
                let still = shape(*curve, *bias);
                for c in ch.iter_mut() {
                    let (mut x1, mut y1, mut lp) = (0f64, 0f64, 0f64);
                    for v in c.iter_mut() {
                        let x = *v as f64;
                        let s = shape(*curve, drive * x + bias) - still;
                        let mut y = s - x1 + dc * y1;
                        x1 = s;
                        y1 = flush(y);
                        if let Some(a) = tone {
                            lp = flush(lp + a * (y - lp));
                            y = lp;
                        }
                        *v = (x + mix * (y * output - x)) as f32;
                    }
                }
            }
            Kernel::Delay {
                delay,
                capacity,
                feedback,
                mix,
            } => {
                let d = delay.max(1.0) - 1.0;
                for c in ch.iter_mut() {
                    let mut line = Line::new(*capacity);
                    for v in c.iter_mut() {
                        let x = *v as f64;
                        let y = line.read(d);
                        line.push(x + feedback * y);
                        *v = (x + mix * (y - x)) as f32;
                    }
                }
            }
            Kernel::Reverb { .. } => reverb(k, ch),
            Kernel::Compressor { .. } => compressor(k, ch),
            Kernel::Matrix { rows } => {
                let n = ch.first().map_or(0, |c| c.len());
                let mut y = vec![0f64; rows.len()];
                for i in 0..n {
                    for (y, row) in y.iter_mut().zip(rows) {
                        *y = 0.0;
                        for (g, c) in row.iter().zip(ch.iter()) {
                            if *g != 0.0 {
                                *y += g * c[i] as f64;
                            }
                        }
                    }
                    for (c, y) in ch.iter_mut().zip(&y) {
                        c[i] = *y as f32;
                    }
                }
            }
            Kernel::Gain { value, ramp, steps } => {
                for c in ch.iter_mut() {
                    gain(*value, *ramp, steps, c);
                }
            }
        }
    }
}

/// `Smoothed` (audio-dsp/smooth.ts).
fn gain(value: f64, ramp: u32, steps: &[(u64, f64)], c: &mut [f32]) {
    let (mut now, mut target, mut step, mut left) = (value, value, 0f64, 0u32);
    let mut steps = steps.iter().peekable();
    for (i, v) in c.iter_mut().enumerate() {
        while let Some((_, t)) = steps.next_if(|s| s.0 <= i as u64) {
            target = *t;
            left = ramp;
            if ramp == 0 {
                now = target;
            } else {
                step = (target - now) / ramp as f64;
            }
        }
        if left > 0 {
            left -= 1;
            now = if left == 0 { target } else { now + step };
        }
        *v = (*v as f64 * now) as f32;
    }
}

fn filter(sections: &[[f64; 5]], blend: bool, gain: f64, c: &mut [f32]) {
    let mut st = vec![[0f64; 2]; sections.len()];
    for v in c {
        let mut x = *v as f64;
        for ([b0, b1, b2, a1, a2], s) in sections.iter().zip(&mut st) {
            let y = b0 * x + s[0];
            s[0] = flush(b1 * x - a1 * y + s[1]);
            s[1] = flush(b2 * x - a2 * y);
            x = if blend { x + (y - x) } else { y };
        }
        *v = (x * gain) as f32;
    }
}

fn shape(kind: u32, v: f64) -> f64 {
    match kind {
        0 => v.tanh(),
        1 => v.clamp(-1.0, 1.0),
        2 if v >= 0.0 => v.tanh(),
        2 => (1.6 * v).tanh() / 1.6,
        _ => v.sin(),
    }
}

/// Circular delay line (f32 storage) with linear-interpolated reads (`DelayLine`, core/util.ts).
struct Line {
    buf: Vec<f32>,
    w: usize,
}

impl Line {
    fn new(size: usize) -> Line {
        Line {
            buf: vec![0.0; size],
            w: 0,
        }
    }
    fn read(&self, d: f64) -> f64 {
        let len = self.buf.len();
        let d = d.clamp(0.0, (len - 3) as f64);
        let i = d.floor();
        let frac = d - i;
        let i0 = (self.w + len - 1 - i as usize) % len;
        let i1 = (i0 + len - 1) % len;
        let a = self.buf[i0] as f64;
        a + (self.buf[i1] as f64 - a) * frac
    }
    fn push(&mut self, x: f64) {
        self.buf[self.w] = flush32(x) as f32;
        self.w = (self.w + 1) % self.buf.len();
    }
}

/// `readFrac` of reverb/fdn.ts: `delay` samples behind the write position.
fn behind(buf: &[f32], w: usize, delay: f64) -> f64 {
    let len = buf.len();
    let d = delay.clamp(1.0, (len - 2) as f64);
    let i = d.floor();
    let frac = d - i;
    let i0 = (w + len - i as usize) % len;
    let i1 = (i0 + len - 1) % len;
    let a = buf[i0] as f64;
    a + (buf[i1] as f64 - a) * frac
}

fn reverb(k: &Kernel, ch: &mut [Vec<f32>]) {
    let Kernel::Reverb {
        lengths,
        gains,
        capacity,
        pre_delay,
        pre_capacity,
        damping,
        mix,
    } = k
    else {
        return;
    };
    const LEFT: [f64; 8] = [1.0, -1.0, 1.0, -1.0, 1.0, 1.0, -1.0, -1.0];
    const RIGHT: [f64; 8] = [1.0, 1.0, -1.0, -1.0, 1.0, -1.0, 1.0, -1.0];
    let nch = ch.len();
    let n = ch.first().map_or(0, |c| c.len());
    let mut lines = vec![vec![0f32; *capacity]; 8];
    let mut pre = vec![0f32; *pre_capacity];
    let (mut w, mut pw) = (0, 0);
    let (mut lp, mut v) = ([0f64; 8], [0f64; 8]);
    for i in 0..n {
        let mut mono = 0f64;
        for c in ch.iter() {
            mono += c[i] as f64;
        }
        mono /= nch as f64;
        pre[pw] = mono as f32;
        let input = behind(&pre, pw, *pre_delay);
        pw = (pw + 1) % pre.len();
        let mut sum = 0f64;
        for l in 0..8 {
            let d = behind(&lines[l], w, lengths[l]);
            lp[l] = flush32(d + (lp[l] - d) * damping);
            v[l] = lp[l] * gains[l];
            sum += v[l];
        }
        let (mut wl, mut wr) = (0f64, 0f64);
        for l in 0..8 {
            lines[l][w] = flush32(v[l] - 0.25 * sum + input * 0.5) as f32;
            wl += LEFT[l] * v[l];
            wr += RIGHT[l] * v[l];
        }
        w = (w + 1) % capacity;
        wl *= 0.35;
        wr *= 0.35;
        for (c, o) in ch.iter_mut().enumerate() {
            let x = o[i] as f64;
            let wet = if nch == 1 {
                0.5 * (wl + wr)
            } else if c % 2 == 0 {
                wl
            } else {
                wr
            };
            o[i] = (x + mix * (wet - x)) as f32;
        }
    }
}

fn compressor(k: &Kernel, ch: &mut [Vec<f32>]) {
    let Kernel::Compressor {
        threshold,
        ratio,
        knee,
        attack,
        release,
        rms,
        makeup,
    } = k
    else {
        return;
    };
    let n = ch.first().map_or(0, |c| c.len());
    let (mut ms, mut env) = (0f64, 0f64);
    for i in 0..n {
        let (mut peak, mut sq) = (0f64, 0f64);
        for c in ch.iter() {
            let x = c[i] as f64;
            peak = peak.max(x.abs());
            sq = sq.max(x * x);
        }
        let level = match rms {
            Some(c) => {
                ms = c * ms + (1.0 - c) * sq;
                if ms < 1e-30 {
                    ms = 0.0;
                }
                10.0 * ms.max(1e-20).log10()
            }
            None => 20.0 * peak.max(1e-10).log10(),
        };
        let d = level - threshold;
        let out = if *knee > 0.0 && 2.0 * d.abs() <= *knee {
            level + ((1.0 / ratio - 1.0) * (d + knee / 2.0).powi(2)) / (2.0 * knee)
        } else if d > 0.0 {
            threshold + d / ratio
        } else {
            level
        };
        let target = out - level;
        let c = if target < env { *attack } else { *release };
        env = c * env + (1.0 - c) * target;
        if env.abs() < 1e-9 {
            env = 0.0;
        }
        let g = db_to_lin(env) * makeup;
        for c in ch.iter_mut() {
            c[i] = (c[i] as f64 * g) as f32;
        }
    }
}
