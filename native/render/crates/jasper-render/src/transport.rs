//! Reads a frame range (`packages/frame-program/src/transport.ts`) as it arrives: append-only tables, then one record per
//! frame. Everything a record refers to is checked here, so the executor can index without looking.
//!
//! Two chunks of our own travel in the same stream, written by the process that starts the renderer:
//!   16 SETUP    JSON, before HEAD: where the media lie and where the result goes (`pipeline::Setup`)
//!   18 STORED   JSON `Stored`: where a producer has put pictures of a baked source, before the frame that shows them
//!   17 PICTURE  u32 bake, u32 index, then `width` x `height` premultiplied RGBA8: a picture of a baked source, some time
//!               before the first frame that shows it
use crate::error::{Error, Result};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;

pub const VERSION: u32 = 1;
/// Flicks per second.
pub const FLICKS: i64 = 705_600_000;

/// Limits that keep a damaged stream from exhausting the machine.
const MAX_JSON: usize = 256 << 20;
const MAX_DATA: usize = 1 << 30;
const MAX_FRAME: usize = 64 << 20;
const MAX_SIZE: u32 = 16384;
const MAX_LUT: u32 = 256;

#[derive(Debug, Clone, Deserialize)]
pub struct Program {
    pub fragment: String,
    #[serde(default)]
    pub vertex: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Store {
    Rgba8,
    Rgba16f,
    Rgba32f,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UniformType {
    Float,
    Vec2,
    Vec3,
    Vec4,
    Mat3,
    Int,
    Bool,
    Ivec2,
    Ivec3,
    Ivec4,
}

impl UniformType {
    /// 32-bit words of one element.
    pub fn words(self) -> usize {
        match self {
            Self::Float | Self::Int | Self::Bool => 1,
            Self::Vec2 | Self::Ivec2 => 2,
            Self::Vec3 | Self::Ivec3 => 3,
            Self::Vec4 | Self::Ivec4 => 4,
            Self::Mat3 => 9,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Uniform {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: UniformType,
    pub count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
pub enum Dim {
    #[default]
    #[serde(rename = "2d")]
    D2,
    #[serde(rename = "3d")]
    D3,
    #[serde(rename = "array")]
    Array,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Filter {
    Linear,
    Nearest,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Sampler {
    pub name: String,
    #[serde(default)]
    pub dim: Dim,
    pub filter: Filter,
    #[serde(default)]
    pub mips: bool,
    #[serde(default)]
    pub layers: u32,
}

impl Sampler {
    pub fn inputs(&self) -> usize {
        if self.dim == Dim::Array { self.layers as usize } else { 1 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Blend {
    Replace,
    Over,
    Add,
    Max,
    Min,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Shape {
    pub program: usize,
    pub format: Store,
    pub blend: Blend,
    pub samplers: Vec<Sampler>,
    pub uniforms: Vec<Uniform>,
    pub label: String,
    #[serde(skip)]
    pub inputs: usize,
    #[serde(skip)]
    pub words: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Matrix {
    Bt601,
    Bt709,
    Bt2020,
    Rgb,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Range {
    Tv,
    Pc,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Siting {
    Center,
    Left,
    Topleft,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Alpha {
    None,
    Straight,
    Premultiplied,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoColor {
    pub matrix: Matrix,
    pub range: Range,
    pub siting: Siting,
    pub bit_depth: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum SourceKind {
    Video {
        media_id: String,
        #[serde(default)]
        file: Option<String>,
        color: VideoColor,
        alpha: Alpha,
        #[serde(default)]
        invert_alpha: bool,
        rotation: u32,
        #[serde(default)]
        deinterlace: Option<String>,
        store: Store,
    },
    Image {
        media_id: String,
    },
    Baked {
        bake: usize,
        key: String,
        frames: u32,
    },
    Solid {
        color: [f32; 4],
    },
    Texels {
        format: Store,
        data: usize,
    },
    Lut3d {
        size: u32,
        data: usize,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct Source {
    pub width: u32,
    pub height: u32,
    pub opaque: bool,
    #[serde(flatten)]
    pub kind: SourceKind,
}

/// A picture asked of a producer, whose payload the renderer passes on.
#[derive(Debug, Clone, Deserialize)]
pub struct Bake {
    pub key: String,
    pub width: u32,
    pub height: u32,
    /// The part of the layer the picture shows, and its pixels per layer pixel.
    pub rect: [f64; 4],
    pub scale: f64,
    /// Absent: the picture does not change with time.
    #[serde(default)]
    pub frames: Option<Vec<serde::de::IgnoredAny>>,
    #[serde(default)]
    pub payload: Option<Box<RawValue>>,
}

impl Bake {
    pub fn many(&self) -> bool {
        self.frames.is_some()
    }

    /// What the rasteriser draws for picture `index`, and its number among the different ones: `{kind: "still", scene}`
    /// or `{kind: "frames", scenes, at}`, where picture i is `scenes[at[i]]`.
    pub fn scene(&self, index: u32) -> Option<(u32, &RawValue)> {
        #[derive(Deserialize)]
        #[serde(tag = "kind", rename_all = "lowercase")]
        enum Kind {
            Still,
            Frames,
        }
        #[derive(Deserialize)]
        struct Payload<'a> {
            #[serde(borrow, default)]
            scene: Option<&'a RawValue>,
            #[serde(borrow, default)]
            scenes: Vec<&'a RawValue>,
            #[serde(default)]
            at: Vec<u32>,
        }
        let raw = self.payload.as_ref()?.get();
        let kind = serde_json::from_str::<Kind>(raw).ok()?;
        let p = serde_json::from_str::<Payload>(raw).ok()?;
        match kind {
            Kind::Still => p.scene.map(|s| (0, s)),
            Kind::Frames => {
                let i = *p.at.get(index as usize)?;
                p.scenes.get(i as usize).map(|s| (i, *s))
            }
        }
    }
}

/// Pictures a producer has written to an append-only file (chunk 18), or why it cannot.
#[derive(Debug, Clone, Deserialize)]
pub struct Stored {
    pub key: String,
    #[serde(default)]
    pub path: Option<PathBuf>,
    #[serde(default)]
    pub pictures: Vec<StoredPicture>,
    #[serde(default)]
    pub error: Option<StoredError>,
}
#[derive(Debug, Clone, Deserialize)]
pub struct StoredError {
    pub code: String,
    pub message: String,
}
/// Rows of premultiplied RGBA8 for a rectangle of the picture, the rest is transparent. `codec` 0 = as they are, 1 = one
/// zstd frame.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct StoredPicture {
    pub index: u32,
    pub offset: u64,
    pub size: u32,
    pub codec: u8,
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Rate {
    pub num: u32,
    pub den: u32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Header {
    pub version: u32,
    pub width: u32,
    pub height: u32,
    pub fps: Rate,
    pub start: i32,
    pub end: i32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    pub clip_id: Option<String>,
    pub feature: String,
    pub detail: String,
}

/// A block of `texels` or `lut3d` numbers. `transient`: only the frame that follows uses it.
#[derive(Debug, Clone)]
pub struct Data {
    pub bytes: Arc<[u8]>,
    pub transient: bool,
}

#[derive(Debug, Default)]
pub struct Tables {
    pub programs: Vec<Program>,
    pub shapes: Vec<Shape>,
    pub sources: Vec<Source>,
    /// A transient block is forgotten after its frame.
    pub data: Vec<Option<Data>>,
    pub bakes: Vec<Bake>,
    refusals: Vec<Refusal>,
}

impl StoredPicture {
    /// Equal names, equal pictures.
    pub fn name(&self) -> [u64; 7] {
        [self.offset, self.size.into(), self.codec.into(), self.x.into(), self.y.into(), self.width.into(), self.height.into()]
    }
}

/// What a pass reads: an earlier pass of the frame, a source use of the frame, or nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ref {
    Empty,
    Pass(usize),
    Source(usize),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Use {
    pub source: usize,
    /// Show the last picture that has started (`at`) instead of the nearest one.
    pub at: bool,
    pub index: i32,
    pub time: i64,
}

#[derive(Debug, Clone)]
pub struct Pass {
    pub shape: usize,
    pub width: u32,
    pub height: u32,
    /// Inside the target.
    pub region: [u32; 4],
    pub base: Ref,
    pub draw: (u32, u32),
    pub key: u64,
    pub inputs: Vec<Ref>,
    /// Uniform words, integers as their bits.
    pub values: Vec<u32>,
}

#[derive(Debug, Clone)]
pub struct Frame {
    pub frame: i32,
    pub same: bool,
    pub sources: Vec<Use>,
    pub passes: Vec<Pass>,
    pub output: Ref,
}

fn bad(m: impl Into<String>) -> Error {
    Error::new("E_JOB_INVALID", format!("frame range: {}", m.into()))
}

struct Words<'a>(&'a [u8]);
impl Words<'_> {
    fn u(&mut self) -> Result<u32> {
        let (a, b) = self.0.split_first_chunk::<4>().ok_or_else(|| bad("truncated frame"))?;
        self.0 = b;
        Ok(u32::from_le_bytes(*a))
    }
    fn i(&mut self) -> Result<i32> {
        self.u().map(u32::cast_signed)
    }
    /// Checks a count against the words that are left, before anything of that size is allocated.
    fn count(&mut self, words: usize) -> Result<usize> {
        let n = self.u()? as usize;
        if n.checked_mul(words).is_none_or(|w| w > self.0.len() / 4) { Err(bad("truncated frame")) } else { Ok(n) }
    }
    fn wide(&mut self) -> Result<u64> {
        Ok(u64::from(self.u()?) | u64::from(self.u()?) << 32)
    }
}

fn reference(r: i32, passes: usize, sources: usize) -> Result<Ref> {
    match r {
        -1 => Ok(Ref::Empty),
        0.. if (r as usize) < passes => Ok(Ref::Pass(r as usize)),
        ..=-2 if ((-2 - i64::from(r)) as usize) < sources => Ok(Ref::Source((-2 - i64::from(r)) as usize)),
        _ => Err(bad("a reference to something later or unknown")),
    }
}

fn size_ok(w: u32, h: u32) -> bool {
    (1..=MAX_SIZE).contains(&w) && (1..=MAX_SIZE).contains(&h)
}

/// A picture a producer made.
pub struct Baked {
    pub bake: usize,
    pub index: u32,
    pub rgba: Vec<u8>,
}

pub struct Reader<R> {
    input: R,
    /// The SETUP chunk.
    pub setup: Option<Vec<u8>>,
    /// Accept frames that leave others out (single pictures).
    pub sparse: bool,
    /// Draw what can be drawn instead of refusing a frame (development only); the reasons go to `refused`.
    pub lenient: bool,
    pub refused: Vec<String>,
    /// Pictures that arrived since they were last taken.
    pub baked: Vec<Baked>,
    pub stored: Vec<Stored>,
    pub header: Header,
    pub tables: Tables,
    frames: u32,
    last: Option<i32>,
    done: bool,
}

fn chunk<R: Read>(r: &mut R) -> Result<(u32, Vec<u8>)> {
    let mut head = [0u8; 8];
    r.read_exact(&mut head).map_err(|_| bad("incomplete stream"))?;
    let word = |i: usize| u32::from_le_bytes([head[i], head[i + 1], head[i + 2], head[i + 3]]);
    let (kind, len) = (word(0), word(4) as usize);
    let limit = match kind {
        1 | 2 => MAX_JSON,
        3 => MAX_DATA,
        4 => MAX_FRAME,
        5 => 4,
        16 => MAX_JSON,
        17 => MAX_DATA,
        18 => MAX_JSON,
        _ => return Err(bad(format!("unknown chunk {kind}"))),
    };
    if len > limit {
        return Err(bad(format!("a chunk of {len} bytes")));
    }
    // Grows with what really arrives, not with what the stream claims.
    let padded = len.next_multiple_of(4);
    let mut data = Vec::with_capacity(padded.min(1 << 20));
    if r.take(padded as u64).read_to_end(&mut data)? != padded {
        return Err(bad("truncated chunk"));
    }
    data.truncate(len);
    Ok((kind, data))
}

impl<R: Read> Reader<R> {
    pub fn new(mut input: R) -> Result<Self> {
        let (mut kind, mut head) = chunk(&mut input)?;
        let mut setup = None;
        if kind == 16 {
            setup = Some(head);
            (kind, head) = chunk(&mut input)?;
        }
        if kind != 1 {
            return Err(bad("no header"));
        }
        let header: Header = serde_json::from_slice(&head).map_err(|e| bad(format!("header: {e}")))?;
        if header.version != VERSION {
            return Err(bad(format!("version {} (this build reads {VERSION})", header.version)));
        }
        if !size_ok(header.width, header.height) || header.fps.num == 0 || header.fps.den == 0 || header.end < header.start {
            return Err(bad("size, frame rate or frames out of range"));
        }
        Ok(Self { input, setup, sparse: false, lenient: false, refused: vec![], last: None, baked: vec![], stored: vec![], header, tables: Tables::default(), frames: 0, done: false })
    }

    /// The next frame, with every table entry it uses already in `tables`; `None` after the last one.
    pub fn next(&mut self) -> Result<Option<Frame>> {
        if self.done {
            return Ok(None);
        }
        loop {
            let (kind, data) = chunk(&mut self.input)?;
            match kind {
                2 => self.append(&data)?,
                3 => {
                    let flags = Words(&data).u()?;
                    self.tables.data.push(Some(Data { bytes: data[4..].into(), transient: flags & 1 != 0 }));
                }
                4 => return self.frame(&data).map(Some),
                17 => {
                    let mut w = Words(&data);
                    let (bake, index) = (w.u()? as usize, w.u()?);
                    let b = self.tables.bakes.get(bake).ok_or_else(|| bad("a picture nobody asked for"))?;
                    if w.0.len() as u64 != u64::from(b.width) * u64::from(b.height) * 4 {
                        return Err(bad("a baked picture of another size"));
                    }
                    self.baked.push(Baked { bake, index, rgba: w.0.into() });
                }
                18 => {
                    let s: Stored = serde_json::from_slice(&data).map_err(|e| bad(format!("stored pictures: {e}")))?;
                    if s.error.is_none() && s.path.as_ref().is_none_or(|p| !p.is_absolute()) || s.pictures.iter().any(|p| p.codec > 1) {
                        return Err(bad("stored pictures without an absolute path, or packed in an unknown way"));
                    }
                    self.stored.push(s);
                }
                5 => {
                    if Words(&data).u()? != self.frames || !self.sparse && i64::from(self.header.start) + i64::from(self.frames) != i64::from(self.header.end) {
                        return Err(bad("missing frames"));
                    }
                    self.done = true;
                    return Ok(None);
                }
                _ => return Err(bad("a header in the middle")),
            }
        }
    }

    /// Forgets the numbers only the last frame used.
    pub fn drop_transient(&mut self) {
        for d in &mut self.tables.data {
            if d.as_ref().is_some_and(|d| d.transient) {
                *d = None;
            }
        }
    }

    fn append(&mut self, json: &[u8]) -> Result<()> {
        #[derive(Deserialize)]
        #[serde(default)]
        #[derive(Default)]
        struct Fresh {
            programs: Vec<Program>,
            shapes: Vec<Shape>,
            sources: Vec<Source>,
            bakes: Vec<Bake>,
            refusals: Vec<Refusal>,
        }
        let f: Fresh = serde_json::from_slice(json).map_err(|e| bad(format!("tables: {e}")))?;
        let t = &mut self.tables;
        t.programs.extend(f.programs);
        t.refusals.extend(f.refusals);
        for b in &f.bakes {
            if !size_ok(b.width, b.height) || !b.rect.iter().all(|v| v.is_finite()) || !b.scale.is_finite() || b.scale <= 0.0 {
                return Err(bad("the size of a baked picture"));
            }
        }
        t.bakes.extend(f.bakes);
        for mut s in f.shapes {
            if s.program >= t.programs.len() {
                return Err(bad(format!("{}: unknown program", s.label)));
            }
            if s.samplers.len() > 32 || s.uniforms.len() > 1024 || s.samplers.iter().any(|x| x.layers > 8) || s.uniforms.iter().any(|u| u.count == 0 || u.count > 4096) {
                return Err(bad(format!("{}: samplers or uniforms out of range", s.label)));
            }
            s.inputs = s.samplers.iter().map(Sampler::inputs).sum();
            s.words = s.uniforms.iter().map(|u| u.kind.words() * u.count as usize).sum();
            t.shapes.push(s);
        }
        for s in f.sources {
            let block = |d: usize, bytes: u64| t.data.get(d).and_then(Option::as_ref).is_some_and(|d| d.bytes.len() as u64 == bytes);
            let ok = size_ok(s.width, s.height)
                && match &s.kind {
                    SourceKind::Video { color, rotation, store, .. } => matches!(rotation, 0 | 90 | 180 | 270) && matches!(color.bit_depth, 8 | 10 | 12 | 14 | 16) && *store != Store::Rgba32f,
                    SourceKind::Baked { bake, frames, .. } => t.bakes.get(*bake).is_some_and(|b| (b.width, b.height) == (s.width, s.height)) && *frames > 0,
                    SourceKind::Solid { color } => color.iter().all(|c| c.is_finite()),
                    SourceKind::Texels { format, data } => match format {
                        Store::Rgba8 => block(*data, u64::from(s.width) * u64::from(s.height) * 4),
                        Store::Rgba32f => block(*data, u64::from(s.width) * u64::from(s.height) * 16),
                        Store::Rgba16f => false,
                    },
                    SourceKind::Lut3d { size, data } => (2..=MAX_LUT).contains(size) && block(*data, u64::from(*size).pow(3) * 12),
                    SourceKind::Image { .. } => true,
                };
            if !ok {
                return Err(bad(format!("source {} is not valid", t.sources.len())));
            }
            t.sources.push(s);
        }
        Ok(())
    }

    fn frame(&mut self, data: &[u8]) -> Result<Frame> {
        let t = &self.tables;
        let mut w = Words(data);
        let (frame, flags, output) = (w.i()?, w.u()?, w.i()?);
        let (ns, np, nr) = (w.count(5)?, w.count(12)?, w.count(1)?);
        let due = self.last.map_or(self.header.start, |l| l.saturating_add(1));
        if frame < due || frame > due && !self.sparse || frame >= self.header.end {
            return Err(bad(format!("frame {frame} is out of order")));
        }
        let same = flags & 1 != 0;
        if same && (self.frames == 0 || ns + np + nr != 0) {
            return Err(bad(format!("frame {frame} repeats nothing")));
        }
        let mut sources = Vec::with_capacity(ns);
        for _ in 0..ns {
            let (source, index, pick, time) = (w.u()? as usize, w.i()?, w.u()?, w.wide()?.cast_signed());
            let Some(s) = t.sources.get(source) else { return Err(bad(format!("frame {frame}: unknown source"))) };
            let fits = match &s.kind {
                SourceKind::Video { .. } => pick == 1 || index >= 0,
                SourceKind::Baked { frames, .. } => u32::try_from(index).is_ok_and(|i| i < *frames),
                SourceKind::Texels { data, .. } | SourceKind::Lut3d { data, .. } => t.data[*data].is_some(),
                _ => true,
            };
            if !fits {
                return Err(bad(format!("frame {frame}: a picture that source {source} does not have")));
            }
            sources.push(Use { source, at: pick == 1, index, time });
        }
        let mut passes: Vec<Pass> = Vec::with_capacity(np);
        for i in 0..np {
            let shape = w.u()? as usize;
            let Some(s) = t.shapes.get(shape) else { return Err(bad(format!("frame {frame}: unknown pass shape"))) };
            let wrong = |m: &str| bad(format!("frame {frame}, pass {i} ({}): {m}", s.label));
            let (width, height) = (w.u()?, w.u()?);
            let r = [w.i()?, w.i()?, w.i()?, w.i()?];
            let base = reference(w.i()?, i, 0)?;
            let draw = (w.u()?, w.u()?);
            let key = w.wide()?;
            if !size_ok(width, height) || draw.0 > 1 << 22 || draw.1 > 1 << 16 || u64::from(draw.0) * u64::from(draw.1) > 1 << 26 {
                return Err(wrong("size or vertices out of range"));
            }
            // A region may reach over the edge; only the part inside is drawn.
            let clip = |at: i32, n: i32, of: u32| {
                let to = |v: i64| v.clamp(0, i64::from(of)) as u32;
                let (a, b) = (to(at.into()), to(i64::from(at) + i64::from(n)));
                (a, b.saturating_sub(a))
            };
            let ((x, rw), (y, rh)) = (clip(r[0], r[2], width), clip(r[1], r[3], height));
            if let Ref::Pass(b) = base {
                let b = &passes[b];
                if (b.width, b.height, t.shapes[b.shape].format) != (width, height, s.format) {
                    return Err(wrong("the base has another size or format"));
                }
            }
            if (s.inputs + s.words) * 4 > w.0.len() {
                return Err(bad("truncated frame"));
            }
            let mut inputs = Vec::with_capacity(s.inputs);
            for sampler in &s.samplers {
                for _ in 0..sampler.inputs() {
                    let x = reference(w.i()?, i, ns)?;
                    let volume = matches!(x, Ref::Source(n) if matches!(t.sources[sources[n].source].kind, SourceKind::Lut3d { .. }));
                    if x != Ref::Empty && volume != (sampler.dim == Dim::D3) {
                        return Err(wrong("a table and a picture are mixed up"));
                    }
                    inputs.push(x);
                }
            }
            let values = (0..s.words).map(|_| w.u()).collect::<Result<Vec<_>>>()?;
            passes.push(Pass { shape, width, height, region: [x, y, rw, rh], base, draw, key, inputs, values });
        }
        if nr > 0 {
            let list = (0..nr).map(|_| t.refusals.get(w.u()? as usize).ok_or_else(|| bad("unknown refusal"))).collect::<Result<Vec<_>>>()?;
            let r = list[0];
            if self.lenient {
                self.refused.extend(list.iter().map(|r| format!("frame {frame}: {} ({})", r.feature, r.detail)));
            } else {
                return Err(Error::new("E_UNSUPPORTED", format!("frame {frame} needs {}, which the renderer cannot draw", r.feature)).detail(format!("{} (clip {})", r.detail, r.clip_id.as_deref().unwrap_or("-"))));
            }
        }
        if !w.0.is_empty() {
            return Err(bad(format!("frame {frame} is longer than its counts")));
        }
        // A repeated frame keeps the reference of the frame it repeats, which means nothing here.
        let output = if same { Ref::Empty } else { reference(output, np, ns)? };
        self.frames += 1;
        self.last = Some(frame);
        Ok(Frame { frame, same, sources, passes, output })
    }
}
