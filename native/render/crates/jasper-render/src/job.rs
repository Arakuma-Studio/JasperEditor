//! The job format, read from standard input as JSON lines: a header, then one line per output frame (or per run of
//! frames that only differ in their source frames). Everything is validated here before it reaches the GPU.
use crate::error::{Error, Result};
use crate::gl::yuv::Chroma;
use crate::gl::{Format, Value};
use crate::nvenc::Settings;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

pub const VERSION: u32 = 1;
/// Limits that keep a damaged job from exhausting the machine.
const MAX_LINE: usize = 64 << 20;
const MAX_PASSES: usize = 4096;
const MAX_INPUTS: usize = 32;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Header {
    pub version: u32,
    pub width: u32,
    pub height: u32,
    /// Frame rate as a fraction.
    pub fps: (u32, u32),
    pub output: PathBuf,
    #[serde(default)]
    pub encoder: Settings,
    /// Arguments of an ffmpeg encoder used when there is no NVENC, e.g. `["-c:v","libopenh264","-b:v","12M"]`.
    #[serde(default)]
    pub fallback_encoder: Vec<String>,
    #[serde(default)]
    pub sources: BTreeMap<String, Source>,
    #[serde(default)]
    pub programs: BTreeMap<String, ProgramSource>,
    /// How 4:2:0 chroma is read and written.
    #[serde(default)]
    pub chroma_in: Chroma,
    #[serde(default)]
    pub chroma_out: Chroma,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    /// Compressed 4:2:0 video, decoded on the GPU (or by the software decoder of `hybrid`).
    #[default]
    Video,
    /// Video ffmpeg decodes to RGBA (ProRes, alpha, formats NVDEC refuses).
    Rgba,
    /// One picture, kept in GPU memory for the whole job.
    Still,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    pub path: PathBuf,
    #[serde(default)]
    pub kind: SourceKind,
    /// Size and rate, needed for `rgba` and `still`.
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub fps: Option<(u32, u32)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProgramSource {
    pub fragment: String,
    #[serde(default)]
    pub vertex: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Blend {
    #[default]
    Replace,
    Over,
    Add,
    Max,
    Min,
}

fn one() -> u32 {
    1
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pass {
    pub program: String,
    /// Name of the texture drawn into; absent = the output frame. Drawing again into a name keeps its content.
    #[serde(default)]
    pub target: Option<String>,
    /// Size of a new target; 0 = the output size.
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub format: Format,
    #[serde(default)]
    pub nearest: bool,
    #[serde(default)]
    pub mipmaps: bool,
    #[serde(default)]
    pub blend: Blend,
    /// Clears the target to transparent first.
    #[serde(default)]
    pub clear: bool,
    #[serde(default)]
    pub uniforms: BTreeMap<String, Value>,
    /// Sampler name -> input, source or target name.
    #[serde(default)]
    pub textures: BTreeMap<String, String>,
    /// For programs with their own vertex shader.
    #[serde(default)]
    pub vertices: u32,
    #[serde(default = "one")]
    pub instances: u32,
}

/// A decoded frame a run of output frames shows.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub source: String,
    /// Source frame, counted in display order, of the first output frame of the line.
    pub frame: u32,
    /// Source frames per output frame.
    #[serde(default = "unit")]
    pub step: f64,
}
fn unit() -> f64 {
    1.0
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frames {
    /// Output frames described by this line.
    #[serde(default = "one")]
    pub count: u32,
    #[serde(default)]
    pub inputs: BTreeMap<String, Input>,
    pub passes: Vec<Pass>,
}

fn bad(m: impl Into<String>) -> Error {
    Error::new("E_JOB_INVALID", m)
}

pub fn parse_header(line: &str) -> Result<Header> {
    let h: Header = serde_json::from_str(line).map_err(|e| bad(format!("job header: {e}")))?;
    if h.version != VERSION {
        return Err(bad(format!("job version {} is not supported (this build reads {VERSION})", h.version)));
    }
    if !(64..=8192).contains(&h.width) || !(64..=8192).contains(&h.height) || h.width % 2 != 0 || h.height % 2 != 0 {
        return Err(bad(format!("output size {}x{} is out of range", h.width, h.height)));
    }
    if h.fps.0 == 0 || h.fps.1 == 0 || h.fps.0 / h.fps.1 > 1000 {
        return Err(bad("frame rate out of range"));
    }
    for (id, s) in &h.sources {
        if s.kind != SourceKind::Video && (s.width == 0 || s.height == 0 || s.width > 16384 || s.height > 16384) {
            return Err(bad(format!("source {id} needs a size")));
        }
        if s.kind == SourceKind::Rgba && s.fps.is_none_or(|f| f.0 == 0 || f.1 == 0) {
            return Err(bad(format!("source {id} needs a frame rate")));
        }
    }
    Ok(h)
}

pub fn parse_frames(line: &str, h: &Header) -> Result<Frames> {
    if line.len() > MAX_LINE {
        return Err(bad("job line too long"));
    }
    let f: Frames = serde_json::from_str(line).map_err(|e| bad(format!("job frames: {e}")))?;
    if f.count == 0 || f.count > 10_000_000 || f.passes.is_empty() || f.passes.len() > MAX_PASSES || f.inputs.len() > MAX_INPUTS {
        return Err(bad("frame count, passes or inputs out of range"));
    }
    for (name, i) in &f.inputs {
        match h.sources.get(&i.source) {
            None => return Err(bad(format!("input {name} names an unknown source"))),
            Some(s) if s.kind == SourceKind::Still => return Err(bad(format!("input {name} is a still: name the source itself as the texture"))),
            Some(_) => {}
        }
        if !i.step.is_finite() || !(0.0..=1000.0).contains(&i.step) {
            return Err(bad(format!("input {name} has an invalid step")));
        }
    }
    let mut drawn = std::collections::HashSet::new();
    for p in &f.passes {
        if !p.program.starts_with('@') && !h.programs.contains_key(&p.program) {
            return Err(bad(format!("unknown program {}", p.program)));
        }
        if p.vertices > 1 << 22 || p.instances > 1 << 16 || p.vertices as u64 * p.instances as u64 > 1 << 26 {
            return Err(bad("too much geometry in a pass"));
        }
        for t in p.textures.values() {
            let known = f.inputs.contains_key(t) || drawn.contains(t.as_str()) || h.sources.get(t).is_some_and(|s| s.kind == SourceKind::Still);
            if !known {
                return Err(bad(format!("texture {t} is not an input, a still or an earlier target")));
            }
            if p.target.as_ref() == Some(t) {
                return Err(bad(format!("a pass reads and writes {t}")));
            }
        }
        if let Some(t) = &p.target {
            drawn.insert(t.as_str());
        }
    }
    if f.passes.last().is_none_or(|p| p.target.is_some()) {
        return Err(bad("the last pass must draw the output frame"));
    }
    Ok(f)
}
