//! The engine as a whole: hostile jobs, results kept between runs, the joins of the parallel AAC encoder.
use crate::aac;
use crate::files::footer;
use crate::job::Job;
use crate::programme::{Pass, Programme};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

const SR: usize = 48_000;

struct Dir(PathBuf);
impl Dir {
    fn new(name: &str) -> Dir {
        let d = std::env::temp_dir().join(format!("jasper-audio-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        Dir(d)
    }
    fn path(&self, name: &str) -> String {
        self.0.join(name).to_string_lossy().into_owned()
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).ok();
    }
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
}

/// Stereo material with tones, noise and hits.
fn pcm(path: &str, seconds: usize, seed: u64) {
    let mut r = Rng(seed);
    let mut b = Vec::new();
    for i in 0..seconds * SR {
        let t = i as f64 / SR as f64;
        let hit = (-(t % 0.7) * 30.0).exp();
        for c in 0..2 {
            let noise = (r.next() >> 40) as f64 / (1u64 << 23) as f64 - 1.0;
            let tone = (t * (700.0 + 90.0 * c as f64 + seed as f64)).sin();
            b.extend_from_slice(&((0.3 * tone + (0.02 + 0.6 * hit) * noise) as f32).to_le_bytes());
        }
    }
    b.extend(footer((seconds * SR) as u64));
    std::fs::write(path, b).unwrap();
}

fn lane(v: f64) -> Value {
    json!({ "value": v })
}

fn strip(output: Value, sends: Value) -> Value {
    json!({"width": 2, "silent": false, "inputMap": "stereo", "volumeDb": lane(0.0), "mute": lane(0.0), "pan": lane(0.0),
        "pan51": {"x": lane(0.0), "y": lane(100.0), "center": lane(0.0), "lfe": lane(-96.0)}, "sends": sends, "output": output})
}

fn clip(strip: usize, file: usize, s0: usize, s1: usize, from: usize) -> Value {
    json!({"strip": strip, "s0": s0, "s1": s1, "start": s0 as f64 / 1600.0, "duration": (s1 - s0) as f64 / 1600.0,
        "sourceIn": 0.0, "flicksPerFrame": 23520000.0, "gainDb": -3.0, "volumeDb": lane(0.0), "pan": lane(0.0),
        "constantPower": false, "fades": [{"rises": true, "start": s0 as f64 / 1600.0, "frames": 5.0, "curve": "equal-power"}],
        "audio": {"file": file, "count": 1, "chunk": 0, "per": 3600 * SR, "from": from, "map": [0, 1]}})
}

/// Two tracks (one automated, with a send into a submix) of `seconds`, in two parts.
fn job(d: &Dir, seconds: usize) -> Value {
    let (a, b) = (d.path("a.f32"), d.path("b.f32"));
    if !std::fs::exists(&a).unwrap() {
        pcm(&a, seconds, 1);
        pcm(&b, seconds, 2);
    }
    let n = seconds * SR;
    let file = |p: &str| json!({"path": p, "channels": 2, "frames": n, "make": {"kind": "given"}});
    let mut t1 = strip(
        json!(3),
        json!([{"target": 2, "preFader": false, "levelDb": lane(-12.0), "pan": 20.0}]),
    );
    t1["volumeDb"] = json!({"value": 0.0, "keys": [{"t": 0.0, "v": -6.0, "ease": [0.33, 0.0, 0.66, 1.0]}, {"t": 1.4e9, "v": 0.0}]});
    let strips = json!([
        t1,
        strip(json!(3), json!([])),
        strip(json!(3), json!([])),
        strip(Value::Null, json!([]))
    ]);
    let half = n / 2;
    json!({"version": 2, "sampleRate": SR, "fps": [30, 1], "joinFade": 192,
        "ffmpeg": std::env::var("JASPER_FFMPEG").unwrap_or("ffmpeg".into()),
        "ffmpegArgs": ["-hide_banner", "-nostdin", "-v", "error"],
        "out": [[1.0, 0.0], [0.0, 1.0]],
        "fold": [[1.0, 0.0, 0.7, 0.0, 0.7, 0.0], [0.0, 1.0, 0.7, 0.0, 0.0, 0.7]],
        "clipFold": [[1.0, 0.0, 0.7, 0.0, 0.7, 0.0], [0.0, 1.0, 0.7, 0.0, 0.0, 0.7]],
        "files": [file(&a), file(&b)],
        "parts": [
            {"start": 0, "length": half, "strips": strips,
                "clips": [clip(0, 0, 0, half, 0), clip(1, 1, 0, n / 3, 0), clip(1, 1, n / 3, n, n / 3)]},
            {"start": half, "length": n - half, "strips": strips,
                "clips": [clip(0, 0, half, n, half), clip(1, 1, n / 3, n, n / 3)]}]})
}

fn open(j: &Value) -> Programme {
    Programme::new(Job::parse(j.to_string().as_bytes()).unwrap()).unwrap()
}

/// A render that starts from the results of an earlier one gives the bits of a render from nothing, after an edit too.
#[test]
fn kept_results_equal_fresh_ones() {
    let d = Dir::new("kept");
    let pass = Pass {
        gain_db: 9.0,
        ceiling_db: -2.0,
        correction: vec![(700, 1.5)],
    };
    let render = |j: &Value, out: &str| {
        let p = open(j);
        let mix = Arc::new(p.mix(None).unwrap());
        let s = p.pass(&mix, &pass).unwrap();
        p.wav(&s, &d.path(out)).unwrap();
        p.pack.save().unwrap();
        (
            p.summary(&mix),
            p.summary(&s),
            std::fs::read(d.path(out)).unwrap(),
        )
    };
    let mut j = job(&d, 24);
    let mut kept = j.clone();
    kept["pack"] = json!(d.path("pack"));
    let first = render(&kept, "1.wav");
    assert!(first == render(&j, "2.wav") && first == render(&kept, "3.wav"));
    for x in [&mut j, &mut kept] {
        x["parts"][0]["clips"][1]["gainDb"] = json!(1.0);
    }
    let edited = render(&kept, "4.wav");
    assert!(edited == render(&j, "5.wav") && edited != first);
}

/// Every decoded block of a joined stream is the one its piece's own encode gives, and at a join (the overlap of two
/// encodes) the decoded audio follows the encoder's input as closely as those two do.
#[test]
fn joins_are_exact() {
    let d = Dir::new("joins");
    let p = open(&job(&d, 60));
    let mix = p.mix(None).unwrap();
    // (without synthesised noise, which is random in every decode)
    let codec = crate::proc::args(&["-c:a", "aac", "-b:a", "192k", "-aac_pns", "0"]);
    let e = aac::encode(&p, &mix, &codec).unwrap();
    assert_eq!((e.joins.len() > 10, e.merged), (true, 0));
    let whole = aac::decode_all(&p.ff, &e, 0).unwrap();
    let input = p.read(&mix, 0, p.len()).unwrap();
    const F: usize = aac::FRAME;
    // what decoded block `frame` (the samples that end at `frame * 1024`) of `x` is off the input
    let noise = |x: &[Vec<f32>], first: usize, frame: usize| -> f64 {
        let (a, b) = ((frame - 1) * F, (frame - 1 - first) * F);
        let off = |c: usize, i: usize| (x[c][b + i] as f64 - input[c][a + i] as f64).powi(2);
        (0..2)
            .flat_map(|c| (0..F).map(move |i| (c, i)))
            .map(|(c, i)| off(c, i))
            .sum()
    };
    let mut from = 1;
    let mut before: Option<(usize, Vec<Vec<f32>>)> = None;
    for (piece, join) in e.joins.iter().chain([&(p.len() / F)]).enumerate() {
        let (first, own) = aac::decode_piece(&p.ff, &e, piece).unwrap();
        // (its first two blocks lack the frames before them; the block at the join is the overlap)
        for frame in from + usize::from(piece > 0)..*join {
            let (a, b) = ((frame - 1) * F, (frame - 1 - first) * F);
            for c in 0..2 {
                assert!(whole[c][a..a + F] == own[c][b..b + F], "frame {frame}");
            }
        }
        if let Some((f, left)) = &before {
            let (l, r) = (noise(left, *f, from), noise(&own, first, from));
            assert!(noise(&whole, 0, from) <= 1.1 * (l + r), "join at {from}");
        }
        before = Some((first, own));
        from = *join;
    }
}

/// A track of 20 clips of 3 s over one long clip that `cut` splits, `out` frames taken out after the first 5 s.
#[cfg(unix)]
fn rippled(d: &Dir, out: usize) -> Value {
    let mut j = job(d, 60);
    let (n, f, at) = (60 * SR, 1600, 5 * SR);
    let gone = out * f;
    let mut clips = Vec::new();
    let mut place = |strip: usize, file: usize, s0: usize, s1: usize| {
        if out == 0 {
            return clips.push(clip(strip, file, s0, s1, s0));
        }
        // the part before the cut, and the one after it moved up
        if s0 < at {
            clips.push(clip(strip, file, s0, s1.min(at), s0));
        }
        let from = s0.max(at + gone);
        if from < s1 {
            clips.push(clip(strip, file, from - gone, s1 - gone, from));
        }
    };
    (0..20).for_each(|i| place(1, 1, i * 3 * SR, (i + 1) * 3 * SR));
    place(2, 0, 0, n);
    for c in &mut clips {
        // (a fade at every cut would be new sound)
        c["fades"] = json!([]);
    }
    let strips = [1, 2, 3].map(|_| strip(json!(3), json!([])));
    let mut strips = json!(strips);
    strips
        .as_array_mut()
        .unwrap()
        .push(strip(Value::Null, json!([])));
    j["parts"] = json!([{"start": 0, "length": n - gone, "strips": strips, "clips": clips}]);
    j
}

/// Taking a few frames out early leaves the rest of the programme as it was computed: the sound is that of a render from
/// nothing, few pieces are encoded, and the file still starts and ends where the programme does.
#[cfg(unix)]
#[test]
fn a_ripple_edit_keeps_what_it_moves() {
    use std::os::unix::fs::PermissionsExt;
    let d = Dir::new("ripple");
    let (log, tool) = (d.path("log"), d.path("ffmpeg"));
    let real = std::env::var("JASPER_FFMPEG").unwrap_or("ffmpeg".into());
    std::fs::write(
        &tool,
        format!("#!/bin/sh\necho x >> '{log}'\nexec '{real}' \"$@\"\n"),
    )
    .unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let codec = crate::proc::args(&["-c:a", "aac", "-b:a", "192k"]);
    let pass = Pass {
        gain_db: 9.0,
        ceiling_db: -2.0,
        correction: vec![],
    };
    let render = |j: &Value, out: &str| {
        let mut j = j.clone();
        j["ffmpeg"] = json!(tool);
        std::fs::remove_file(&log).ok();
        let p = open(&j);
        let s = p.pass(&Arc::new(p.mix(None).unwrap()), &pass).unwrap();
        p.wav(&s, &d.path(out)).unwrap();
        let e = aac::encode(&p, &s, &codec).unwrap();
        let encodes = std::fs::read_to_string(&log).map_or(0, |l| l.lines().count());
        let heard = aac::check(&p, &e, 0.5).unwrap();
        let reduction = p.reduction(&s).unwrap();
        std::fs::write(d.path("a.m4a"), aac::m4a(&e, SR as u32, p.len()).unwrap()).unwrap();
        p.pack.save().unwrap();
        let args = ["-i", &d.path("a.m4a"), "-f", "f32le", "pipe:1"];
        let file = p.ff.collect(&crate::proc::args(&args), None).unwrap();
        let file = crate::proc::planar(&file, 2);
        let x = p.read(&s, 0, p.len()).unwrap();
        assert!((p.len()..p.len() + aac::FRAME).contains(&file[0].len()));
        let energy = |f: &dyn Fn(usize) -> f32| (0..p.len()).map(|i| f(i).powi(2)).sum::<f32>();
        let noise = energy(&|i| file[0][i] - x[0][i]) / energy(&|i| x[0][i]);
        assert!(noise < 0.05, "the file is not the programme: {noise}");
        let wav = std::fs::read(d.path(out)).unwrap();
        (
            encodes,
            wav,
            p.summary(&s),
            reduction,
            heard.loudness.integrated,
        )
    };
    let pack = |mut j: Value| {
        j["pack"] = json!(d.path("pack"));
        j
    };
    let whole = render(&pack(rippled(&d, 0)), "1.wav");
    let cut = render(&pack(rippled(&d, 7)), "2.wav");
    let fresh = render(&rippled(&d, 7), "3.wav");
    assert!(
        whole.0 > 12 && cut.0 <= 4,
        "{} of {} pieces",
        cut.0,
        whole.0
    );
    assert!(cut.1 == fresh.1, "other samples than a render from nothing");
    let (a, b) = (cut.2.0, fresh.2.0);
    assert!((a.integrated - b.integrated).abs() < 1e-9 && a.true_peak_db == b.true_peak_db);
    assert!(cut.3 == fresh.3 && !cut.3.is_empty());
    assert!((cut.4 - fresh.4).abs() < 0.02);
}

/// No job, however damaged, makes the parser or the mixer panic.
#[test]
fn hostile_jobs() {
    let d = Dir::new("hostile");
    let good = job(&d, 1);
    let mut r = Rng(0x9e3779b97f4a7c15);
    let odd = [
        "-1",
        "0",
        "1",
        "3",
        "64",
        "1e308",
        "-1e308",
        "1e-320",
        "9007199254740993",
        "18446744073709551615",
        "-9223372036854775808",
        "null",
        "[]",
        "{}",
        "\"\"",
        "true",
        "0.5",
        "48000",
        "1125899906842624",
    ];
    let mut text = good.to_string();
    // effects over a file, too
    let fx = json!([
        {"kind": "sections", "sections": [[1.0, 0.5, 0.2, -0.3, 0.1]], "blend": true, "gain": 0.5},
        {"kind": "distortion", "curve": 2, "drive": 3.0, "bias": 0.1, "dc": 0.99, "tone": 0.4, "output": 0.7, "mix": 0.9},
        {"kind": "delay", "delay": 900.5, "capacity": 1000, "feedback": 0.4, "mix": 0.5},
        {"kind": "reverb", "lengths": [100.5, 200, 300, 400, 500, 600, 700, 800], "gains": [0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8, 0.8],
            "capacity": 900, "preDelay": 20.0, "preCapacity": 100, "damping": 0.4, "mix": 0.3},
        {"kind": "compressor", "threshold": -20.0, "ratio": 4.0, "knee": 6.0, "attack": 0.9, "release": 0.99, "rms": 0.9, "makeup": 1.0},
        {"kind": "matrix", "rows": [[0.5, 0.5], [0.5, 0.5]]},
        {"kind": "gain", "value": 1.0, "ramp": 240, "steps": [[3200, 0.0], [9600, 1.0]]}]);
    let mut with = good.clone();
    let audio =
        json!({"file": 0, "count": 1, "chunk": 0, "per": 30 * SR, "from": 0, "map": [0, 1]});
    with["files"].as_array_mut().unwrap().push(
        json!({"path": d.path("fx.f32"), "channels": 2, "frames": SR / 2,
        "make": {"kind": "fx", "audio": audio, "chain": fx}}),
    );
    with["parts"][0]["clips"][0]["audio"]["file"] = json!(2);
    // a clip whose level and pan move, inside a nested sequence
    let keys =
        json!([{"t": 0.0, "v": -20.0}, {"t": 1e8, "v": 3.0, "hold": true}, {"t": 2e8, "v": 0.0}]);
    let moving = &mut with["parts"][0]["clips"][1];
    moving["volumeDb"]["keys"] = keys.clone();
    moving["pan"]["keys"] = keys;
    moving["nest"] = json!([[0.0, 4.0, -3.0], [4.0, 9.0, 1.0]]);
    let with = with.to_string();
    Job::parse(with.as_bytes()).unwrap();
    let mut rendered = 0;
    for round in 0..6000 {
        let mut b = if round % 2 == 0 {
            text.clone()
        } else {
            with.clone()
        }
        .into_bytes();
        for _ in 0..1 + r.below(3) {
            // a number or a literal replaced, a stretch removed or repeated, a byte changed
            let at = r.below(b.len());
            match r.below(8) {
                0 => b[at] = r.next() as u8,
                1 => drop(b.drain(at..(at + r.below(40)).min(b.len()))),
                2 => {
                    let part = b[at..(at + r.below(200)).min(b.len())].to_vec();
                    b.splice(at..at, part);
                }
                _ => {
                    let digit = |c: &u8| c.is_ascii_digit() || matches!(c, b'.' | b'-' | b'e');
                    let Some(a) = (at..b.len()).find(|i| digit(&b[*i]) && !digit(&b[i - 1])) else {
                        continue;
                    };
                    let z = (a..b.len()).find(|i| !digit(&b[*i])).unwrap_or(b.len());
                    b.splice(a..z, odd[r.below(odd.len())].bytes());
                }
            }
        }
        let Ok(mut j) = Job::parse(&b) else { continue };
        if j.length() > 4 * SR as u64 || j.files.iter().any(|f| f.frames > 4 * SR as u64) {
            continue; // (valid, and long to render)
        }
        j.ffmpeg = "/nonexistent".into();
        j.pack = None;
        // (only this test's folder is written to)
        j.files.iter_mut().for_each(|f| {
            if !f.path.starts_with(&d.path("")) {
                f.path = d.path("none");
            }
        });
        rendered += 1;
        if let Ok(p) = Programme::new(j) {
            if let Ok(m) = p.mix(None) {
                let pass = Pass {
                    gain_db: 3.0,
                    ceiling_db: -1.0,
                    correction: vec![(3, 2.0), (u32::MAX, 1.0), (4, f32::NAN)],
                };
                p.pass(&Arc::new(m), &pass).ok();
            }
        }
        std::fs::remove_file(d.path("fx.f32")).ok();
    }
    assert!(rendered > 300, "only {rendered} jobs were rendered");
    // truncated anywhere
    while !text.is_empty() {
        text.truncate(text.len() - 1 - r.below(40).min(text.len() - 1));
        assert!(Job::parse(text.as_bytes()).is_err());
    }
}
