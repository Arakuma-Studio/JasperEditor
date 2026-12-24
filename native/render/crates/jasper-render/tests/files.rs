//! Files without a GPU: the MP4 writer and reader agree, and damaged input ends in an error, never a panic.
use jasper_render::color::OutputColor;
use jasper_render::demux::{Codec, Video};
use jasper_render::mux::Mp4Writer;
use std::path::PathBuf;

const SPS: [u8; 10] = [0x67, 0x64, 0, 0x2a, 0xac, 0x2b, 0x50, 0x3c, 0x01, 0x13];

struct Temp(PathBuf);
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}
fn temp(name: &str) -> Temp {
    Temp(std::env::temp_dir().join(format!("jasper-render-{}-{name}.mp4", std::process::id())))
}

fn unit(kind: u8, n: u8) -> Vec<u8> {
    let mut v = vec![0, 0, 0, 1, kind];
    v.extend((0..40).map(|i| n.wrapping_add(i) | 1));
    v
}

/// Groups of I P B b b in decode order: display 0 4 2 1 3.
fn write(t: &Temp, groups: u64) {
    let headers = [&[0, 0, 0, 1][..], &SPS, &[0, 0, 0, 1, 0x68, 0xee, 0x3c, 0xb0]].concat();
    let mut w = Mp4Writer::create(&t.0, Codec::H264, (1920, 1080), (60, 1), 8, &OutputColor::default(), headers).unwrap();
    for g in 0..groups {
        for (i, (kind, at)) in [(0x65, 0), (0x41, 4), (0x41, 2), (0x01, 1), (0x01, 3)].into_iter().enumerate() {
            w.packet(&unit(kind, i as u8), g * 5 + at, i == 0).unwrap();
        }
    }
    assert_eq!(w.finish().unwrap(), groups * 5);
}

#[test]
fn a_written_file_is_read_back_frame_by_frame() {
    let t = temp("roundtrip");
    write(&t, 3);
    let v = Video::open(&t.0).unwrap();
    assert_eq!((v.codec, v.width, v.height, v.frames()), (Codec::H264, 1920, 1080, 15));
    assert_eq!(v.order[..5], [0, 3, 2, 4, 1]);
    assert_eq!((v.key_before(4), v.key_before(5), v.key_before(14)), (0, 5, 10));
    let mut buf = vec![];
    assert!(v.read(1, &mut buf).unwrap(), "P pictures are references");
    assert_eq!(buf, unit(0x41, 1));
    assert!(!v.read(3, &mut buf).unwrap(), "nal_ref_idc 0 is droppable");
}

#[test]
fn repeated_or_missing_frames_are_refused_by_the_writer() {
    for pts in [[0, 0], [0, 2]] {
        let t = temp(&format!("order{}", pts[1]));
        let mut w = Mp4Writer::create(&t.0, Codec::H264, (64, 64), (60, 1), 8, &OutputColor::default(), vec![]).unwrap();
        pts.iter().for_each(|&p| w.packet(&unit(0x65, 0), p, true).unwrap());
        assert_eq!(w.finish().unwrap_err().code, "E_FRAME_ORDER");
    }
}

#[test]
fn damaged_files_never_panic() {
    let t = temp("fuzz");
    write(&t, 4);
    let good = std::fs::read(&t.0).unwrap();
    let mut seed = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed as usize
    };
    for round in 0..4000 {
        let mut bad = good.clone();
        for _ in 0..1 + next() % 4 {
            let at = next() % bad.len();
            bad[at] = [0, 1, 0x7f, 0xff, next() as u8][next() % 5];
        }
        if round % 5 == 0 {
            bad.truncate(next() % good.len());
        }
        std::fs::write(&t.0, &bad).unwrap();
        if let Ok(v) = Video::open(&t.0) {
            for f in 0..v.frames().min(50) {
                v.key_before(f);
                let _ = v.read(f, &mut vec![]);
            }
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn a_full_disk_is_named() {
    let mut w = Mp4Writer::create("/dev/full".as_ref(), Codec::H264, (64, 64), (60, 1), 8, &OutputColor::default(), vec![]).unwrap();
    let unit = [vec![0, 0, 1], vec![1; 1 << 20]].concat();
    let e = (0..4).find_map(|i| w.packet(&unit, i, false).err()).unwrap();
    assert_eq!((e.code, e.retryable), ("E_DISK_FULL", false));
}
