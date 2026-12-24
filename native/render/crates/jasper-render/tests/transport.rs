//! The native reader against bytes of the reference writer (`range.ts`).
use jasper_render::error::Result;
use jasper_render::transport::{Frame, Reader, Ref, SourceKind};

const RANGE: &[u8] = include_bytes!("range.bin");
const LIST: &[u8] = include_bytes!("list.bin");

fn read(bytes: &[u8]) -> (Vec<Frame>, Result<()>) {
    let mut r = match Reader::new(bytes) {
        Ok(r) => r,
        Err(e) => return (vec![], Err(e)),
    };
    let mut frames = vec![];
    loop {
        match r.next() {
            Ok(Some(f)) => frames.push(f),
            Ok(None) => return (frames, Ok(())),
            Err(e) => return (frames, Err(e)),
        }
        r.drop_transient();
    }
}

#[test]
fn reads_what_the_planner_writes() {
    let (frames, end) = read(RANGE);
    // The last frame carries a refusal: an error that names the feature, never a frame without it.
    let e = end.unwrap_err();
    assert!(e.code == "E_UNSUPPORTED" && e.message.contains("needs x"), "{e}");
    assert_eq!(frames.len(), 2);
    let (f, p) = (&frames[0], &frames[0].passes[0]);
    assert_eq!((f.sources[0].at, f.sources[0].index, f.sources[0].time), (true, -1, -705_600_000_123));
    assert_eq!((p.region, p.key, p.base), ([0, 4, 64, 32], (1 << 53) - 1, Ref::Empty));
    assert_eq!(p.inputs, [Ref::Source(0), Ref::Empty, Ref::Source(3), Ref::Source(1)]);
    assert_eq!(p.values, [0.1f32.to_bits(), (-2f32).to_bits(), 1e-30f32.to_bits(), 4f32.to_bits(), -7i32 as u32, 0x7fc0_0001]);
    assert_eq!((f.passes[1].draw, f.output, frames[1].same), ((6, 1000), Ref::Pass(1), true));

    let mut r = Reader::new(RANGE).unwrap();
    r.next().unwrap();
    assert!(matches!(&r.tables.sources[1].kind, SourceKind::Video { rotation: 90, .. }));
    r.drop_transient();
    assert!(r.tables.data[0].is_some() && r.tables.data[1].is_none());
}

#[test]
fn damaged_streams_end_in_an_error() {
    for whole in [RANGE, LIST] {
        for cut in 0..whole.len() {
            assert!(read(&whole[..cut]).1.is_err());
        }
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        for _ in 0..200_000 {
            let mut bad = whole.to_vec();
            for _ in 0..3 {
                seed ^= seed << 13;
                seed ^= seed >> 7;
                seed ^= seed << 17;
                let at = (seed >> 8) as usize % bad.len();
                bad[at] = seed as u8;
            }
            assert!(read(&bad).0.len() <= 4);
        }
    }
}
