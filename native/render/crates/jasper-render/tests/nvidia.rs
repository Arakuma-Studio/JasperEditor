//! What only a machine with an NVIDIA card can show; elsewhere these tests say that they were skipped.
use jasper_render::color::OutputColor;
use jasper_render::cuda::Cuda;
use jasper_render::nvenc::{Encoder, Nvenc, Settings};

/// The driver crashes when it loses a session with pictures in flight.
#[test]
fn encoders_dropped_in_the_middle() {
    let nv = match Cuda::open(0).and_then(|c| Nvenc::open(&c)) {
        Ok(nv) => nv,
        Err(e) => return eprintln!("skipped: {e}"),
    };
    let set = Settings { preset: Some(1), lookahead: Some(16), ..Settings::default() };
    for n in 0..12u64 {
        let mut e = Encoder::new(&nv, 1920, 1080, (60, 1), false, &OutputColor::default(), &set, |_| Ok(())).unwrap();
        for ts in 0..20 + 3 * n {
            let slot = e.acquire().unwrap().0;
            e.submit(slot, ts, false).unwrap();
        }
    }
}
