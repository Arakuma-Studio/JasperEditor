//! The executor on Mesa's software rasteriser (no GPU needed; EGL and ffmpeg are): known frames of `scene.ts` and `list.ts`.
use jasper_render::gl::Device;
use jasper_render::pipeline::{Options, render};
use serde_json::json;

const SCENE: &[u8] = include_bytes!("scene.bin");
const LIST: &[u8] = include_bytes!("list.bin");
const SIZE: usize = 64;

/// Renders with this setup and returns the bytes of the output.
fn bytes(name: &str, scene: &[u8], batch: usize, mut setup: serde_json::Value) -> Vec<u8> {
    let out = std::env::temp_dir().join(format!("jasper-render-{}-{name}.yuv", std::process::id()));
    setup["output"] = out.to_str().into();
    let mut setup = setup.to_string().into_bytes();
    let mut stream = [16u32.to_le_bytes(), (setup.len() as u32).to_le_bytes()].concat();
    setup.resize(setup.len().next_multiple_of(4), 0);
    stream.extend(setup);
    stream.extend_from_slice(scene);
    render(&mut stream.as_slice(), &Options { device: Some(Device::Software), batch, ..Options::default() }).unwrap();
    let raw = std::fs::read(&out).unwrap();
    std::fs::remove_file(&out).unwrap();
    raw
}

/// The luma of each frame as 0..1 in each of its four quarters: upper left, upper right, lower left, lower right.
fn quarters(name: &str, scene: &[u8], batch: usize) -> Vec<[f32; 4]> {
    let raw = bytes(name, scene, batch, json!({ "fallbackEncoder": ["-c:v", "rawvideo", "-f", "rawvideo"] }));
    let at = |f: &[u8], x: usize, y: usize| (f32::from(f[y * SIZE + x]) - 16.0) / 219.0;
    raw.chunks(SIZE * SIZE * 3 / 2).map(|f| [at(f, 12, 12), at(f, 48, 16), at(f, 16, 40), at(f, 48, 56)]).collect()
}

/// The scene as if it had been planned for more than 8 bits.
fn deep_scene() -> Vec<u8> {
    let old = u32::from_le_bytes(SCENE[4..8].try_into().unwrap()) as usize;
    let mut header: serde_json::Value = serde_json::from_slice(&SCENE[8..8 + old]).unwrap();
    header["depth"] = 16.into();
    let mut text = header.to_string().into_bytes();
    let mut out = [&SCENE[..4], &(text.len() as u32).to_le_bytes()].concat();
    text.resize(text.len().next_multiple_of(4), 0);
    out.extend(text);
    out.extend_from_slice(&SCENE[8 + old.next_multiple_of(4)..]);
    out
}

