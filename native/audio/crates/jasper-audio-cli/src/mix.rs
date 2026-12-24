//! The mix (twin of `OfflineMixer` in `packages/project/src/audio/mixer.ts`): clips into their tracks, tracks into the
//! Mix, f32 at every bus as the twin stores them. A sample depends on its own time only, so blocks run side by side.
use crate::decode::Decoded;
use crate::job::{Clip, Fade, Job};
use jasper_audio_dsp::par;
use std::f64::consts::PI;

const BLOCK: usize = 1 << 15;

fn db_to_gain(db: f64) -> f64 {
    if db <= -96.0 || !db.is_finite() {
        0.0
    } else {
        10f64.powf(db / 20.0)
    }
}

fn curve(f: &Fade, x: f64) -> f64 {
    let v = if x.is_finite() {
        x.clamp(0.0, 1.0)
    } else {
        0.0
    };
    match f.curve.as_str() {
        "equal-power" => ((v * PI) / 2.0).sin(),
        "exponential" => (1000f64.powf(v) - 1.0) / 999.0,
        "shape" => {
            let (cosine, value) = f
                .shape
                .as_ref()
                .map_or((false, 0.0), |s| (s.kind == "cosine", s.value));
            let b = if cosine {
                (1.0 - (PI * v).cos()) / 2.0
            } else {
                v
            };
            if b <= 0.0 {
                0.0
            } else if b >= 1.0 {
                1.0
            } else {
                let val = ((value.clamp(-100.0, 100.0) * 100.0) + 0.5).floor() / 100.0;
                b.powf(2f64.powf(-val / 19.0))
            }
        }
        _ => v,
    }
}

/// The clip's gain at the samples `a..a + out.len()` (sequence time).
fn gains(c: &Clip, a: i64, spf: f64, out: &mut Vec<f64>, n: usize) {
    out.clear();
    let base = db_to_gain(c.gain_db + c.volume_db);
    out.resize(n, base);
    if !c.volume_keys.is_empty() {
        let k = &c.volume_keys;
        for (i, g) in out.iter_mut().enumerate() {
            let frame = (a + i as i64) as f64 / spf;
            let u = (frame - c.start).max(0.0).min(c.duration - 1e-9);
            let (f, l) = (k[0], k[k.len() - 1]);
            let v = if u <= f.0 {
                f.1
            } else if u >= l.0 {
                l.1
            } else {
                let j = k.partition_point(|p| p.0 <= u) - 1;
                k[j].1 + (u - k[j].0) / (k[j + 1].0 - k[j].0) * (k[j + 1].1 - k[j].1)
            };
            *g = db_to_gain(c.gain_db + v);
        }
    }
    let mut k: Vec<f64> = Vec::new();
    for f in &c.fades {
        // a fade is 1 outside its ramp (0 on its silent side): only the samples it changes are evaluated
        k.resize(n, 1.0);
        for (i, g) in k.iter_mut().enumerate() {
            let frame = (a + i as i64) as f64 / spf;
            let p = if f.frames > 0.0 {
                ((frame - f.start) / f.frames).clamp(0.0, 1.0)
            } else {
                1.0
            };
            let x = if f.kind == "in" { p } else { 1.0 - p };
            if x != 1.0 {
                *g *= if x == 0.0 { 0.0 } else { curve(f, x) };
            }
        }
    }
    for (g, k) in out.iter_mut().zip(&k) {
        *g *= k;
    }
}

/// Renders the job's range with the clips `plays` keeps (a stem; all of them: the Mix): planar stereo.
pub fn mix(job: &Job, pcm: &Decoded, plays: impl Fn(&Clip) -> bool + Sync) -> [Vec<f32>; 2] {
    let spf = job.sample_rate as f64 * job.fps_den / job.fps_num;
    let n_all = job.length;
    let mut out = [vec![0f32; n_all], vec![0f32; n_all]];
    let [ol, or] = &mut out;
    let slots: Vec<_> = ol
        .chunks_mut(BLOCK)
        .zip(or.chunks_mut(BLOCK))
        .map(|p| std::sync::Mutex::new(Some(p)))
        .collect();
    par::map(slots.len(), |b| {
        let (l, r) = slots[b].lock().unwrap().take().unwrap();
        let n = l.len();
        let p0 = job.start + (b * BLOCK) as i64;
        let p1 = p0 + n as i64;
        let mut bus: Vec<Option<[Vec<f32>; 2]>> = job.tracks.iter().map(|_| None).collect();
        let mut buf: Vec<Vec<f64>> = vec![Vec::new(); 8];
        let mut g = Vec::new();
        // (the job lists clips by their first sample, the twin's order)
        for (i, c) in job.clips.iter().enumerate() {
            let (a, z) = (p0.max(c.s0), p1.min(c.s1));
            if z <= a || !plays(c) {
                continue;
            }
            let k = (z - a) as usize;
            let w = pcm.read(i, a - c.s0, &mut buf, k);
            gains(c, a, spf, &mut g, k);
            let t = bus[c.track].get_or_insert_with(|| [vec![0.0; n], vec![0.0; n]]);
            let at = (a - p0) as usize;
            for (o, pan) in [(0usize, c.gl), (1, c.gr)] {
                let src = &buf[if w == 1 { 0 } else { o }];
                for ((d, x), g) in t[o][at..at + k].iter_mut().zip(src).zip(&g) {
                    *d = (*d as f64 + *x * *g * pan) as f32;
                }
            }
        }
        for (t, s) in bus.iter_mut().zip(&job.tracks) {
            let Some(t) = t else { continue };
            for (ch, (dst, pan)) in t.iter_mut().zip([(&mut *l, s.gl), (&mut *r, s.gr)]) {
                for (d, x) in dst.iter_mut().zip(ch.iter()) {
                    let v = (*x as f64 * s.gain) as f32;
                    *d = (*d as f64 + ((v as f64 * pan) as f32) as f64) as f32;
                }
            }
        }
        if job.master.gain != 1.0 {
            for v in l.iter_mut().chain(r.iter_mut()) {
                *v = (*v as f64 * job.master.gain) as f32;
            }
        }
    });
    drop(slots);
    out
}
