//! The executor on Mesa's software rasteriser (no GPU needed; EGL and ffmpeg are): known frames of `scene.ts` and `list.ts`.
use jasper_render::gl::Device;
use jasper_render::pipeline::{Options, render};

const SCENE: &[u8] = include_bytes!("scene.bin");
const LIST: &[u8] = include_bytes!("list.bin");
const SIZE: usize = 64;

/// Renders to raw NV12 and returns the luma of each frame as 0..1 in each of its four quarters:
/// upper left, upper right, lower left, lower right.
fn quarters(name: &str, scene: &[u8], batch: usize) -> Vec<[f32; 4]> {
    let out = std::env::temp_dir().join(format!("jasper-render-{}-{name}.yuv", std::process::id()));
    let mut setup = serde_json::json!({ "output": out, "fallbackEncoder": ["-c:v", "rawvideo", "-f", "rawvideo"] }).to_string().into_bytes();
    let mut stream = [16u32.to_le_bytes(), (setup.len() as u32).to_le_bytes()].concat();
    setup.resize(setup.len().next_multiple_of(4), 0);
    stream.extend(setup);
    stream.extend_from_slice(scene);
    let report = render(&mut stream.as_slice(), &Options { device: Some(Device::Software), batch, ..Options::default() }).unwrap();
    let raw = std::fs::read(&out).unwrap();
    std::fs::remove_file(&out).unwrap();
    assert_eq!(raw.len(), report.frames as usize * SIZE * SIZE * 3 / 2);
    let at = |f: &[u8], x: usize, y: usize| (f32::from(f[y * SIZE + x]) - 16.0) / 219.0;
    raw.chunks(SIZE * SIZE * 3 / 2).map(|f| [at(f, 12, 12), at(f, 48, 16), at(f, 16, 40), at(f, 48, 56)]).collect()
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
