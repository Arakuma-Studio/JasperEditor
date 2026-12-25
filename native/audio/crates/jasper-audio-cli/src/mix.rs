//! The mix (twin of `OfflineMixer`, packages/project/src/audio/mixer.ts, for mixes without strip inserts): clips into
//! their tracks, tracks and submixes into later buses and the Mix, f32 at every bus as the twin stores them. Nothing
//! here remembers the samples before or knows where in the programme it is, so any stretch can be rendered on its own.
use crate::job::{Curve, Fade, InputMap, Job, Lane, Strip};
use crate::plan::{FLICKS_PER_SECOND, Section, View, fade_position};
use std::f64::consts::{FRAC_1_SQRT_2, FRAC_PI_2, FRAC_PI_4, PI};

/// Samples mixed at a time (they stay in the processor's cache).
const STEP: usize = 8192;

pub fn db_to_gain(db: f64) -> f64 {
    if db <= -96.0 || !db.is_finite() {
        0.0
    } else {
        10f64.powf(db / 20.0)
    }
}

fn fade_curve(f: &Fade, x: f64) -> f64 {
    let v = if x.is_finite() {
        x.clamp(0.0, 1.0)
    } else {
        0.0
    };
    match f.curve {
        Curve::Linear => v,
        Curve::EqualPower => ((v * PI) / 2.0).sin(),
        Curve::Exponential => (1000f64.powf(v) - 1.0) / 999.0,
        Curve::Shape => {
            let b = if f.cosine {
                (1.0 - (PI * v).cos()) / 2.0
            } else {
                v
            };
            if b <= 0.0 {
                0.0
            } else if b >= 1.0 {
                1.0
            } else {
                let value = ((f.value.clamp(-100.0, 100.0) * 100.0) + 0.5).floor() / 100.0;
                b.powf(2f64.powf(-value / 19.0))
            }
        }
    }
}

fn snap(v: f64) -> f64 {
    if v.abs() < 1e-12 {
        0.0
    } else if (v - 1.0).abs() < 1e-12 {
        1.0
    } else {
        v
    }
}
fn pan_mono(pan: f64) -> [f64; 2] {
    let t = (pan.clamp(-1.0, 1.0) + 1.0) * 0.25 * PI;
    [snap(t.cos()), snap(t.sin())]
}
fn balance(pan: f64) -> [f64; 2] {
    let p = pan.clamp(-1.0, 1.0);
    [
        snap((p.max(0.0) * PI * 0.5).cos()),
        snap(((-p).max(0.0) * PI * 0.5).cos()),
    ]
}

/// Gain of input channel `i` in output channel `o` between layouts of 1, 2 or 6 channels (`conversionMatrix`; the fold
/// of 5.1 to stereo is the job's own).
fn convert(from: usize, to: usize, o: usize, i: usize, fold: &[Vec<f64>]) -> f64 {
    const K: f64 = FRAC_1_SQRT_2;
    match (from, to) {
        (a, b) if a == b => (o == i) as u8 as f64,
        (1, 2) => 1.0,
        (1, 6) => (o == 2) as u8 as f64,
        (2, 1) => K,
        (2, 6) => (o == i) as u8 as f64,
        (6, 1) => [K, K, 1.0, 0.0, 0.5, 0.5][i],
        _ => fold[o][i],
    }
}

/// The 5.1 panner (`pan51MatrixInto`): `m[out][in]`.
fn pan51(m: &mut [[f64; 6]; 6], from: usize, x: f64, y: f64, center: f64, lfe: f64) {
    const OFFSETS: [&[(f64, f64)]; 3] = [
        &[(0.0, 0.0)],
        &[(-1.0, 0.0), (1.0, 0.0)],
        &[
            (-1.0, 0.0),
            (1.0, 0.0),
            (0.0, 0.0),
            (0.0, 0.0),
            (-1.0, -2.0),
            (1.0, -2.0),
        ],
    ];
    let offsets = OFFSETS[match from {
        1 => 0,
        2 => 1,
        _ => 2,
    }];
    for (i, (ox, oy)) in offsets.iter().enumerate() {
        if from == 6 && i == 3 {
            for row in m.iter_mut() {
                row[i] = 0.0;
            }
            m[3][i] = lfe;
            continue;
        }
        let cx = (x + ox).clamp(-1.0, 1.0);
        let cy = (y + oy).clamp(-1.0, 1.0);
        let fb = (1.0 - cy) * 0.5 * FRAC_PI_2;
        let (f, b) = (fb.cos(), fb.sin());
        let lr = (cx + 1.0) * FRAC_PI_4;
        let (gl, gr) = (lr.cos(), lr.sin());
        let kc = (center.clamp(0.0, 1.0) * (1.0 - cx.abs())).clamp(0.0, 1.0);
        let ph = (1.0 - kc).sqrt();
        let mut g = [f * ph * gl, f * ph * gr, f * kc.sqrt(), 0.0, b * gl, b * gr];
        for v in &mut g {
            if v.abs() < 1e-6 {
                *v = 0.0;
            } else if (*v - 1.0).abs() < 1e-6 {
                *v = 1.0;
            }
        }
        for (row, v) in m.iter_mut().zip(g) {
            row[i] = v;
        }
        if from != 6 {
            m[3][i] = lfe / from as f64;
        }
    }
}

