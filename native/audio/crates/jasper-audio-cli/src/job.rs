//! What the engine hands over: the audio of a render snapshot as plain data. `apps/engine/src/audio/native/job.ts`
//! writes it. Nothing here is trusted: `Job::parse` refuses anything whose sizes, indices or numbers the mixer could
//! not use (`limits`), so the rest of the program needs no checks of its own.
use serde::{Deserialize, Serialize};

pub const VERSION: u32 = 2;
const MAX_RATE: u32 = 192_000;
/// Longest programme: 24 h.
const MAX_SECONDS: u64 = 24 * 3600;
const MAX_CLIPS: usize = 200_000;
const MAX_STRIPS: usize = 1024;
/// Ranges of the sequence in one programme.
const MAX_PARTS: usize = 4096;
const MAX_FILES: usize = 2_000_000;
const MAX_ITEMS: usize = 1_000_000;
/// Samples kept in memory to run clip effects (`MAX_EFFECT_SAMPLES` of apps/engine/src/audio/native/job.ts: longer clips
/// go through the JavaScript engine).
pub const MAX_FX_SAMPLES: u64 = 64 << 20;
/// Positions stay where f64 counts samples exactly.
const MAX_POSITION: i64 = 1 << 50;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Job {
    pub version: u32,
    pub sample_rate: u32,
    /// Sequence frame rate: numerator, denominator.
    pub fps: [u32; 2],
    pub ffmpeg: String,
    /// Arguments in front of every ffmpeg run.
    pub ffmpeg_args: Vec<String>,
    /// File of the results kept between runs (`pack.rs`); absent: nothing is kept.
    #[serde(default)]
    pub pack: Option<String>,
    /// Output channels from the Mix's channels.
    pub out: Matrix,
    /// 5.1 to stereo, of the strips and of the clips.
    pub fold: Matrix,
    pub clip_fold: Matrix,
    pub files: Vec<PcmFile>,
    /// The ranges of the sequence that the programme plays, one after the other.
    pub parts: Vec<Part>,
    /// Samples of the equal-power fade out of every part and into the next.
    pub join_fade: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Part {
    /// First sample (sequence time) and the number of samples.
    pub start: i64,
    pub length: u64,
    /// Processing order: a strip feeds later ones only; the Mix is last.
    pub strips: Vec<Strip>,
    pub clips: Vec<Clip>,
}

pub type Matrix = Vec<Vec<f64>>;

/// Decoded audio on disk (`files.rs`), made when it is missing.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PcmFile {
    pub path: String,
    pub channels: usize,
    /// Most samples it can hold.
    pub frames: u64,
    pub make: Make,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Make {
    /// ffmpeg arguments that write interleaved f32le to stdout.
    Decode { args: Vec<String> },
    /// Clip effects over other files (`fx.rs`).
    Fx { audio: Audio, chain: Vec<Kernel> },
    /// Written before the job started.
    Given,
}

/// Where a clip's samples are: sample `i` of its span is sample `from + i` of a run of files of `per` samples each,
/// the first of which holds chunk `chunk`. Silence outside them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Audio {
    pub file: usize,
    pub count: usize,
    pub chunk: u64,
    pub per: u64,
    pub from: i64,
    /// File channel of each clip channel; -1: muted.
    pub map: Vec<i32>,
}

/// A keyframed or constant value; key times in flicks.
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lane {
    pub value: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keys: Vec<Key>,
}

