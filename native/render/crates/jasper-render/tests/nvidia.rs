//! What only a machine with an NVIDIA card can show; elsewhere these tests say that they were skipped.
use jasper_render::color::OutputColor;
use jasper_render::cuda::{Cuda, host_to_dev};
use jasper_render::nvenc::{Encoder, Nvenc, Packet, Settings};
use std::sync::{Arc, Mutex};

fn nvenc() -> Option<(Arc<Cuda>, Arc<Nvenc>)> {
    let r = Cuda::open(0).and_then(|c| Nvenc::open(&c).map(|n| (c, n)));
    r.inspect_err(|e| eprintln!("skipped: {e}")).ok()
}

/// A file must not depend on what was encoded before it: some pieces of an export come from an earlier run.
#[test]
fn files_of_one_run_equal_files_made_alone() {
    let Some((cuda, nv)) = nvenc() else { return };
    const SIZE: (usize, usize) = (640, 360);
    // Blocks of noise that move, busier with time.
    let picture = |n: usize| -> Vec<u8> {
        let at = |x: usize, y: usize| (x + 3 * n) / 8 * 7919 ^ y / 8 * 104_729 ^ if n > 60 { x * y * n } else { 0 };
        (0..SIZE.0 * SIZE.1 * 3 / 2).map(|i| (at(i % SIZE.0, i / SIZE.0).wrapping_mul(2_654_435_761) >> 13) as u8).collect()
    };
    let encode = |set: &Settings, from: usize, to: usize, cut: usize| -> Vec<Vec<u8>> {
        let files = Arc::new(Mutex::new(vec![vec![], vec![]]));
        let f = files.clone();
        let take = move |p: Packet| {
            f.lock().unwrap()[usize::from(p.ts >= cut as u64)].extend_from_slice(p.data);
            Ok(())
        };
        let mut e = Encoder::new(&nv, SIZE.0 as u32, SIZE.1 as u32, (60, 1), false, &OutputColor::default(), set, take).unwrap();
        for n in from..to {
            let (slot, ptr, pitch) = e.acquire().unwrap();
            let p = picture(n);
            cuda.copy(&host_to_dev(&p, ptr, pitch, SIZE.0, SIZE.1 * 3 / 2), None).unwrap();
            e.submit(slot, n as u64, n == cut).unwrap();
        }
        e.finish().unwrap();
        let files = files.lock().unwrap().clone();
        files
    };
    for set in [Settings::default(), Settings { codec: "hevc".into(), ..Settings::default() }] {
        let both = encode(&set, 0, 120, 71);
        assert!(both[0] == encode(&set, 0, 71, 71)[0], "the first file, {set:?}");
        assert!(both[1] == encode(&set, 71, 120, 71)[1], "the second file, {set:?}");
    }
}

/// The driver crashes when it loses a session with pictures in flight.
#[test]
fn encoders_dropped_in_the_middle() {
    let Some((_, nv)) = nvenc() else { return };
    let set = Settings { preset: Some(1), lookahead: Some(16), ..Settings::default() };
    for n in 0..12u64 {
        let mut e = Encoder::new(&nv, 1920, 1080, (60, 1), false, &OutputColor::default(), &set, |_| Ok(())).unwrap();
        for ts in 0..20 + 3 * n {
            let slot = e.acquire().unwrap().0;
            e.submit(slot, ts, false).unwrap();
        }
    }
}