/// The 16-bit words of a pixel.
fn pixel(raw: &[u8], frame: usize, x: usize, channels: usize, rows: usize) -> Vec<u16> {
    let at = (frame * SIZE * rows + SIZE * 8 + x) * channels * 2;
    raw[at..at + channels * 2].chunks(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect()
}

#[test]
fn ten_bits_in_the_matrix_of_the_output() {
    let raw = bytes("ten", &deep_scene(), 8, json!({ "depth": 10, "color": { "primaries": 9, "transfer": 16, "matrix": 9 }, "fallbackEncoder": ["-c:v", "rawvideo", "-f", "rawvideo"] }));
    // Frame 9 is .8 and .3 in half floats: 8 bits on the way would give 329 instead of 327.
    let code = |x| pixel(&raw, 9, x, 1, SIZE * 3 / 2)[0];
    assert_eq!([code(8) >> 6, code(48) >> 6, code(8) & 63], [765, 327, 0]);
}

/// A table that turns red round and leaves green and blue.
fn table(name: &str) -> std::path::PathBuf {
    let table = std::env::temp_dir().join(format!("jasper-render-{}-{name}.cube", std::process::id()));
    let lines: String = (0..8).map(|i| format!("{} {} {}\n", 1 - (i & 1), i >> 1 & 1, i >> 2)).collect();
    std::fs::write(&table, format!("TITLE \"x\"\nLUT_3D_SIZE 2\n{lines}")).unwrap();
    table
}

#[test]
fn planes_for_the_encoder() {
    let table = table("planes");
    // Cyan at a quarter, in 10 bits; the planes follow each other: Y, Cb, Cr, alpha.
    for (name, across, down, planes) in [("yuva444p10le", 1, 1, 4), ("yuv422p10le", 2, 1, 3), ("yuv420p10le", 2, 2, 3)] {
        let encoder = json!(["-c:v", "rawvideo", "-pix_fmt", name, "-f", "rawvideo"]);
        let raw = bytes(name, &deep_scene(), 8, json!({ "depth": 16, "alpha": true, "color": { "lut": table }, "ffmpeg": encoder }));
        let words: Vec<i32> = raw.chunks(2).map(|b| i32::from(u16::from_le_bytes([b[0], b[1]]))).collect();
        let chroma = SIZE * SIZE / (across * down);
        let frame = &words[6 * (SIZE * SIZE * (planes - 2) + 2 * chroma)..];
        let (luma, less) = (SIZE * 8 + 8, SIZE / across * (8 / down) + 8 / across);
        let got = [frame[luma], frame[SIZE * SIZE + less], frame[SIZE * SIZE + chroma + less]];
        assert!(got.iter().zip([754, 615, 64]).all(|(g, w)| (g - w).abs() <= 1), "{name}: {got:?}");
        if planes == 4 {
            assert!((frame[SIZE * SIZE + 2 * chroma + luma] - 256).abs() <= 1, "{name}: alpha");
        }
    }
    std::fs::remove_file(&table).unwrap();
}

#[test]
fn straight_alpha_and_a_table() {
    let table = table("alpha");
    let encoder = json!(["-c:v", "rawvideo", "-pix_fmt", "rgba64le", "-f", "rawvideo"]);
    let raw = bytes("alpha", &deep_scene(), 8, json!({ "depth": 16, "alpha": true, "color": { "lut": table }, "ffmpeg": encoder }));
    std::fs::remove_file(&table).unwrap();
    let near = |frame, x, want: [f32; 4]| {
        let got = pixel(&raw, frame, x, 4, SIZE);
        assert!(got.iter().zip(want).all(|(g, w)| (f32::from(*g) / 65535.0 - w).abs() < 0.001), "frame {frame}: {got:?} instead of {want:?}");
    };
    near(6, 8, [0.0, 1.0, 1.0, 0.25]);
    near(6, 48, [1.0, 0.0, 0.0, 0.0]);
    near(9, 48, [0.7, 0.3, 0.3, 1.0]);
}

fn expect(name: &str, scene: &[u8], want: &[[f32; 4]]) {
    for batch in [1, 3, 8] {
        let got = quarters(&format!("{name}-{batch}"), scene, batch);
        assert_eq!(got.len(), want.len());
        for (i, (g, w)) in got.iter().zip(want).enumerate() {
            assert!(g.iter().zip(w).all(|(a, b)| (a - b).abs() < 0.006), "{name}, batch {batch}, frame {i}: {g:?} instead of {w:?}");
        }
    }
}

#[test]
fn known_frames() {
    let want = [
        [0.6, 0.2, 0.4, 0.2],
        [0.6, 0.2, 0.4, 0.2],
        [0.8, 0.2, 0.2, 0.2],
        [0.0, 0.2, 0.0, 0.2],
        [0.6; 4],
        [0.5; 4],
        [0.25, 0.0, 0.25, 0.0],
        [0.4; 4],
        [0.0; 4],
        [0.8, 0.3, 0.8, 0.3],
    ];
    expect("scene", SCENE, &want);
}

#[test]
fn draw_lists() {
    // Upper left .6 + .25 * .2, upper right (.4 / 2 + .25) + .2, below the same without the blended draw.
    let want = [[0.65, 0.65, 0.65, 0.6], [0.0, 0.4, 0.8, 0.5], [0.0; 4]];
    expect("list", LIST, &want);
}