/// A key and the shape of the segment that leaves it.
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Key {
    pub t: f64,
    pub v: f64,
    #[serde(default)]
    pub hold: bool,
    /// Control points `[x1, y1, x2, y2]` of a cubic time curve; absent: linear.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ease: Option<[f64; 4]>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Strip {
    /// Channels of the bus: 1, 2 or 6.
    pub width: usize,
    pub silent: bool,
    pub input_map: InputMap,
    pub volume_db: Lane,
    /// Muted at 0.5 and over.
    pub mute: Lane,
    pub pan: Lane,
    pub pan51: Pan51,
    pub sends: Vec<Send>,
    /// The strip it feeds; absent: the Mix.
    #[serde(default)]
    pub output: Option<usize>,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum InputMap {
    Stereo,
    Left,
    Right,
    Swap,
    Mono,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pan51 {
    pub x: Lane,
    pub y: Lane,
    pub center: Lane,
    pub lfe: Lane,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Send {
    pub target: usize,
    pub pre_fader: bool,
    pub level_db: Lane,
    pub pan: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Clip {
    pub strip: usize,
    /// Sequence samples `[s0, s1)`.
    pub s0: i64,
    pub s1: i64,
    /// Start and duration in frames, for the gains.
    pub start: f64,
    pub duration: f64,
    /// Content time (flicks) of the first frame, and content flicks per frame (negative: reversed).
    pub source_in: f64,
    pub flicks_per_frame: f64,
    pub gain_db: f64,
    pub volume_db: Lane,
    pub pan: Lane,
    /// Pan a mono clip with the constant-power law.
    pub constant_power: bool,
    /// Levels of the nested sequences it came from: `[first frame, end frame, dB]`.
    #[serde(default)]
    pub nest: Vec<[f64; 3]>,
    #[serde(default)]
    pub fades: Vec<Fade>,
    pub audio: Audio,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Fade {
    pub rises: bool,
    pub start: f64,
    pub frames: f64,
    pub curve: Curve,
    /// Of a shape: the cosine base, and the fade value.
    #[serde(default)]
    pub cosine: bool,
    #[serde(default)]
    pub value: f64,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Curve {
    Linear,
    EqualPower,
    Exponential,
    Shape,
}

/// An effect with constant settings, as numbers its TypeScript twin worked out (`packages/audio-fx`, `kernel()`).
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Kernel {
    /// Biquads in series (`b0 b1 b2 a1 a2` each), then a gain; `blend`: a section's output is `x + (y - x)`.
    Sections {
        sections: Vec<[f64; 5]>,
        blend: bool,
        gain: f64,
    },
    #[serde(rename_all = "camelCase")]
    Distortion {
        curve: u32,
        drive: f64,
        bias: f64,
        dc: f64,
        /// One-pole low-pass coefficient; absent: open.
        #[serde(default)]
        tone: Option<f64>,
        output: f64,
        mix: f64,
    },
    /// `delay` and `capacity` (of the line) in samples.
    Delay {
        delay: f64,
        capacity: usize,
        feedback: f64,
        mix: f64,
    },
    /// 8-line feedback delay network.
    #[serde(rename_all = "camelCase")]
    Reverb {
        lengths: [f64; 8],
        gains: [f64; 8],
        capacity: usize,
        pre_delay: f64,
        pre_capacity: usize,
        damping: f64,
        mix: f64,
    },
    Compressor {
        threshold: f64,
        ratio: f64,
        knee: f64,
        attack: f64,
        release: f64,
        /// RMS detector coefficient; absent: peak.
        #[serde(default)]
        rms: Option<f64>,
        makeup: f64,
    },
    /// Output channels from input channels.
    Matrix { rows: Vec<Vec<f64>> },
    /// One gain, ramped over `ramp` samples to each target from its sample on.
    Gain {
        value: f64,
        ramp: u32,
        steps: Vec<(u64, f64)>,
    },
}

fn finite(what: &str, v: &[f64]) -> Result<(), String> {
    if v.iter().all(|x| x.is_finite()) {
        Ok(())
    } else {
        Err(format!("{what}: not a finite number"))
    }
}

fn check(ok: bool, what: impl Fn() -> String) -> Result<(), String> {
    if ok { Ok(()) } else { Err(what()) }
}

fn width(w: usize) -> bool {
    matches!(w, 1 | 2 | 6)
}

fn matrix(what: &str, m: &Matrix, rows: usize, cols: usize) -> Result<(), String> {
    check(m.len() == rows && m.iter().all(|r| r.len() == cols), || {
        format!("{what}: not a {rows}x{cols} matrix")
    })?;
    m.iter().try_for_each(|r| finite(what, r))
}

impl Lane {
    fn check(&self, what: &str) -> Result<(), String> {
        finite(what, &[self.value])?;
        check(self.keys.len() <= MAX_ITEMS, || {
            format!("{what}: too many keys")
        })?;
        for k in &self.keys {
            finite(what, &[k.t, k.v])?;
            finite(what, &k.ease.unwrap_or_default())?;
        }
        check(self.keys.windows(2).all(|k| k[0].t < k[1].t), || {
            format!("{what}: keys out of order")
        })
    }
}

impl Audio {
    fn check(&self, what: &str, files: &[PcmFile]) -> Result<(), String> {
        let end = self.file.checked_add(self.count);
        check(end.is_some_and(|e| e <= files.len()), || {
            format!("{what}: no such file")
        })?;
        check(self.count > 0, || format!("{what}: no file"))?;
        let channels = files[self.file].channels;
        check(width(self.map.len()), || {
            format!("{what}: bad channel count")
        })?;
        check(
            self.map
                .iter()
                .all(|c| *c >= -1 && *c < channels as i32 && *c < 6),
            || format!("{what}: no such channel"),
        )?;
        check(
            files[self.file..self.file + self.count]
                .iter()
                .all(|f| f.channels == channels),
            || format!("{what}: files of different widths"),
        )?;
        check(
            self.per > 0
                && self.per <= MAX_POSITION as u64
                && self.chunk <= MAX_POSITION as u64 / self.per
                && self.from.unsigned_abs() <= MAX_POSITION as u64,
            || format!("{what}: position out of range"),
        )
    }
}

impl Kernel {
    fn check(&self, channels: usize, rate: u32) -> Result<(), String> {
        // the longest delay line: a whole note at 20 BPM
        let line = |n: usize| (4..=rate as usize * 13).contains(&n);
        match self {
            Kernel::Sections { sections, gain, .. } => {
                check(sections.len() <= 64, || "effect: too many sections".into())?;
                finite("effect", &[*gain])?;
                sections.iter().try_for_each(|s| finite("effect", s))
            }
            Kernel::Distortion {
                drive,
                bias,
                dc,
                tone,
                output,
                mix,
                ..
            } => finite(
                "effect",
                &[*drive, *bias, *dc, tone.unwrap_or(0.0), *output, *mix],
            ),
            Kernel::Delay {
                delay,
                capacity,
                feedback,
                mix,
            } => {
                check(line(*capacity), || "effect: bad delay line".into())?;
                finite("effect", &[*delay, *feedback, *mix])
            }
            Kernel::Reverb {
                lengths,
                gains,
                capacity,
                pre_delay,
                pre_capacity,
                damping,
                mix,
            } => {
                check(line(*capacity) && line(*pre_capacity), || {
                    "effect: bad delay line".into()
                })?;
                finite("effect", lengths)?;
                finite("effect", gains)?;
                finite("effect", &[*pre_delay, *damping, *mix])
            }
            Kernel::Compressor {
                threshold,
                ratio,
                knee,
                attack,
                release,
                rms,
                makeup,
            } => finite(
                "effect",
                &[
                    *threshold,
                    *ratio,
                    *knee,
                    *attack,
                    *release,
                    rms.unwrap_or(0.0),
                    *makeup,
                ],
            ),
            Kernel::Matrix { rows } => matrix("effect", rows, channels, channels),
            Kernel::Gain { value, steps, .. } => {
                finite("effect", &[*value])?;
                check(steps.len() <= MAX_ITEMS, || "effect: too many steps".into())?;
                steps.iter().try_for_each(|s| finite("effect", &[s.1]))
            }
        }
    }
}

fn position(v: i64) -> bool {
    v.unsigned_abs() <= MAX_POSITION as u64
}

impl Job {
    pub fn parse(json: &[u8]) -> Result<Job, String> {
        let job: Job = serde_json::from_slice(json).map_err(|e| format!("job: {e}"))?;
        job.check().map_err(|e| format!("job: {e}"))?;
        Ok(job)
    }

    pub fn channels(&self) -> usize {
        self.out.len()
    }

    /// Samples of the programme.
    pub fn length(&self) -> u64 {
        self.parts.iter().fold(0, |n, p| n.saturating_add(p.length))
    }

    /// Samples per frame.
    pub fn samples_per_frame(&self) -> f64 {
        (self.sample_rate as f64 * self.fps[1] as f64) / self.fps[0] as f64
    }

    fn check(&self) -> Result<(), String> {
        check(self.version == VERSION, || {
            format!("version {} is not {VERSION}", self.version)
        })?;
        check((8000..=MAX_RATE).contains(&self.sample_rate), || {
            "bad sample rate".into()
        })?;
        check(self.fps[0] > 0 && self.fps[1] > 0, || {
            "bad frame rate".into()
        })?;
        check(
            self.length() <= MAX_SECONDS * self.sample_rate as u64
                && self.join_fade <= self.sample_rate
                && self.parts.iter().all(|p| position(p.start)),
            || "bad range".into(),
        )?;
        let clips = self.parts.iter().map(|p| p.clips.len());
        let strips = self.parts.iter().map(|p| p.strips.len());
        check(
            clips.sum::<usize>() <= MAX_CLIPS
                && self.files.len() <= MAX_FILES
                && (1..=MAX_PARTS).contains(&self.parts.len())
                && strips.sum::<usize>() <= MAX_ITEMS,
            || "too large".into(),
        )?;
        for f in &self.files {
            check((1..=64).contains(&f.channels), || {
                "file: bad channel count".into()
            })?;
            check(
                f.frames <= MAX_SECONDS * MAX_RATE as u64 && !f.path.is_empty(),
                || "file: bad size".into(),
            )?;
            if let Make::Fx { audio, chain } = &f.make {
                audio.check("effect source", &self.files)?;
                // (one level: an effect never reads another effect's file)
                check(
                    self.files[audio.file..audio.file + audio.count]
                        .iter()
                        .all(|s| !matches!(s.make, Make::Fx { .. })),
                    || "effect of an effect".into(),
                )?;
                check(
                    audio.map.len() == f.channels
                        && f.frames * f.channels as u64 <= MAX_FX_SAMPLES
                        && chain.len() <= 64,
                    || "effect: bad size".into(),
                )?;
                for k in chain {
                    k.check(f.channels, self.sample_rate)?;
                }
            }
        }
        check(width(self.out.len()), || "bad output".into())?;
        matrix("fold", &self.fold, 2, 6)?;
        matrix("clipFold", &self.clip_fold, 2, 6)?;
        self.parts.iter().try_for_each(|p| self.check_part(p))
    }

    fn check_part(&self, p: &Part) -> Result<(), String> {
        check((1..=MAX_STRIPS).contains(&p.strips.len()), || {
            "bad number of strips".into()
        })?;
        let master = p.strips.len() - 1;
        for (i, s) in p.strips.iter().enumerate() {
            check(width(s.width), || "strip: bad channel count".into())?;
            for l in [
                &s.volume_db,
                &s.mute,
                &s.pan,
                &s.pan51.x,
                &s.pan51.y,
                &s.pan51.center,
                &s.pan51.lfe,
            ] {
                l.check("strip")?;
            }
            check(
                (i == master) == s.output.is_none()
                    && s.output.is_none_or(|o| o > i && o <= master),
                || "strip: bad output".into(),
            )?;
            check(s.sends.len() <= MAX_STRIPS, || {
                "strip: too many sends".into()
            })?;
            for x in &s.sends {
                x.level_db.check("send")?;
                finite("send", &[x.pan])?;
                check(x.target > i && x.target <= master, || {
                    "send: bad target".into()
                })?;
            }
        }
        matrix("out", &self.out, self.out.len(), p.strips[master].width)?;
        for c in &p.clips {
            check(c.strip < p.strips.len(), || "clip: no such strip".into())?;
            check(position(c.s0) && position(c.s1) && c.s0 <= c.s1, || {
                "clip: bad range".into()
            })?;
            finite(
                "clip",
                &[
                    c.start,
                    c.duration,
                    c.source_in,
                    c.flicks_per_frame,
                    c.gain_db,
                ],
            )?;
            c.volume_db.check("clip volume")?;
            c.pan.check("clip pan")?;
            check(
                c.nest.len() <= MAX_ITEMS && c.fades.len() <= MAX_ITEMS,
                || "clip: too large".into(),
            )?;
            c.nest.iter().try_for_each(|n| finite("clip", n))?;
            for f in &c.fades {
                finite("clip fade", &[f.start, f.frames, f.value])?;
            }
            c.audio.check("clip", &self.files)?;
        }
        Ok(())
    }
}
