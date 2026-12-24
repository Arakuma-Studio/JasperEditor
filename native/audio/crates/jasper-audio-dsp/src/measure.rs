//! One stretch of a programme, measured on its own: the energies of the `Units::energy` samples that end in it, its
//! peaks and (when asked) the true peak of its `Units::hop` samples. Stretches laid end to end give the programme's
//! measurements (`join`), whatever their lengths, so a changed stretch is the only one measured again. The units divide
//! the meter's 100 ms and 10 ms, and a frame of video: a stretch that moves by whole frames keeps its measurements.
use crate::limiter::js_round;
use crate::loudness::{self, Summary, sub_block};
use crate::oversample::{Bank, TAPS, abs_max, peaks, true_peak};

/// The history that settles the K-weighting filters: e^-70 of what came before is left.
const WARM_SECONDS: f64 = 0.3;

/// Samples the measurements are kept by.
#[derive(Clone, Copy, Debug)]
pub struct Units {
    pub energy: usize,
    pub hop: usize,
}

/// The 10 ms the delivery corrects, in samples.
pub fn hop(sr: f64) -> usize {
    js_round(sr * 0.01).max(1.0) as usize
}

impl Units {
    /// The largest that divide `frame` samples too, unless they would be tiny (0: any).
    pub fn new(sr: f64, frame: usize) -> Units {
        fn gcd(a: usize, b: usize) -> usize {
            if b == 0 { a } else { gcd(b, a % b) }
        }
        let of = |whole: usize| match gcd(whole, frame) {
            g if g >= 80 => g,
            _ => whole,
        };
        Units {
            energy: of(sub_block(sr)),
            hop: of(hop(sr)),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stretch {
    pub energies: Vec<f64>,
    pub true_peak: f64,
    /// Sample of the stretch with the true peak.
    pub at: u64,
    pub sample_peak: f64,
}

/// Samples before a stretch that its measurements read.
pub fn history(sr: f64) -> usize {
    sub_block(sr) + (sr * WARM_SECONDS).ceil() as usize + TAPS
}

/// Measures the samples `[from, …)` of a programme: `planar` holds `lead` samples before them (`history`, or all there
/// are at its start), the stretch, and `tail` samples that only the true peak reads (the silence after the end).
pub fn stretch(
    sr: f64,
    units: Units,
    bank: &Bank,
    planar: &[Vec<f32>],
    lead: usize,
    tail: usize,
    from: u64,
) -> Stretch {
    let len = planar.iter().map(|c| c.len()).min().unwrap_or(0);
    let lead = lead.min(len);
    let end = len.saturating_sub(tail).max(lead);
    // the first unit that ends after `from` starts `into` samples before it
    let into = (from % units.energy as u64) as usize;
    let warm = lead.saturating_sub(into);
    let energies = if lead >= into {
        let view: Vec<&[f32]> = planar.iter().map(|c| &c[..end]).collect();
        loudness::energies(sr, &view, warm, units.energy)
    } else {
        Vec::new()
    };
    let mut sample_peak = 0f32;
    for c in planar {
        sample_peak = sample_peak.max(abs_max(&c[lead..len]));
    }
    let (tp, at) = with_history(planar, lead, len, |x| true_peak(bank, x));
    Stretch {
        energies,
        true_peak: tp,
        at: at as u64,
        sample_peak: sample_peak as f64,
    }
}

/// Calls `f` with the stretch after exactly `TAPS - 1` samples of history (silence where there are none).
fn with_history<R>(
    planar: &[Vec<f32>],
    lead: usize,
    len: usize,
    f: impl FnOnce(&[&[f32]]) -> R,
) -> R {
    const H: usize = TAPS - 1;
    if lead >= H {
        return f(&planar.iter().map(|c| &c[lead - H..len]).collect::<Vec<_>>());
    }
    let padded: Vec<Vec<f32>> = planar
        .iter()
        .map(|c| {
            let mut v = vec![0f32; H - lead];
            v.extend_from_slice(&c[..len]);
            v
        })
        .collect();
    f(&padded.iter().map(|c| &c[..]).collect::<Vec<_>>())
}

/// The `Units::hop` samples of the programme, as far as they lie in a stretch, whose true peak passes `over` (linear):
/// their number, counted from the one `from` lies in, and the peak (`hops` puts them together).
pub fn hops_over(
    units: Units,
    bank: &Bank,
    planar: &[Vec<f32>],
    lead: usize,
    from: u64,
    over: f64,
) -> Vec<(u64, f64)> {
    let hop = units.hop;
    let into = (from % hop as u64) as usize;
    let len = planar.iter().map(|c| c.len()).min().unwrap_or(0);
    let lead = lead.min(len);
    with_history(planar, lead, len, |x| {
        let mut out = Vec::new();
        let (mut wide, mut pk) = (Vec::new(), vec![0f64; hop]);
        let (mut at, mut h) = (0, 0);
        while at < len - lead {
            let k = (hop - (into + at) % hop).min(len - lead - at);
            let mut peak = 0f64;
            for c in x {
                let part = &c[at..at + k + TAPS - 1];
                if abs_max(part) as f64 * bank.l1 <= over {
                    continue;
                }
                wide.clear();
                wide.extend(part.iter().map(|v| *v as f64));
                peaks(bank, &wide, &mut pk[..k]);
                for (p, v) in pk[..k].iter().zip(&wide[TAPS - 1..]) {
                    peak = peak.max(*p).max(v.abs());
                }
            }
            if peak > over {
                out.push((h, peak));
            }
            at += k;
            h += 1;
        }
        out
    })
}

/// The 10 ms hops of a programme with a peak in one of the stretches' lists (`hops_over`; each with its `from`).
pub fn hops<'a>(
    sr: f64,
    units: Units,
    parts: impl Iterator<Item = (u64, &'a [(u64, f64)])>,
) -> Vec<(u64, f64)> {
    let per = (hop(sr) / units.hop) as u64;
    let mut out: Vec<(u64, f64)> = Vec::new();
    for (from, list) in parts {
        for (h, p) in list {
            let h = (from / units.hop as u64 + h) / per;
            match out.last_mut() {
                Some(l) if l.0 == h => l.1 = l.1.max(*p),
                _ => out.push((h, *p)),
            }
        }
    }
    out
}

/// The measurements of consecutive stretches (each with its first sample) as one programme.
pub fn join<'a>(
    sr: f64,
    units: Units,
    parts: impl Iterator<Item = (u64, &'a Stretch)>,
) -> (Summary, Option<u64>) {
    let (mut e, mut tp, mut at, mut sp) = (Vec::new(), 0f64, None, 0f64);
    for (from, p) in parts {
        e.extend_from_slice(&p.energies);
        if p.true_peak > tp {
            (tp, at) = (p.true_peak, Some(from + p.at));
        }
        sp = sp.max(p.sample_peak);
    }
    let whole = e.chunks_exact(sub_block(sr) / units.energy);
    let e: Vec<f64> = whole.map(|c| c.iter().fold(0.0, |s, v| s + v)).collect();
    (loudness::summarize(sr, &e, tp, sp), at)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oversample::true_peak_factor;

    /// Any cut of a programme measures like the whole.
    #[test]
    fn stretches_equal_whole() {
        for sr in [44100.0, 48000.0, 192000.0] {
            let n = (sr * 6.3) as usize;
            let mut s = 7u32;
            let x: Vec<Vec<f32>> = (0..2)
                .map(|c| {
                    (0..n)
                        .map(|i| {
                            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
                            let noise = (s >> 8) as f32 / (1 << 23) as f32 - 1.0;
                            noise * 0.2 + (i as f32 * (0.01 + c as f32 * 0.003)).sin() * 0.6
                        })
                        .collect()
                })
                .collect();
            let bank = Bank::new(true_peak_factor(sr));
            let units = Units::new(sr, sr as usize / 30);
            let whole = Units::new(sr, 0);
            let all = stretch(sr, whole, &bank, &x, 0, 0, 0);
            let (all_hops, over) = (hops_over(whole, &bank, &x, 0, 0, 0.7), 0.7);
            let (whole, at) = join(sr, whole, [(0, &all)].into_iter());
            let mut parts = Vec::new();
            let mut from = 0usize;
            for len in [1, 5000, 65536, 65536, 100_000, 77, usize::MAX] {
                let to = n.min(from.saturating_add(len));
                let lead = history(sr).min(from);
                let part: Vec<Vec<f32>> = x.iter().map(|c| c[from - lead..to].to_vec()).collect();
                let s = stretch(sr, units, &bank, &part, lead, 0, from as u64);
                let h = hops_over(units, &bank, &part, lead, from as u64, over);
                parts.push((from as u64, s, h));
                from = to;
            }
            let (cut, cut_at) = join(sr, units, parts.iter().map(|p| (p.0, &p.1)));
            let cut_hops = hops(sr, units, parts.iter().map(|p| (p.0, &p.2[..])));
            assert_eq!(all_hops, cut_hops);
            assert!(units.hop < hop(sr) && !cut_hops.is_empty());
            assert_eq!(at, cut_at);
            assert_eq!(whole.true_peak_db, cut.true_peak_db);
            assert_eq!(whole.sample_peak_db, cut.sample_peak_db);
            assert!((whole.integrated - cut.integrated).abs() < 1e-12);
            assert!((whole.max_momentary - cut.max_momentary).abs() < 1e-12);
        }
    }
}
