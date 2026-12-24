//! One stretch of a programme, measured on its own: the energies of the meter's 100 ms sub-blocks that end in it, its
//! peaks and (when asked) the true peak of its 10 ms hops. Stretches laid end to end give the programme's measurements
//! (`join`), whatever their lengths, so a changed stretch is the only one measured again.
use crate::limiter::js_round;
use crate::loudness::{self, Summary, sub_block};
use crate::oversample::{Bank, TAPS, abs_max, peaks, true_peak};

/// The history that settles the K-weighting filters: e^-70 of what came before is left.
const WARM_SECONDS: f64 = 0.3;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Stretch {
    pub energies: Vec<f64>,
    pub true_peak: f64,
    /// Sample of the programme with the true peak.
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
    bank: &Bank,
    planar: &[Vec<f32>],
    lead: usize,
    tail: usize,
    from: u64,
) -> Stretch {
    let sub = sub_block(sr);
    let len = planar.iter().map(|c| c.len()).min().unwrap_or(0);
    let lead = lead.min(len);
    let end = len.saturating_sub(tail).max(lead);
    // the first sub-block that ends after `from` starts `into` samples before it
    let into = (from % sub as u64) as usize;
    let warm = lead.saturating_sub(into);
    let energies = if lead >= into {
        let view: Vec<&[f32]> = planar.iter().map(|c| &c[..end]).collect();
        loudness::energies(sr, &view, warm)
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
        at: from + at as u64,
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

/// The 10 ms hops of a stretch whose true peak passes `over` (linear): hop of the programme and its peak.
/// `from` must lie on a hop.
pub fn hops_over(
    sr: f64,
    bank: &Bank,
    planar: &[Vec<f32>],
    lead: usize,
    from: u64,
    over: f64,
) -> Vec<(u64, f64)> {
    let hop = js_round(sr * 0.01).max(1.0) as usize;
    let len = planar.iter().map(|c| c.len()).min().unwrap_or(0);
    let lead = lead.min(len);
    with_history(planar, lead, len, |x| {
        let mut out = Vec::new();
        let (mut wide, mut pk) = (Vec::new(), vec![0f64; hop]);
        for (h, at) in (0..len - lead).step_by(hop).enumerate() {
            let k = hop.min(len - lead - at);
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
                out.push((from / hop as u64 + h as u64, peak));
            }
        }
        out
    })
}

/// The measurements of consecutive stretches as one programme.
pub fn join<'a>(sr: f64, parts: impl Iterator<Item = &'a Stretch>) -> (Summary, Option<u64>) {
    let (mut e, mut tp, mut at, mut sp) = (Vec::new(), 0f64, None, 0f64);
    for p in parts {
        e.extend_from_slice(&p.energies);
        if p.true_peak > tp {
            (tp, at) = (p.true_peak, Some(p.at));
        }
        sp = sp.max(p.sample_peak);
    }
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
            let (whole, at) = join(sr, [stretch(sr, &bank, &x, 0, 0, 0)].iter());
            let mut parts = Vec::new();
            let mut from = 0usize;
            for len in [1, 5000, 65536, 65536, 100_000, 77, usize::MAX] {
                let to = n.min(from.saturating_add(len));
                let lead = history(sr).min(from);
                let part: Vec<Vec<f32>> = x.iter().map(|c| c[from - lead..to].to_vec()).collect();
                parts.push(stretch(sr, &bank, &part, lead, 0, from as u64));
                from = to;
            }
            let (cut, cut_at) = join(sr, parts.iter());
            assert_eq!(at, cut_at);
            assert_eq!(whole.true_peak_db, cut.true_peak_db);
            assert_eq!(whole.sample_peak_db, cut.sample_peak_db);
            assert!((whole.integrated - cut.integrated).abs() < 1e-12);
            assert!((whole.max_momentary - cut.max_momentary).abs() < 1e-12);
        }
    }
}