type Bus = Vec<Vec<f32>>;

struct Mixer<'a> {
    job: &'a Job,
    /// Flicks per sample.
    fps: f64,
    /// Samples per frame.
    spf: f64,
}

impl Mixer<'_> {
    /// The clip's gain at the samples `a …` of its view.
    fn gains(&self, c: &View, a: usize, out: &mut [f64]) {
        let frame = |i: usize| c.phase + (a + i) as f64 / self.spf;
        let flat = db_to_gain(c.db);
        for (i, g) in out.iter_mut().enumerate() {
            *g = if c.volume.is_none() && c.nest.is_empty() {
                flat
            } else {
                let mut db = c.db + c.volume.as_ref().map_or(0.0, |v| v.at(a + i));
                if let Some(last) = c.nest.last() {
                    let f = (frame(i) + 1e-6).floor();
                    let run = c.nest.partition_point(|r| r.0 <= f);
                    db += c.nest.get(run).unwrap_or(last).1;
                }
                db_to_gain(db)
            };
        }
        if c.fades.is_empty() {
            return;
        }
        for (i, g) in out.iter_mut().enumerate() {
            let fr = frame(i);
            let mut k = 1f64;
            for f in &c.fades {
                let p = fade_position(f, fr);
                let x = if f.rises { p } else { 1.0 - p };
                k *= if x == 1.0 { 1.0 } else { fade_curve(f, x) };
            }
            *g *= if k.is_finite() { k } else { 0.0 };
        }
    }

    fn clip(
        &self,
        c: &View,
        p0: usize,
        n: usize,
        bus: &mut Bus,
        buf: &mut Bus,
        g: &mut Vec<f64>,
    ) -> Result<(), String> {
        let (a, z) = (p0.max(c.at), (p0 + n).min(c.at + c.n));
        let (k, from) = (z - a, a - c.at);
        c.audio.read(from, buf, k)?;
        g.clear();
        g.resize(k, 0.0);
        self.gains(c, from, g);
        let (w, tw) = (buf.len(), bus.len());
        let at = a - p0;
        let pan = |p: f64| {
            let x = (p / 100.0).clamp(-1.0, 1.0);
            if w == 1 && c.constant_power {
                pan_mono(x)
            } else if p != 0.0 {
                balance(x)
            } else {
                [1.0, 1.0]
            }
        };
        let fixed = pan(c.pan);
        for (o, dst) in bus.iter_mut().enumerate() {
            let mut row = [0f64; 6];
            for (i, r) in row.iter_mut().enumerate().take(w) {
                *r = convert(w, tw, o, i, &self.job.clip_fold);
            }
            let dst = &mut dst[at..at + k];
            let moving = c.panning.as_ref().filter(|_| tw == 2);
            if moving.is_none() && w <= 2 && row[..w].iter().filter(|r| **r != 0.0).count() == 1 {
                // one source channel at unity: the common case, without the matrix
                let i = usize::from(row[0] == 0.0);
                if row[i] == 1.0 {
                    let side = if tw == 2 { fixed[o] } else { 1.0 };
                    for ((d, x), g) in dst.iter_mut().zip(&buf[i]).zip(g.iter()) {
                        if *g != 0.0 {
                            *d = (*d as f64 + *x as f64 * *g * side) as f32;
                        }
                    }
                    continue;
                }
            }
            for i in 0..k {
                if g[i] == 0.0 {
                    continue;
                }
                let side = if tw != 2 {
                    1.0
                } else if let Some(m) = moving {
                    pan(m.at(from + i))[o]
                } else {
                    fixed[o]
                };
                let mut s = 0f64;
                for (r, b) in row.iter().zip(buf.iter()) {
                    s += r * b[i] as f64;
                }
                dst[i] = (dst[i] as f64 + s * g[i] * side) as f32;
            }
        }
        Ok(())
    }

    /// Adds `src` (the strip's signal) to `dst` (a later bus) through the pan law; `level` per sample for a send.
    fn route(
        &self,
        s: &Strip,
        src: &Bus,
        dst: &mut Bus,
        p0: usize,
        n: usize,
        send: Option<(f64, &[f64])>,
    ) {
        let (w, ow) = (s.width, dst.len());
        let mut out: Bus = vec![vec![0f32; n]; ow];
        let level = |i: usize| send.map_or(1.0, |x| x.1[i]);
        let time = |i: usize| (p0 + i) as f64 * self.fps;
        let row_into = |g: f64, x: &[f32], d: &mut [f32]| {
            if g == 0.0 {
                return;
            }
            for i in 0..n {
                let y = g * x[i] as f64;
                let y = if send.is_some() { y * level(i) } else { y };
                d[i] = (d[i] as f64 + y) as f32;
            }
        };
        if ow == 6 {
            let q = &s.pan51;
            let mut m = [[0f64; 6]; 6];
            let set = |t: f64, m: &mut [[f64; 6]; 6]| {
                pan51(
                    m,
                    w,
                    q.x.at(t) / 100.0,
                    q.y.at(t) / 100.0,
                    q.center.at(t) / 100.0,
                    db_to_gain(q.lfe.at(t)),
                )
            };
            if [&q.x, &q.y, &q.center, &q.lfe]
                .iter()
                .all(|l| l.is_constant())
            {
                set(time(0), &mut m);
                for (o, d) in out.iter_mut().enumerate() {
                    for (j, x) in src.iter().enumerate() {
                        row_into(m[o][j], x, d);
                    }
                }
            } else {
                for i in 0..n {
                    set(time(i), &mut m);
                    for (o, d) in out.iter_mut().enumerate() {
                        let mut acc = 0f64;
                        for (g, x) in m[o].iter().zip(src) {
                            acc += g * x[i] as f64;
                        }
                        d[i] = (d[i] as f64 + acc * level(i)) as f32;
                    }
                }
            }
        } else if ow == 1 {
            for (j, x) in src.iter().enumerate() {
                row_into(convert(w, 1, 0, j, &self.job.fold), x, &mut out[0]);
            }
        } else {
            let law = |p: f64| if w == 1 { pan_mono(p) } else { balance(p) };
            let moving: Option<&Lane> = (send.is_none() && !s.pan.is_constant()).then_some(&s.pan);
            let mut g = law(send.map_or(s.pan.value, |x| x.0) / 100.0);
            for i in 0..n {
                if let Some(l) = moving {
                    g = law((l.at(time(i)) / 100.0).clamp(-1.0, 1.0));
                }
                let x = match w {
                    1 => [src[0][i] as f64; 2],
                    2 => [src[0][i] as f64, src[1][i] as f64],
                    _ => {
                        let mut y = [0f64; 2];
                        for (y, row) in y.iter_mut().zip(&self.job.fold) {
                            for (g, x) in row.iter().zip(src) {
                                *y += g * x[i] as f64;
                            }
                        }
                        y
                    }
                };
                for o in 0..2 {
                    out[o][i] = (x[o] * g[o] * level(i)) as f32;
                }
            }
        }
        for (d, x) in dst.iter_mut().zip(&out) {
            for (d, x) in d.iter_mut().zip(x) {
                *d = (*d as f64 + *x as f64) as f32;
            }
        }
    }

    fn levels(&self, l: &Lane, p0: usize, n: usize) -> Vec<f64> {
        if l.is_constant() {
            return vec![db_to_gain(l.value); n];
        }
        (0..n)
            .map(|i| db_to_gain(l.at((p0 + i) as f64 * self.fps)))
            .collect()
    }

    fn strip(&self, strips: &[Strip], i: usize, buses: &mut [Option<Bus>], p0: usize, n: usize) {
        let s = &strips[i];
        let Some(mut x) = buses[i].take() else { return };
        if s.silent {
            return;
        }
        if s.width == 2 && s.input_map != InputMap::Stereo {
            let (l, r) = x.split_at_mut(1);
            for (l, r) in l[0].iter_mut().zip(&mut r[0]) {
                (*l, *r) = match s.input_map {
                    InputMap::Left => (*l, *l),
                    InputMap::Right => (*r, *r),
                    InputMap::Swap => (*r, *l),
                    _ => {
                        let m = ((*l as f64 + *r as f64) * 0.5) as f32;
                        (m, m)
                    }
                };
            }
        }
        let mut to = |target: usize, x: &Bus, send: Option<(f64, &[f64])>| {
            let w = strips[target].width;
            let dst = buses[target].get_or_insert_with(|| vec![vec![0f32; n]; w]);
            self.route(s, x, dst, p0, n, send);
        };
        let sends = |pre: bool, x: &Bus, to: &mut dyn FnMut(usize, &Bus, Option<(f64, &[f64])>)| {
            for q in s.sends.iter().filter(|q| q.pre_fader == pre) {
                to(q.target, x, Some((q.pan, &self.levels(&q.level_db, p0, n))));
            }
        };
        sends(true, &x, &mut to);
        let steady = s.volume_db.is_constant() && s.mute.is_constant();
        let muted = |m: f64| if m >= 0.5 { 0.0 } else { 1.0 };
        let g = db_to_gain(s.volume_db.value) * muted(s.mute.value);
        if !(steady && g == 1.0) {
            for i in 0..n {
                let g = if steady {
                    g
                } else {
                    let t = (p0 + i) as f64 * self.fps;
                    db_to_gain(s.volume_db.at(t)) * muted(s.mute.at(t))
                };
                for c in x.iter_mut() {
                    c[i] = (c[i] as f64 * g) as f32;
                }
            }
        }
        sends(false, &x, &mut to);
        match s.output {
            Some(t) => to(t, &x, None),
            None => buses[i] = Some(x),
        }
    }
}

