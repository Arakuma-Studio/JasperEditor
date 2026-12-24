//! What the engine hands over: the audio of a render snapshot as plain data (times in samples of the mix rate, gains as
//! the mixer reads them). Clips whose effects are not native arrive as rendered stems.
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub ffmpeg: String,
    pub sample_rate: u32,
    pub fps_num: f64,
    pub fps_den: f64,
    /// First rendered sample (sequence time) and the number of samples.
    pub start: i64,
    pub length: usize,
    pub soxr: bool,
    /// Track strips in processing order (all feed the Mix).
    pub tracks: Vec<Strip>,
    pub master: Strip,
    pub clips: Vec<Clip>,
    #[serde(default)]
    pub delivery: Option<Delivery>,
}

#[derive(Deserialize)]
pub struct Strip {
    pub gain: f64,
    pub gl: f64,
    pub gr: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Clip {
    pub track: usize,
    /// Sequence samples `[s0, s1)`.
    pub s0: i64,
    pub s1: i64,
    /// Clip start (frames) and duration, for the gains.
    pub start: f64,
    pub duration: f64,
    pub gain_db: f64,
    pub volume_db: f64,
    /// Linear volume keyframes: (clip-local frame, dB).
    #[serde(default)]
    pub volume_keys: Vec<(f64, f64)>,
    #[serde(default)]
    pub fades: Vec<Fade>,
    pub gl: f64,
    pub gr: f64,
    pub audio: Audio,
}

#[derive(Deserialize, Clone)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Audio {
    /// A decode of its own: ffmpeg arguments that write the span as interleaved f32le.
    Args { args: Vec<String>, channels: usize },
    /// The span read from a source decoded once: `at` = its first sample at the mix rate, `lead` silent samples first.
    Source {
        path: String,
        stream: u32,
        rate: u32,
        channels: usize,
        at: i64,
        lead: usize,
        map: Vec<usize>,
    },
    /// Already rendered (clip effects applied), interleaved f32le.
    Stem { path: String, channels: usize },
}

#[derive(Deserialize)]
pub struct Fade {
    #[serde(rename = "type")]
    pub kind: String,
    pub start: f64,
    pub frames: f64,
    pub curve: String,
    #[serde(default)]
    pub shape: Option<Shape>,
}

#[derive(Deserialize)]
pub struct Shape {
    #[serde(rename = "type")]
    pub kind: String,
    pub value: f64,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub target_lufs: f64,
    pub true_peak_db: f64,
    pub bitrate_kbps: u32,
    pub headroom_db: f64,
    pub loss_lu: f64,
    pub out: String,
}