/// Mixes the sections of a stretch of `n` samples.
pub fn mix(job: &Job, sections: &[Section], n: usize) -> Result<Vec<Vec<f32>>, String> {
    let mut out = vec![vec![0f32; n]; job.channels()];
    for s in sections {
        section(job, s, &mut out)?;
    }
    Ok(out)
}

fn section(job: &Job, s: &Section, out: &mut [Vec<f32>]) -> Result<(), String> {
    let m = Mixer {
        job,
        fps: FLICKS_PER_SECOND / job.sample_rate as f64,
        spf: job.samples_per_frame(),
    };
    let (mut buf, mut g) = (Vec::new(), Vec::new());
    for p0 in (0..s.n).step_by(STEP) {
        let k = STEP.min(s.n - p0);
        let mut buses: Vec<Option<Bus>> = s.strips.iter().map(|_| None).collect();
        for c in &s.clips {
            if c.at >= p0 + k || c.at + c.n <= p0 {
                continue;
            }
            let w = s.strips[c.strip].width;
            let bus = buses[c.strip].get_or_insert_with(|| vec![vec![0f32; k]; w]);
            m.clip(c, p0, k, bus, &mut buf, &mut g)?;
        }
        for i in 0..s.strips.len() {
            m.strip(&s.strips, i, &mut buses, p0, k);
        }
        let Some(Some(master)) = buses.last() else {
            continue;
        };
        for (o, row) in out.iter_mut().zip(&job.out) {
            let o = &mut o[s.at + p0..s.at + p0 + k];
            for (g, x) in row.iter().zip(master) {
                if *g != 0.0 {
                    for (d, x) in o.iter_mut().zip(x) {
                        *d = (*d as f64 + g * *x as f64) as f32;
                    }
                }
            }
        }
    }
    // the fades of the joins (`joinFadeGain`, mixdown.ts)
    let mut fade = |i: usize, k: usize, of: usize| {
        let x = ((k as f64 / of as f64 * PI) / 2.0).sin();
        for o in out.iter_mut() {
            o[s.at + i] = (o[s.at + i] as f64 * x) as f32;
        }
    };
    if let Some((done, of)) = s.rises {
        (0..of.saturating_sub(done).min(s.n)).for_each(|i| fade(i, done + i, of));
    }
    if let Some((left, of)) = s.falls {
        (left.saturating_sub(of).min(s.n)..s.n).for_each(|i| fade(i, left - i, of));
    }
    Ok(())
}
