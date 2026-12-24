//! Draws planned frames: brings pictures into textures, runs the passes and leaves NV12 pictures for the encoder.
//! Everything here runs on the one thread that owns the OpenGL context.
use crate::color::Cube;
use crate::cuda::{Cuda, GlResource, Stream, array_to_dev, dev_to_array, host_to_array};
use crate::error::{with_patience, Error, Result};
use crate::gl::api::*;
use crate::gl::program::{Program, Uniform};
use crate::gl::yuv::Form;
use crate::gl::{Context, Format, Programs, Target, Targets, yuv};
use crate::plan::{Act, Plan};
use crate::pool::{Frame, Layout, Pixels};
use crate::transport::{self, Blend, Data, DepthUse, Dim, Filter, List, Mesh, Pass, Ref, Shape, Source, SourceKind, Store, UniformType, Wrap};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

const COPY: &str = "#version 300 es
precision highp float;
uniform highp sampler2D u_source;
in vec2 v_uv;
out vec4 o;
void main() { o = texture(u_source, v_uv); }
";

/// Frames after which a still picture that was not used is forgotten.
const UNUSED: u64 = 1200;

#[derive(Debug, Default, Clone, Copy, serde::Serialize)]
pub struct Timing {
    /// Seconds the render thread spent waiting for decoded frames, copying them in, drawing, copying out, and
    /// waiting for the encoder.
    pub decode_wait: f64,
    pub upload: f64,
    pub draw: f64,
    pub download: f64,
    pub encode_wait: f64,
}

/// What a source use shows.
#[derive(Clone)]
pub enum Picture {
    /// A frame of the decoder pool.
    Video(Arc<Frame>),
    /// RGBA in main memory: a still (straight) or a producer's picture (premultiplied).
    Raw(Arc<crate::bakes::Pixels>),
    /// The tables hold everything (`solid`, `texels`, `lut3d`), or no drawn pass reads it.
    None,
    /// A picture that never came, drawn as nothing (development only).
    Absent,
}

/// Table entries that arrived with a frame.
#[derive(Default)]
pub struct Grown {
    pub programs: Vec<transport::Program>,
    pub shapes: Vec<Shape>,
    pub sources: Vec<Source>,
    pub data: Vec<Option<Data>>,
    pub meshes: Vec<Mesh>,
}

/// One output frame ready to draw.
pub struct Job {
    pub grown: Grown,
    pub frame: transport::Frame,
    pub plan: Plan,
    pub pictures: Vec<Picture>,
}

/// A single-channel texture shared with CUDA.
struct Shared {
    // Declared first: unregistered before the texture goes.
    res: Option<GlResource>,
    tex: Target,
}

struct Interop {
    cuda: Arc<Cuda>,
    stream: Stream,
}

/// A pass shape tied to its compiled program.
struct Bound {
    program: usize,
    /// Uniforms with the place of their words in a record, and the ones of the program the shape does not name.
    uniforms: Vec<(Uniform, usize, usize)>,
    zero: Vec<Uniform>,
    samplers: Vec<BoundSampler>,
}
#[derive(Clone, Copy)]
struct BoundSampler {
    unit: u32,
    dim: Dim,
    /// First input of the record, and how many.
    first: usize,
    count: usize,
    filter: Filter,
    mips: bool,
    wrap: Wrap,
}

/// A video picture as RGBA, for the source it belongs to.
struct Video {
    frame: Arc<Frame>,
    source: usize,
    target: Target,
    /// The last job of the batch that shows it.
    last: usize,
}

struct Static {
    tex: u32,
    /// Pictures can also be drawn from (mipmaps, output); tables cannot.
    target: Option<Target>,
    bytes: u64,
    used: u64,
}

/// A mesh on the GPU.
struct Solid {
    vao: u32,
    buffers: [u32; 2],
    bytes: u64,
    used: u64,
}

/// Pixel buffers for reading pictures back: one is filled while the other is read.
struct Pack {
    buffers: [u32; 2],
    /// Layout and type `ReadPixels` is asked for, and its bytes per pixel.
    read: (u32, u32),
    bytes: usize,
    /// These are the stored bytes.
    direct: bool,
}

pub struct Renderer {
    /// Free input pictures by size and layout, and the encoder pictures.
    inputs: Vec<Shared>,
    outputs: Vec<Shared>,
    /// Output picture of each frame of the last batch.
    shown: Vec<usize>,
    interop: Option<Interop>,
    videos: Vec<Video>,
    /// Frames whose picture was taken over: their copies into textures may still run.
    taken: Vec<Arc<Frame>>,
    statics: HashMap<(usize, i32), Static>,
    static_bytes: u64,
    static_limit: u64,
    arrays: HashMap<(u32, u32, u32, bool, Format), u32>,
    layer_fbo: u32,
    /// Draws nothing but covering triangles.
    vao: u32,
    /// The buffers of the draw list being drawn.
    list_fbo: u32,
    solids: HashMap<usize, Solid>,
    held: HashMap<u64, Target>,
    targets: Targets,
    programs: Programs,
    bound: Vec<Option<Bound>>,
    /// The shape that last set the uniforms of each program.
    last_shape: Vec<usize>,
    dummy: [u32; 3],
    /// By wrap, filter and mipmaps.
    samplers: [[[u32; 2]; 2]; 3],
    tables: Grown,
    pack: Option<Pack>,
    pub cx: Context,
    size: (u32, u32),
    /// The job of the batch being drawn.
    job: usize,
    /// What finished frames become, and the table for their colours.
    form: Form,
    table: Option<(Arc<Cube>, u32)>,
    clock: u64,
}

fn format(s: Store) -> Format {
    match s {
        Store::Rgba8 => Format::Rgba8,
        Store::Rgba16f => Format::Rgba16f,
        Store::Rgba32f => Format::Rgba32f,
        Store::Depth24 => Format::Depth24,
    }
}

/// Rows and format of the texture a frame is copied into, and the bytes of a row.
fn stored_as(f: &Frame) -> (u32, Format, usize) {
    let w = f.width as usize;
    match f.layout {
        Layout::Nv12 => (f.height * 3 / 2, Format::R8, w),
        Layout::P016 => (f.height * 3 / 2, Format::R16ui, w * 2),
        Layout::Rgba => (f.height, Format::Rgba8, w * 4),
        Layout::Rgba16 => (f.height, Format::Rgba16ui, w * 8),
    }
}

/// The uniform a shape declares against the one the program has.
fn fits(kind: UniformType, u: Uniform) -> bool {
    let int = matches!(kind, UniformType::Int | UniformType::Bool | UniformType::Ivec2 | UniformType::Ivec3 | UniformType::Ivec4);
    u.known() && u.width() == kind.words() && u.is_int() == int
}

impl Renderer {
    pub fn new(cx: Context, cuda: Option<&Arc<Cuda>>, texture_limit: u64, static_limit: u64) -> Result<Self> {
        let interop = match cuda {
            Some(c) => Some(Interop { cuda: c.clone(), stream: c.stream()? }),
            None => None,
        };
        let (mut dummy, mut samplers, mut fbos, mut vao) = ([0u32; 3], [[[0u32; 2]; 2]; 3], [0u32; 2], 0);
        let zero = [0u8; 4];
        let gl = &cx.gl;
        // SAFETY: names written to locals; 1x1 textures from a 4-byte pixel.
        unsafe {
            (gl.GenTextures)(3, dummy.as_mut_ptr());
            (gl.BindTexture)(TEXTURE_2D, dummy[0]);
            (gl.TexStorage2D)(TEXTURE_2D, 1, RGBA8, 1, 1);
            (gl.TexSubImage2D)(TEXTURE_2D, 0, 0, 0, 1, 1, RGBA, UNSIGNED_BYTE, zero.as_ptr().cast());
            for (t, name) in [(TEXTURE_2D_ARRAY, dummy[1]), (TEXTURE_3D, dummy[2])] {
                (gl.BindTexture)(t, name);
                (gl.TexStorage3D)(t, 1, RGBA8, 1, 1, 1);
                (gl.TexSubImage3D)(t, 0, 0, 0, 0, 1, 1, 1, RGBA, UNSIGNED_BYTE, zero.as_ptr().cast());
            }
            for (wrap, rows) in samplers.iter_mut().enumerate() {
                let (x, y) = (if wrap == Wrap::Clamp as usize { 0x812F } else { 0x2901 }, if wrap == Wrap::Repeat as usize { 0x2901 } else { 0x812F });
                for (nearest, row) in rows.iter_mut().enumerate() {
                    (gl.GenSamplers)(2, row.as_mut_ptr());
                    let f = if nearest == 1 { NEAREST } else { LINEAR };
                    for (mips, s) in row.iter().enumerate() {
                        let min = if mips == 1 { LINEAR_MIPMAP_LINEAR } else { f };
                        for (p, v) in [(0x2801, min), (0x2800, f), (0x2802, x), (0x2803, y), (0x8072, 0x812F)] {
                            (gl.SamplerParameteri)(*s, p, v);
                        }
                    }
                }
            }
            (gl.GenFramebuffers)(2, fbos.as_mut_ptr());
            (gl.GenVertexArrays)(1, &mut vao);
            (gl.BindVertexArray)(vao);
            (gl.Disable)(DEPTH_TEST);
            (gl.DepthFunc)(0x0203); // LEQUAL
            (gl.ClearDepthf)(1.0);
            (gl.Disable)(0x0BD0); // dithering
            (gl.PixelStorei)(0x0CF5, 1);
            (gl.PixelStorei)(0x0D05, 1);
            (gl.ClearColor)(0.0, 0.0, 0.0, 0.0);
        }
        cx.check("setup")?;
        Ok(Self {
            inputs: vec![],
            outputs: vec![],
            shown: vec![],
            interop,
            videos: vec![],
            taken: vec![],
            statics: HashMap::new(),
            static_bytes: 0,
            static_limit,
            arrays: HashMap::new(),
            layer_fbo: fbos[0],
            vao,
            list_fbo: fbos[1],
            solids: HashMap::new(),
            held: HashMap::new(),
            targets: Targets::new(texture_limit + static_limit),
            programs: Programs::default(),
            bound: vec![],
            last_shape: vec![],
            dummy,
            samplers,
            tables: Grown::default(),
            pack: None,
            cx,
            size: (0, 0),
            job: 0,
            form: Form::default(),
            table: None,
            clock: 0,
        })
    }

    /// Starts a job. Compiled programs and free textures stay. `table`: from the colours of the frames to the output's.
    pub fn begin(&mut self, size: (u32, u32), form: Form, table: Option<Arc<Cube>>) -> Result<()> {
        if let Some(io) = &self.interop {
            io.stream.sync()?;
        }
        self.taken.clear();
        for v in std::mem::take(&mut self.videos) {
            self.targets.give(v.target);
        }
        for (_, t) in std::mem::take(&mut self.held) {
            self.targets.give(t);
        }
        for k in self.statics.keys().copied().collect::<Vec<_>>() {
            self.forget(k);
        }
        for k in self.solids.keys().copied().collect::<Vec<_>>() {
            self.drop_solid(k);
        }
        self.tables = Grown::default();
        self.bound.clear();
        self.last_shape.fill(usize::MAX);
        self.shown.clear();
        if (size, form) != (self.size, self.form) {
            for mut o in self.outputs.drain(..) {
                o.res = None;
                o.tex.delete(&self.cx.gl);
            }
            if let Some(p) = self.pack.take() {
                // SAFETY: own buffers, deleted once.
                unsafe { (self.cx.gl.DeleteBuffers)(2, p.buffers.as_ptr()) };
            }
            (self.size, self.form) = (size, form);
        }
        if let Some((_, t)) = self.table.take() {
            // SAFETY: own texture, deleted once.
            unsafe { (self.cx.gl.DeleteTextures)(1, &t) };
        }
        self.table = table.map(|c| self.table_3d(c.size as i32, &c.values).map(|t| (c, t))).transpose()?;
        // Textures of sizes the last job needed.
        for a in self.arrays.drain() {
            // SAFETY: own texture, deleted once.
            unsafe { (self.cx.gl.DeleteTextures)(1, &a.1) };
        }
        for mut s in self.inputs.drain(..) {
            s.res = None;
            s.tex.delete(&self.cx.gl);
        }
        self.cx.check("a new job")
    }

    /// Draws a program over the whole target, blending off; samplers read exact texels or as set by the caller.
    fn quick(&self, program: usize, out: &Target, tex: u32, set: impl FnOnce(&Program) -> Result<()>) -> Result<()> {
        let gl = &self.cx.gl;
        let p = self.programs.at(program);
        // SAFETY: names of this context.
        unsafe {
            (gl.BindFramebuffer)(FRAMEBUFFER, out.fbo);
            (gl.Viewport)(0, 0, out.width as i32, out.height as i32);
            (gl.Disable)(BLEND);
            (gl.Disable)(SCISSOR_TEST);
            (gl.ActiveTexture)(TEXTURE0);
            (gl.BindTexture)(TEXTURE_2D, tex);
            (gl.BindSampler)(0, 0);
        }
        p.activate(gl);
        set(p)?;
        // SAFETY: a program without vertex attributes.
        unsafe { (gl.DrawArrays)(TRIANGLES, 0, 3) };
        Ok(())
    }

    fn upload(&mut self, w: u32, h: u32, kind: Format, bytes: &[u8]) -> Result<Target> {
        let t = self.target(w, h, kind, false)?;
        self.fill(&t, bytes)?;
        Ok(t)
    }

    fn fill(&self, t: &Target, bytes: &[u8]) -> Result<()> {
        let (layout, element) = match t.format {
            Format::Rgba16ui => (RGBA_INTEGER, UNSIGNED_SHORT),
            Format::Rgba32f => (RGBA, FLOAT),
            Format::Rgba8 => (RGBA, UNSIGNED_BYTE),
            _ => (RED, UNSIGNED_BYTE),
        };
        if (bytes.len() as u64) < u64::from(t.width) * u64::from(t.height) * t.format.bytes() {
            return Err(Error::new("E_INTERNAL", "short picture"));
        }
        // SAFETY: the buffer holds the whole picture (checked).
        unsafe {
            (self.cx.gl.ActiveTexture)(TEXTURE0);
            (self.cx.gl.BindTexture)(TEXTURE_2D, t.tex);
            (self.cx.gl.TexSubImage2D)(TEXTURE_2D, 0, 0, 0, t.width as i32, t.height as i32, layout, element, bytes.as_ptr().cast());
        }
        Ok(())
    }

    /// Uploads straight RGBA and premultiplies it.
    fn ingest(&mut self, size: (u32, u32), bytes: &[u8]) -> Result<Target> {
        let raw = self.upload(size.0, size.1, Format::Rgba8, bytes)?;
        let out = self.target(size.0, size.1, Format::Rgba8, false)?;
        let p = self.programs.get(&self.cx, &yuv::from_rgba(false, transport::Alpha::Straight, false, 0), None)?;
        self.quick(p, &out, raw.tex, |p| p.set(&self.cx.gl, "u_size", &[size.0 as f32, size.1 as f32]))?;
        self.targets.give(raw);
        Ok(out)
    }

    /// Gives back all GPU memory the frame being drawn does not need.
    fn relieve(&mut self) {
        for k in self.statics.iter().filter(|s| s.1.used < self.clock).map(|s| *s.0).collect::<Vec<_>>() {
            self.forget(k);
        }
        for mut s in self.inputs.drain(..) {
            s.res = None;
            s.tex.delete(&self.cx.gl);
        }
        self.targets.clear(&self.cx);
    }

    /// Gives back every texture. Only between jobs; compiled programs stay.
    pub fn empty(&mut self) -> Result<()> {
        // Another size than the last, so that the finished pictures go as well.
        self.begin((0, 0), Form { rgba: !self.form.rgba, ..self.form }, None)?;
        self.targets.clear(&self.cx);
        Ok(())
    }

    /// Runs `make`; when the card is full, again after making room.
    fn with_room<T>(&mut self, make: impl Fn(&mut Self) -> Result<T>) -> Result<T> {
        let mut first = true;
        let r = with_patience(|| {
            if !std::mem::take(&mut first) {
                self.relieve();
                // What a single frame needs at once may exceed the limit.
                self.targets.strict = false;
            }
            make(self)
        });
        self.targets.strict = true;
        r
    }

    fn target(&mut self, w: u32, h: u32, format: Format, mipmaps: bool) -> Result<Target> {
        self.with_room(|r| r.targets.take(&r.cx, w, h, format, mipmaps))
    }

    fn shared(cx: &Context, interop: Option<&Interop>, w: u32, h: u32, format: Format, write: bool) -> Result<Shared> {
        let tex = Target::new(cx, w, h, format, false)?;
        // 1 = read only, 2 = write discard (from CUDA's side).
        let res = interop.map(|i| i.cuda.register_texture(tex.tex, if write { 1 } else { 2 })).transpose().inspect_err(|_| tex.delete(&cx.gl))?;
        Ok(Shared { res, tex })
    }

    /// Makes every video picture of the batch available as an RGBA texture.
    fn bring_in(&mut self, jobs: &[&Job]) -> Result<()> {
        // The copies of the last batch must have ended before its frame buffers go back to the decoders.
        if let Some(io) = &self.interop {
            io.stream.sync()?;
        }
        self.taken.clear();
        let mut wanted: Vec<(Arc<Frame>, usize, usize)> = Vec::new();
        for (n, j) in jobs.iter().enumerate() {
            for (u, p) in j.frame.sources.iter().zip(&j.pictures) {
                if let Picture::Video(f) = p {
                    match wanted.iter_mut().find(|x| x.1 == u.source && Arc::ptr_eq(&x.0, f)) {
                        Some(x) => x.2 = n,
                        None => wanted.push((f.clone(), u.source, n)),
                    }
                }
            }
        }
        let mut k = 0;
        while k < self.videos.len() {
            let v = &mut self.videos[k];
            if let Some(i) = wanted.iter().position(|x| x.1 == v.source && Arc::ptr_eq(&x.0, &v.frame)) {
                v.last = wanted.swap_remove(i).2;
                k += 1;
            } else {
                let v = self.videos.swap_remove(k);
                self.targets.give(v.target);
            }
        }
        // Each picture is copied into a texture as it is stored, and drawn from there as upright RGB.
        let mut stored: Vec<(Arc<Frame>, usize, usize, Shared)> = Vec::new();
        for (f, source, last) in wanted {
            let (rows, format, row) = stored_as(&f);
            let s = match self.inputs.iter().position(|s| (s.tex.width, s.tex.height, s.tex.format) == (f.width, rows, format)) {
                Some(i) => self.inputs.swap_remove(i),
                None => self.with_room(|r| Self::shared(&r.cx, r.interop.as_ref(), f.width, rows, format, false))?,
            };
            if let Pixels::Host(v) = f.pixels() {
                if v.len() < row * rows as usize {
                    return Err(Error::new("E_INTERNAL", "short picture"));
                }
                if s.res.is_none() {
                    self.fill(&s.tex, v)?;
                }
            }
            stored.push((f, source, last, s));
        }
        let mapped: Vec<_> = stored.iter().filter_map(|(f, _, _, s)| s.res.as_ref().map(|r| (f, r))).collect();
        if let (Some(io), false) = (&self.interop, mapped.is_empty()) {
            let list: Vec<_> = mapped.iter().map(|m| m.1).collect();
            io.cuda.with_mapped(&list, &io.stream, |arrays| {
                for ((f, _), a) in mapped.iter().zip(arrays) {
                    let (rows, _, row) = stored_as(f);
                    // The frames stay in `videos` until the stream has been waited for.
                    let c = match f.pixels() {
                        Pixels::Device(b) => dev_to_array(b.ptr, b.pitch, *a, row, rows as usize),
                        Pixels::Host(v) => host_to_array(v, *a, row, rows as usize),
                    };
                    io.cuda.copy(&c, Some(&io.stream))?;
                }
                Ok(())
            })?;
        }
        for (f, source, last, s) in stored {
            let SourceKind::Video { rotation, store, .. } = &self.tables.sources[source].kind else { return Err(Error::new("E_INTERNAL", "a picture without a video source")) };
            let (w, h) = if rotation % 180 == 90 { (f.height, f.width) } else { (f.width, f.height) };
            let store = format(*store);
            let out = self.target(w, h, store, false)?;
            let SourceKind::Video { color, alpha, invert_alpha, rotation, .. } = &self.tables.sources[source].kind else { return Err(Error::new("E_INTERNAL", "a picture without a video source")) };
            let planar = matches!(f.layout, Layout::Nv12 | Layout::P016);
            let shader = if planar { yuv::to_rgb(f.layout == Layout::P016, color, *rotation) } else { yuv::from_rgba(f.layout == Layout::Rgba16, *alpha, *invert_alpha, *rotation) };
            let p = self.programs.get(&self.cx, &shader, None)?;
            let gl = &self.cx.gl;
            self.quick(p, &out, s.tex.tex, |p| {
                p.set(gl, "u_size", &[f.width as f32, f.height as f32])?;
                if planar {
                    p.set(gl, "u_range", &yuv::range(color))?;
                    p.set(gl, "u_k", &yuv::matrix(color.matrix))?;
                }
                Ok(())
            })?;
            self.inputs.push(s);
            self.videos.push(Video { frame: f, source, target: out, last });
        }
        self.cx.check("input frames")
    }

    /// A texture of `n`^3 RGB numbers, red fastest.
    fn table_3d(&self, n: i32, values: &[f32]) -> Result<u32> {
        if values.len() != (n * n * n * 3) as usize {
            return Err(Error::new("E_INTERNAL", "a table of the wrong size"));
        }
        let (gl, mut tex) = (&self.cx.gl, 0);
        // SAFETY: a name written to a local; the values were counted.
        unsafe {
            (gl.GenTextures)(1, &mut tex);
            (gl.ActiveTexture)(TEXTURE0);
            (gl.BindTexture)(TEXTURE_3D, tex);
            (gl.TexStorage3D)(TEXTURE_3D, 1, RGB32F, n, n, n);
            (gl.TexParameteri)(TEXTURE_3D, 0x2801, NEAREST);
            (gl.TexParameteri)(TEXTURE_3D, 0x2800, NEAREST);
            (gl.TexSubImage3D)(TEXTURE_3D, 0, 0, 0, 0, n, n, n, RGB, FLOAT, values.as_ptr().cast());
        }
        self.cx.check("3D table").inspect_err(|_| {
            // SAFETY: own texture, deleted once.
            unsafe { (gl.DeleteTextures)(1, &tex) }
        })?;
        Ok(tex)
    }

    /// A picture or table that stays between frames.
    fn fixed(&mut self, source: usize, index: i32, picture: &Picture) -> Result<(u32, Option<Target>)> {
        let clock = self.clock;
        if let Some(s) = self.statics.get_mut(&(source, index)) {
            s.used = clock;
            return Ok((s.tex, s.target));
        }
        let s = &self.tables.sources[source];
        let (w, h) = (s.width, s.height);
        let block = |d: usize| self.tables.data.get(d).cloned().flatten().ok_or_else(|| Error::new("E_INTERNAL", "a data block is gone"));
        let (tex, target, bytes) = match (&s.kind, picture) {
            (SourceKind::Image { .. }, Picture::Raw(b)) => {
                let t = self.ingest((w, h), &b.clone())?;
                (t.tex, Some(t), t.bytes())
            }
            (SourceKind::Baked { .. }, Picture::Raw(b)) => {
                let t = self.upload(w, h, Format::Rgba8, &b.clone())?;
                (t.tex, Some(t), t.bytes())
            }
            (SourceKind::Solid { color }, _) => {
                let t = self.upload(1, 1, Format::Rgba8, &color.map(|c| (c.clamp(0.0, 1.0) * 255.0 + 0.5) as u8))?;
                (t.tex, Some(t), t.bytes())
            }
            (SourceKind::Texels { format: f, data }, _) => {
                let (f, d) = (format(*f), block(*data)?);
                let t = self.upload(w, h, f, &d.bytes)?;
                (t.tex, Some(t), t.bytes())
            }
            (SourceKind::Lut3d { size, data }, _) => {
                let d = block(*data)?;
                let values: Vec<f32> = d.bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
                let tex = self.table_3d(*size as i32, &values)?;
                (tex, None, d.bytes.len() as u64)
            }
            _ => return Err(Error::new("E_INTERNAL", "a source without its picture")),
        };
        // Text of an export is seldom needed again.
        for k in self.statics.iter().filter(|s| s.1.used + UNUSED < clock).map(|s| *s.0).collect::<Vec<_>>() {
            self.forget(k);
        }
        self.static_bytes += bytes;
        self.statics.insert((source, index), Static { tex, target, bytes, used: clock });
        while self.static_bytes > self.static_limit {
            // The one unused for longest; never one of this frame.
            let Some(k) = self.statics.iter().filter(|s| s.1.used < clock).min_by_key(|s| s.1.used).map(|s| *s.0) else { break };
            self.forget(k);
        }
        Ok((tex, target))
    }

    fn forget(&mut self, key: (usize, i32)) {
        let Some(s) = self.statics.remove(&key) else { return };
        self.static_bytes -= s.bytes;
        match s.target {
            Some(t) => self.targets.give(t),
            // SAFETY: own texture, deleted once.
            None => unsafe { (self.cx.gl.DeleteTextures)(1, &s.tex) },
        }
    }

    fn bind(&mut self, shape: usize) -> Result<()> {
        if self.bound.len() <= shape {
            self.bound.resize_with(self.tables.shapes.len(), || None);
        }
        if self.bound[shape].is_some() {
            return Ok(());
        }
        let s = &self.tables.shapes[shape];
        let named = |mut e: Error| {
            e.message = format!("{}: {}", s.label, e.message);
            e
        };
        let source = usize::try_from(s.program).ok().and_then(|p| self.tables.programs.get(p)).ok_or_else(|| Error::new("E_INTERNAL", "a shape without a program"))?;
        let program = self.programs.get(&self.cx, &source.fragment, source.vertex.as_deref()).map_err(named)?;
        self.last_shape.resize(self.last_shape.len().max(program + 1), usize::MAX);
        let p = self.programs.at(program);
        let (mut uniforms, mut at) = (vec![], 0);
        for u in &s.uniforms {
            let words = u.kind.words() * u.count as usize;
            if let Some(real) = p.uniforms.get(&u.name) {
                if !fits(u.kind, *real) {
                    return Err(named(Error::new("E_SHADER", format!("uniform {} is declared with another type", u.name))));
                }
                uniforms.push((*real, at, words));
            }
            at += words;
        }
        let zero = p.uniforms.iter().filter(|(n, _)| !s.uniforms.iter().any(|u| u.name == **n)).map(|(_, u)| *u).collect();
        let (mut samplers, mut first) = (vec![], 0);
        for x in &s.samplers {
            let target = match x.dim {
                Dim::D2 => TEXTURE_2D,
                Dim::D3 => TEXTURE_3D,
                Dim::Array => TEXTURE_2D_ARRAY,
            };
            if let Some(unit) = p.samplers.iter().position(|r| r.name == x.name) {
                if p.samplers[unit].target != target {
                    return Err(named(Error::new("E_SHADER", format!("sampler {} is declared with another kind", x.name))));
                }
                samplers.push(BoundSampler { unit: unit as u32, dim: x.dim, first, count: x.inputs(), filter: x.filter, mips: x.mips, wrap: x.wrap });
            }
            first += x.inputs();
        }
        if let Some(r) = p.samplers.iter().find(|r| !s.samplers.iter().any(|x| x.name == r.name)) {
            return Err(named(Error::new("E_SHADER", format!("nothing is given for sampler {}", r.name))));
        }
        self.bound[shape] = Some(Bound { program, uniforms, zero, samplers });
        Ok(())
    }

    /// Runs the passes of one frame; returns the finished picture and whether it goes back to the pool.
    fn draw(&mut self, job: &Job) -> Result<(Target, bool)> {
        let (f, plan) = (&job.frame, &job.plan);
        let n = f.passes.len();
        let mut done: Vec<Option<Target>> = vec![None; n];
        for (i, p) in f.passes.iter().enumerate() {
            match plan.acts[i] {
                Act::Held => done[i] = Some(self.held.remove(&p.key).ok_or_else(|| Error::new("E_INTERNAL", "a kept result is gone"))?),
                Act::Draw => {
                    let t = self.pass(job, i, &mut done)?;
                    done[i] = Some(t);
                }
                Act::Skip | Act::Same(_) => continue,
            }
            // Results read for the last time by this pass.
            for r in p.inputs.iter().chain([&p.base]) {
                if let (Ref::Pass(j), Act::Draw) = (*r, plan.acts[i]) {
                    let j = if let Act::Same(k) = plan.acts[j] { k } else { j };
                    if plan.last[j] == i && !plan.keep[j] {
                        if let Some(t) = done[j].take() {
                            self.targets.give(t);
                        }
                    }
                }
            }
        }
        let (out, owned) = match f.output {
            Ref::Pass(p) => {
                let p = if let Act::Same(k) = plan.acts[p] { k } else { p };
                (done[p].ok_or_else(|| Error::new("E_INTERNAL", "a frame without its picture"))?, false)
            }
            Ref::Source(s) => {
                let (tex, t) = self.source(job, s)?;
                match t {
                    Some(t) if (t.width, t.height) == self.size => (t, false),
                    _ => (self.cover(tex)?, true),
                }
            }
            Ref::Empty => (self.cover(self.dummy[0])?, true),
        };
        for (i, t) in done.into_iter().enumerate() {
            let Some(t) = t else { continue };
            if plan.keep[i] {
                self.held.insert(f.passes[i].key, t);
            } else {
                // Used only by commands already sent: the pool may hand it out again.
                self.targets.give(t);
            }
        }
        Ok((out, owned))
    }

    /// A picture brought to the output size.
    fn cover(&mut self, tex: u32) -> Result<Target> {
        let t = self.target(self.size.0, self.size.1, if self.form.deep { Format::Rgba16f } else { Format::Rgba8 }, false)?;
        let p = self.programs.get(&self.cx, COPY, None)?;
        // SAFETY: a texture of this context; both filters exist for every colour texture.
        unsafe {
            (self.cx.gl.ActiveTexture)(TEXTURE0);
            (self.cx.gl.BindTexture)(TEXTURE_2D, tex);
            (self.cx.gl.TexParameteri)(TEXTURE_2D, 0x2801, LINEAR);
            (self.cx.gl.TexParameteri)(TEXTURE_2D, 0x2800, LINEAR);
        }
        self.quick(p, &t, tex, |_| Ok(()))?;
        Ok(t)
    }

    fn source(&mut self, job: &Job, i: usize) -> Result<(u32, Option<Target>)> {
        let (u, p) = (&job.frame.sources[i], &job.pictures[i]);
        if let Picture::Video(f) = p {
            let t = self.videos.iter().find(|v| v.source == u.source && Arc::ptr_eq(&v.frame, f)).ok_or_else(|| Error::new("E_INTERNAL", "a video picture is gone"))?.target;
            return Ok((t.tex, Some(t)));
        }
        if matches!(p, Picture::Absent) {
            return Ok((self.dummy[0], None));
        }
        self.fixed(u.source, u.index, p)
    }

    /// The same picture with a mipmap chain, made once.
    fn with_mips(&mut self, job: &Job, r: Ref, done: &mut [Option<Target>], t: Target) -> Result<Target> {
        let mut m = t;
        if !t.mipmaps {
            m = self.target(t.width, t.height, t.format, true)?;
            self.blit(&t, &m);
        }
        let gl = &self.cx.gl;
        // SAFETY: a texture of this context with its whole chain allocated.
        unsafe {
            (gl.ActiveTexture)(TEXTURE0);
            (gl.BindTexture)(TEXTURE_2D, m.tex);
            (gl.GenerateMipmap)(TEXTURE_2D);
        }
        m.fresh_mips = true;
        // It takes the place of the plain one.
        match r {
            Ref::Pass(p) => done[p] = Some(m),
            Ref::Source(s) => {
                let source = job.frame.sources[s];
                if let Some(v) = self.videos.iter_mut().find(|v| v.target.tex == t.tex) {
                    v.target = m;
                } else if let Some(x) = self.statics.get_mut(&(source.source, source.index)) {
                    self.static_bytes += m.bytes() - x.bytes;
                    (x.tex, x.target, x.bytes) = (m.tex, Some(m), m.bytes());
                }
            }
            Ref::Empty => {}
        }
        if m.tex != t.tex {
            self.targets.give(t);
        }
        Ok(m)
    }

    fn blit(&self, from: &Target, to: &Target) {
        let gl = &self.cx.gl;
        let (w, h) = (from.width as i32, from.height as i32);
        // SAFETY: framebuffers of this context with the same size and format.
        unsafe {
            (gl.Disable)(SCISSOR_TEST);
            (gl.BindFramebuffer)(FRAMEBUFFER, to.fbo);
            (gl.BindFramebuffer)(READ_FRAMEBUFFER, from.fbo);
            (gl.BlitFramebuffer)(0, 0, w, h, 0, 0, w, h, COLOR_BUFFER_BIT, NEAREST as u32);
        }
    }

    /// The layers of an array sampler, copied into one array texture.
    fn array(&mut self, job: &Job, s: BoundSampler, inputs: &[Ref], done: &[Option<Target>]) -> Result<u32> {
        let mut layers = Vec::with_capacity(s.count);
        for r in &inputs[s.first..s.first + s.count] {
            layers.push(self.picture(job, *r, done)?.1);
        }
        let Some(size) = layers.iter().flatten().map(|t| (t.width, t.height)).next() else { return Ok(self.dummy[1]) };
        let fmt = layers.iter().flatten().map(|t| t.format).next().unwrap_or_default();
        if layers.iter().flatten().any(|t| (t.width, t.height) != size || t.format != fmt) || !matches!(fmt, Format::Rgba8 | Format::Rgba16f) {
            return Err(Error::new("E_JOB_INVALID", "the layers of an array sampler have different sizes or formats"));
        }
        let gl = &self.cx.gl;
        let (w, h, n) = (size.0 as i32, size.1 as i32, layers.len() as u32);
        let tex = *self.arrays.entry((size.0, size.1, n, s.mips, fmt)).or_insert_with(|| {
            let mut t = 0;
            let levels = if s.mips { 32 - size.0.max(size.1).leading_zeros() } else { 1 };
            // SAFETY: a name written to a local; at most 8 layers of a size that exists as a texture already.
            unsafe {
                (gl.GenTextures)(1, &mut t);
                (gl.ActiveTexture)(TEXTURE0);
                (gl.BindTexture)(TEXTURE_2D_ARRAY, t);
                (gl.TexStorage3D)(TEXTURE_2D_ARRAY, levels as i32, fmt.internal(), w, h, n as i32);
            }
            t
        });
        // SAFETY: names of this context; layer indices below the count of the texture.
        unsafe {
            (gl.Disable)(SCISSOR_TEST);
            (gl.BindFramebuffer)(FRAMEBUFFER, self.layer_fbo);
            for (i, t) in layers.iter().enumerate() {
                (gl.FramebufferTextureLayer)(FRAMEBUFFER, COLOR_ATTACHMENT0, tex, 0, i as i32);
                match t {
                    Some(t) => {
                        (gl.BindFramebuffer)(READ_FRAMEBUFFER, t.fbo);
                        (gl.BlitFramebuffer)(0, 0, w, h, 0, 0, w, h, COLOR_BUFFER_BIT, NEAREST as u32);
                        (gl.BindFramebuffer)(FRAMEBUFFER, self.layer_fbo);
                    }
                    None => (gl.Clear)(COLOR_BUFFER_BIT),
                }
            }
            if s.mips {
                (gl.ActiveTexture)(TEXTURE0);
                (gl.BindTexture)(TEXTURE_2D_ARRAY, tex);
                (gl.GenerateMipmap)(TEXTURE_2D_ARRAY);
            }
        }
        self.cx.check("array layers")?;
        Ok(tex)
    }

    fn picture(&mut self, job: &Job, r: Ref, done: &[Option<Target>]) -> Result<(u32, Option<Target>)> {
        match r {
            Ref::Empty => Ok((self.dummy[0], None)),
            Ref::Pass(p) => done[p].map(|t| (t.tex, Some(t))).ok_or_else(|| Error::new("E_INTERNAL", "a pass result is gone")),
            Ref::Source(s) => self.source(job, s),
        }
    }

    /// The input of a pass that only copies it, when it is a video picture nobody else needs.
    fn take_over(&mut self, job: &Job, i: usize) -> Option<Target> {
        let p = &job.frame.passes[i];
        let input = *p.inputs.first()?;
        let (Ref::Source(s), Ref::Empty) = (input, p.base) else { return None };
        let Picture::Video(f) = &job.pictures[s] else { return None };
        let source = job.frame.sources[s].source;
        let k = self.videos.iter().position(|v| v.source == source && Arc::ptr_eq(&v.frame, f))?;
        let v = &self.videos[k];
        let fits = (v.target.width, v.target.height, v.target.format) == (p.width, p.height, format(self.tables.shapes[p.shape].format));
        // Another use of the frame may name the same picture.
        let same = |r: Ref| matches!(r, Ref::Source(o) if job.frame.sources[o].source == source && matches!(&job.pictures[o], Picture::Video(g) if Arc::ptr_eq(f, g)));
        let read = |n: usize| job.plan.acts[n] == Act::Draw && job.frame.passes[n].inputs.iter().any(|r| same(*r));
        if !fits || v.last > self.job || same(job.frame.output) || (i + 1..job.frame.passes.len()).any(read) {
            return None;
        }
        let v = self.videos.swap_remove(k);
        self.taken.push(v.frame);
        Some(Target { fresh_mips: false, ..v.target })
    }

    /// The textures a pass or a draw reads, in the order of its bound samplers. Making mipmaps or arrays binds other
    /// framebuffers.
    fn textures(&mut self, job: &Job, shape: usize, inputs: &[Ref], done: &mut [Option<Target>]) -> Result<Vec<u32>> {
        let samplers = self.bound[shape].as_ref().map(|b| b.samplers.clone()).unwrap_or_default();
        // A picture that gets mipmaps takes another texture: before anybody asks for its name.
        for s in samplers.iter().filter(|s| s.mips && s.dim == Dim::D2) {
            if let (_, Some(t)) = self.picture(job, inputs[s.first], done)? {
                if !t.fresh_mips {
                    self.with_mips(job, inputs[s.first], done, t)?;
                }
            }
        }
        samplers
            .iter()
            .map(|s| match s.dim {
                Dim::Array => self.array(job, *s, inputs, done),
                Dim::D3 if inputs[s.first] == Ref::Empty => Ok(self.dummy[2]),
                _ => Ok(self.picture(job, inputs[s.first], done)?.0),
            })
            .collect()
    }

    /// Makes the program of a shape active with these uniforms and textures.
    fn ready(&mut self, shape: usize, values: &[u32], textures: &[u32]) -> Result<()> {
        let Some(bound) = &self.bound[shape] else { return Err(Error::new("E_INTERNAL", "an unbound shape")) };
        let gl = &self.cx.gl;
        self.programs.at(bound.program).activate(gl);
        if self.last_shape[bound.program] != shape {
            // What another shape left behind must not reach this one.
            for u in &bound.zero {
                u.set(gl, &vec![0; u.words()]);
            }
            self.last_shape[bound.program] = shape;
        }
        for (u, at, words) in &bound.uniforms {
            u.set(gl, &values[*at..at + words]);
        }
        // SAFETY: names of this context.
        unsafe {
            for (s, tex) in bound.samplers.iter().zip(textures) {
                (gl.ActiveTexture)(TEXTURE0 + s.unit);
                (gl.BindTexture)(match s.dim { Dim::D2 => TEXTURE_2D, Dim::D3 => TEXTURE_3D, Dim::Array => TEXTURE_2D_ARRAY }, *tex);
                (gl.BindSampler)(s.unit, self.samplers[s.wrap as usize][usize::from(s.filter == Filter::Nearest)][usize::from(s.mips)]);
            }
        }
        Ok(())
    }

    fn blending(&self, blend: Blend) {
        let gl = &self.cx.gl;
        // SAFETY: no pointers.
        unsafe {
            if blend == Blend::Replace {
                (gl.Disable)(BLEND);
            } else {
                (gl.Enable)(BLEND);
                (gl.BlendEquation)(match blend { Blend::Max => 0x8008, Blend::Min => 0x8007, _ => 0x8006 });
                (gl.BlendFunc)(1, if blend == Blend::Over { 0x0303 } else { 1 });
            }
        }
    }

    /// The vertices of a mesh and how many indices it has, uploaded on first use.
    fn solid(&mut self, mesh: usize) -> Result<(u32, i32)> {
        let m = &self.tables.meshes[mesh];
        let count = m.count as i32;
        if let Some(s) = self.solids.get_mut(&mesh) {
            s.used = self.clock;
            return Ok((s.vao, count));
        }
        let block = |d: usize| self.tables.data.get(d).cloned().flatten().ok_or_else(|| Error::new("E_INTERNAL", "a mesh is gone"));
        let (vertices, indices) = (block(m.vertices)?, block(m.indices)?);
        let (gl, mut vao, mut buffers) = (&self.cx.gl, 0, [0u32; 2]);
        // SAFETY: names written to locals; both blocks are passed with their length, and the reader checked that every
        // attribute lies inside a vertex and every index names one.
        unsafe {
            (gl.GenVertexArrays)(1, &mut vao);
            (gl.BindVertexArray)(vao);
            (gl.GenBuffers)(2, buffers.as_mut_ptr());
            for (target, name, b) in [(ARRAY_BUFFER, buffers[0], &vertices.bytes), (ELEMENT_ARRAY_BUFFER, buffers[1], &indices.bytes)] {
                (gl.BindBuffer)(target, name);
                (gl.BufferData)(target, b.len() as isize, b.as_ptr().cast(), 0x88E4);
            }
            for a in &m.attributes {
                (gl.EnableVertexAttribArray)(a.location);
                (gl.VertexAttribPointer)(a.location, a.size as i32, FLOAT, 0, m.stride as i32 * 4, (a.offset as usize * 4) as *const _);
            }
            (gl.BindVertexArray)(self.vao);
            (gl.BindBuffer)(ARRAY_BUFFER, 0);
        }
        let bytes = (vertices.bytes.len() + indices.bytes.len()) as u64;
        self.static_bytes += bytes;
        self.solids.insert(mesh, Solid { vao, buffers, bytes, used: self.clock });
        self.cx.check("mesh")?;
        Ok((vao, count))
    }

    fn drop_solid(&mut self, mesh: usize) {
        let Some(s) = self.solids.remove(&mesh) else { return };
        self.static_bytes -= s.bytes;
        // SAFETY: own names, deleted once.
        unsafe {
            (self.cx.gl.DeleteVertexArrays)(1, &s.vao);
            (self.cx.gl.DeleteBuffers)(2, s.buffers.as_ptr());
        }
    }

    /// Meshes only this frame draws, drawn or not (its result may have been kept), and those not drawn for long.
    fn drop_solids(&mut self, frame: &transport::Frame) {
        for mesh in frame.passes.iter().flat_map(|p| &p.draws).filter_map(|d| d.mesh) {
            let m = &self.tables.meshes[mesh];
            let (blocks, mut once) = ([m.vertices, m.indices], false);
            for d in blocks {
                let data = &mut self.tables.data[d];
                once |= data.as_ref().is_none_or(|d| d.transient);
                if data.as_ref().is_some_and(|d| d.transient) {
                    *data = None;
                }
            }
            if once {
                self.drop_solid(mesh);
            }
        }
        for k in self.solids.iter().filter(|(_, s)| s.used + UNUSED < self.clock).map(|(k, _)| *k).collect::<Vec<_>>() {
            self.drop_solid(k);
        }
    }

    /// Samples a buffer of this format can have, up to `want`.
    fn samples_of(&self, format: Format, want: u32) -> u32 {
        if want < 2 {
            return 1;
        }
        let (mut most, mut own) = (0, 0);
        // SAFETY: one integer each.
        unsafe {
            (self.cx.gl.GetIntegerv)(0x8D57, &mut most);
            (self.cx.gl.GetInternalformativ)(RENDERBUFFER, format.internal(), 0x80A9, 1, &mut own);
        }
        want.min(most.min(own).max(1) as u32)
    }

    /// Draws a list into a new target.
    fn list(&mut self, job: &Job, p: &Pass, list: List, inputs: &[Ref], done: &mut [Option<Target>]) -> Result<Target> {
        let fmt = format(self.tables.shapes[p.shape].format);
        for d in &p.draws {
            self.bind(d.shape)?;
        }
        let own = |s: &Self, d: &transport::Draw| d.first..d.first + s.tables.shapes[d.shape].inputs;
        // Twice: a picture that gets mipmaps for one draw has another name for the draws before it.
        for d in &p.draws {
            self.textures(job, d.shape, &inputs[own(self, d)], done)?;
        }
        let mut textures = Vec::with_capacity(p.draws.len());
        for d in &p.draws {
            textures.push(self.textures(job, d.shape, &inputs[own(self, d)], done)?);
        }
        let out = Target { fresh_mips: false, ..self.target(p.width, p.height, fmt, false)? };
        let depth_only = fmt == Format::Depth24;
        let samples = if depth_only { 1 } else { self.samples_of(fmt, list.samples).min(self.samples_of(Format::Depth24, list.samples)) };
        let color = if samples > 1 { Some(self.with_room(|r| r.targets.take_buffer(&r.cx, p.width, p.height, fmt, samples))?) } else { None };
        let depth = if list.depth && !depth_only { Some(self.with_room(|r| r.targets.take_buffer(&r.cx, p.width, p.height, Format::Depth24, samples))?) } else { None };
        let gl = &self.cx.gl;
        // SAFETY: names of this context.
        unsafe {
            if depth_only {
                (gl.BindFramebuffer)(FRAMEBUFFER, out.fbo);
            } else {
                (gl.BindFramebuffer)(FRAMEBUFFER, self.list_fbo);
                match color {
                    Some(c) => (gl.FramebufferRenderbuffer)(FRAMEBUFFER, COLOR_ATTACHMENT0, RENDERBUFFER, c.tex),
                    None => (gl.FramebufferTexture2D)(FRAMEBUFFER, COLOR_ATTACHMENT0, TEXTURE_2D, out.tex, 0),
                }
                (gl.FramebufferRenderbuffer)(FRAMEBUFFER, DEPTH_ATTACHMENT, RENDERBUFFER, depth.map_or(0, |d| d.tex));
            }
            if (gl.CheckFramebufferStatus)(FRAMEBUFFER) != 0x8CD5 {
                return Err(Error::new("E_NO_GPU", format!("this GPU cannot draw into {fmt:?} with {samples} samples and depth")));
            }
            (gl.Disable)(SCISSOR_TEST);
            (gl.DepthMask)(1);
            (gl.Clear)(DEPTH_BUFFER_BIT | if depth_only { 0 } else { COLOR_BUFFER_BIT });
        }
        for (d, tex) in p.draws.iter().zip(&textures) {
            let (vao, count) = match d.mesh {
                Some(m) => self.solid(m)?,
                None => (self.vao, 3),
            };
            self.ready(d.shape, &d.values, tex)?;
            let s = &self.tables.shapes[d.shape];
            self.blending(s.blend);
            let Some(how) = s.draw else { return Err(Error::new("E_INTERNAL", "a draw without its state")) };
            let gl = &self.cx.gl;
            // SAFETY: a mesh whose indices were checked; the rest are numbers.
            unsafe {
                (gl.Viewport)(d.viewport[0], d.viewport[1], d.viewport[2], d.viewport[3]);
                (if how.depth == DepthUse::None { gl.Disable } else { gl.Enable })(DEPTH_TEST);
                (gl.DepthMask)(u8::from(how.depth == DepthUse::Write));
                match how.offset {
                    Some([factor, units]) => {
                        (gl.Enable)(POLYGON_OFFSET_FILL);
                        (gl.PolygonOffset)(factor, units);
                    }
                    None => (gl.Disable)(POLYGON_OFFSET_FILL),
                }
                (gl.BindVertexArray)(vao);
                if d.mesh.is_some() {
                    (gl.DrawElements)(TRIANGLES, count, UNSIGNED_INT, std::ptr::null());
                } else {
                    (gl.DrawArrays)(TRIANGLES, 0, count);
                }
            }
        }
        // SAFETY: names of this context; the copy has the same size and format.
        unsafe {
            let (gl, w, h) = (&self.cx.gl, p.width as i32, p.height as i32);
            (gl.BindVertexArray)(self.vao);
            (gl.Disable)(POLYGON_OFFSET_FILL);
            (gl.Disable)(DEPTH_TEST);
            (gl.Disable)(BLEND);
            (gl.DepthMask)(1);
            if color.is_some() {
                (gl.BindFramebuffer)(FRAMEBUFFER, out.fbo);
                (gl.BindFramebuffer)(READ_FRAMEBUFFER, self.list_fbo);
                (gl.BlitFramebuffer)(0, 0, w, h, 0, 0, w, h, COLOR_BUFFER_BIT, NEAREST as u32);
            }
        }
        for b in [color, depth].into_iter().flatten() {
            self.targets.give(b);
        }
        self.cx.check("a draw list")?;
        Ok(out)
    }

    fn pass(&mut self, job: &Job, i: usize, done: &mut [Option<Target>]) -> Result<Target> {
        let p: &Pass = &job.frame.passes[i];
        let plan = &job.plan;
        if self.tables.shapes[p.shape].copy {
            if let Some(t) = self.take_over(job, i) {
                return Ok(t);
            }
        }
        let real = |r: Ref| match r {
            Ref::Pass(j) => Ref::Pass(if let Act::Same(k) = plan.acts[j] { k } else { j }),
            r => r,
        };
        let inputs: Vec<Ref> = p.inputs.iter().map(|r| real(*r)).collect();
        if let Some(l) = self.tables.shapes[p.shape].list {
            return self.list(job, p, l, &inputs, done);
        }
        self.bind(p.shape)?;
        // Everything it reads, before the target is chosen.
        let textures = self.textures(job, p.shape, &inputs, done)?;
        let shape = &self.tables.shapes[p.shape];
        let (fmt, blend, own_vertex) = (format(shape.format), shape.blend, self.tables.programs[shape.program as usize].vertex.is_some());
        let whole = p.region == [0, 0, p.width, p.height];
        let base = real(p.base);
        let t = match base {
            Ref::Pass(b) => {
                let old = done[b].ok_or_else(|| Error::new("E_INTERNAL", "a base is gone"))?;
                if plan.last[b] == i && !plan.keep[b] && !inputs.contains(&base) {
                    done[b] = None;
                    old
                } else {
                    let t = self.target(p.width, p.height, fmt, false)?;
                    self.blit(&old, &t);
                    t
                }
            }
            _ => {
                let t = self.target(p.width, p.height, fmt, false)?;
                if !(whole && blend == Blend::Replace && !own_vertex) {
                    // SAFETY: a framebuffer of this context.
                    unsafe {
                        (self.cx.gl.Disable)(SCISSOR_TEST);
                        (self.cx.gl.BindFramebuffer)(FRAMEBUFFER, t.fbo);
                        (self.cx.gl.Clear)(COLOR_BUFFER_BIT);
                    }
                }
                t
            }
        };
        let t = Target { fresh_mips: false, ..t };
        self.ready(p.shape, &p.values, &textures)?;
        self.blending(blend);
        let gl = &self.cx.gl;
        // SAFETY: names of this context; counts and regions were checked by the reader.
        unsafe {
            (gl.BindFramebuffer)(FRAMEBUFFER, t.fbo);
            (gl.Viewport)(0, 0, p.width as i32, p.height as i32);
            if whole {
                (gl.Disable)(SCISSOR_TEST);
            } else {
                (gl.Enable)(SCISSOR_TEST);
                (gl.Scissor)(p.region[0] as i32, p.region[1] as i32, p.region[2] as i32, p.region[3] as i32);
            }
            (gl.DrawArraysInstanced)(TRIANGLES, 0, if own_vertex { p.draw.0 as i32 } else { 3 }, if own_vertex { p.draw.1 as i32 } else { 1 });
        }
        Ok(t)
    }

    /// Draws a batch: `None` repeats the frame before it.
    pub fn batch(&mut self, jobs: &mut [Option<Job>], time: &mut Timing) -> Result<()> {
        self.cx.alive()?;
        let t0 = Instant::now();
        for j in jobs.iter_mut().flatten() {
            let g = std::mem::take(&mut j.grown);
            self.tables.programs.extend(g.programs);
            self.tables.shapes.extend(g.shapes);
            self.tables.sources.extend(g.sources);
            self.tables.data.extend(g.data);
            self.tables.meshes.extend(g.meshes);
        }
        let list: Vec<&Job> = jobs.iter().flatten().collect();
        self.bring_in(&list)?;
        let t1 = Instant::now();
        let finish = self.programs.get(&self.cx, &yuv::finish(self.form), None)?;
        let store = match (self.form.rgba, self.deep()) {
            (true, deep) => if deep { Format::Rgba16ui } else { Format::Rgba8 },
            (false, deep) => if deep { Format::R16ui } else { Format::R8 },
        };
        let rows = self.rows();
        // The picture before this batch, in case it begins with a repetition.
        if let Some(&last) = self.shown.last() {
            self.outputs.swap(0, last);
        }
        let (mut at, mut drawn) = (0, 0);
        self.shown.clear();
        for (i, job) in jobs.iter().enumerate() {
            let Some(job) = job else {
                self.shown.push(at);
                continue;
            };
            self.clock += 1;
            self.job = drawn;
            drawn += 1;
            at = if i == 0 { 0 } else { at + 1 };
            // Before the drawing: its result is already back in the pool, which making room would empty.
            if self.outputs.len() <= at {
                let o = self.with_room(|r| Self::shared(&r.cx, r.interop.as_ref().filter(|_| !r.form.rgba && r.form.planes.is_none()), r.size.0, rows, store, true))?;
                self.outputs.push(o);
            }
            let (rgb, owned) = self.draw(job).map_err(|mut e| {
                e.message = format!("frame {}: {}", job.frame.frame, e.message);
                e
            })?;
            self.quick(finish, &self.outputs[at].tex, rgb.tex, |p| {
                // SAFETY: names of this context.
                unsafe {
                    for (unit, s) in p.samplers.iter().enumerate() {
                        (self.cx.gl.ActiveTexture)(TEXTURE0 + unit as u32);
                        match &self.table {
                            Some(t) if s.target == TEXTURE_3D => (self.cx.gl.BindTexture)(TEXTURE_3D, t.1),
                            _ => (self.cx.gl.BindTexture)(TEXTURE_2D, rgb.tex),
                        }
                        (self.cx.gl.BindSampler)(unit as u32, 0);
                    }
                }
                p.set(&self.cx.gl, "u_size", &[self.size.0 as f32, self.size.1 as f32])
            })?;
            self.shown.push(at);
            if owned {
                self.targets.give(rgb);
            }
            for u in &job.frame.sources {
                // Numbers that only this frame reads.
                if let SourceKind::Texels { data, .. } | SourceKind::Lut3d { data, .. } = self.tables.sources[u.source].kind {
                    if self.tables.data[data].as_ref().is_some_and(|d| d.transient) {
                        self.tables.data[data] = None;
                        self.forget((u.source, u.index));
                    }
                }
            }
            self.drop_solids(&job.frame);
            self.cx.check("passes")?;
        }
        // SAFETY: no arguments.
        unsafe { (self.cx.gl.Flush)() };
        time.upload += (t1 - t0).as_secs_f64();
        time.draw += t1.elapsed().as_secs_f64();
        Ok(())
    }

    /// Copies the pictures of the last batch into device buffers (address, pitch), queued on `stream`.
    pub fn copy_out(&self, to: &[(u64, usize)], stream: &Stream) -> Result<()> {
        let Some(io) = &self.interop else { return Err(Error::new("E_INTERNAL", "no CUDA")) };
        let used = self.shown.last().map_or(0, |l| l + 1);
        let list: Vec<_> = self.outputs[..used].iter().filter_map(|o| o.res.as_ref()).collect();
        io.cuda.with_mapped(&list, stream, |arrays| {
            for (o, &(ptr, pitch)) in self.shown.iter().zip(to) {
                io.cuda.copy(&array_to_dev(arrays[*o], ptr, pitch, self.size.0 as usize * if self.form.deep { 2 } else { 1 }, self.size.1 as usize * 3 / 2), Some(stream))?;
            }
            Ok(())
        })
    }

    pub fn size(&self) -> (u32, u32) {
        self.size
    }

    /// Waits until everything drawn so far is done.
    pub fn wait_idle(&self) {
        // SAFETY: no arguments.
        unsafe { (self.cx.gl.Finish)() };
    }

    /// Starts copying picture `i` of the last batch to main memory. `read_back` takes it; one more may be under way.
    pub fn start_read(&mut self, i: usize) -> Result<()> {
        let (rgba, deep) = (self.form.rgba, self.deep());
        let (w, h) = (self.size.0 as usize, self.rows() as usize);
        let gl = &self.cx.gl;
        // SAFETY: the pixel buffers hold w*h pixels of the layout asked for.
        unsafe {
            (gl.BindFramebuffer)(FRAMEBUFFER, self.outputs[self.shown[i]].tex.fbo);
            let p = match &self.pack {
                Some(p) => p,
                None => {
                    let (mut layout, mut kind) = (0, 0);
                    (gl.GetIntegerv)(0x8B9B, &mut layout);
                    (gl.GetIntegerv)(0x8B9A, &mut kind);
                    // The stored layout when the driver offers it, else the one that every driver has.
                    let stored = match (rgba, deep) {
                        (true, false) => (RGBA, UNSIGNED_BYTE),
                        (true, true) => (RGBA_INTEGER, UNSIGNED_SHORT),
                        (false, false) => (RED, UNSIGNED_BYTE),
                        (false, true) => (RED_INTEGER, UNSIGNED_SHORT),
                    };
                    let direct = (layout as u32, kind as u32) == stored;
                    let (read, bytes) = if direct { (stored, self.stored_bytes()) } else if deep { ((RGBA_INTEGER, UNSIGNED_INT), 16) } else { ((RGBA, UNSIGNED_BYTE), 4) };
                    let mut buffers = [0; 2];
                    (gl.GenBuffers)(2, buffers.as_mut_ptr());
                    for b in buffers {
                        (gl.BindBuffer)(PIXEL_PACK_BUFFER, b);
                        (gl.BufferData)(PIXEL_PACK_BUFFER, (w * h * bytes) as isize, std::ptr::null(), 0x88E9);
                    }
                    self.pack.insert(Pack { buffers, read, bytes, direct })
                }
            };
            (gl.BindBuffer)(PIXEL_PACK_BUFFER, p.buffers[i % 2]);
            (gl.ReadPixels)(0, 0, w as i32, h as i32, p.read.0, p.read.1, std::ptr::null_mut());
            (gl.BindBuffer)(PIXEL_PACK_BUFFER, 0);
        }
        self.cx.check("read back")
    }

    /// Rows of an output texture.
    fn rows(&self) -> u32 {
        self.form.planes.map_or(self.size.1 * if self.form.rgba { 2 } else { 3 } / 2, |p| p.rows(self.size.1))
    }

    /// Outputs are 16-bit integers.
    fn deep(&self) -> bool {
        self.form.planes.map_or(self.form.deep, |p| p.bits > 8)
    }

    /// Bytes of a stored pixel: 8 or 16 bits, one channel or four.
    fn stored_bytes(&self) -> usize {
        (if self.form.rgba { 4 } else { 1 }) * if self.deep() { 2 } else { 1 }
    }

    /// Gives the picture `start_read` was called for, as it is stored.
    pub fn read_back(&mut self, i: usize, out: &mut Vec<u8>) -> Result<()> {
        let Some(p) = &self.pack else { return Err(Error::new("E_INTERNAL", "a picture nobody asked for")) };
        let len = self.size.0 as usize * self.rows() as usize * p.bytes;
        let gl = &self.cx.gl;
        // SAFETY: the buffer has this length; the mapping is copied before unmapping.
        unsafe {
            (gl.BindBuffer)(PIXEL_PACK_BUFFER, p.buffers[i % 2]);
            let from = (gl.MapBufferRange)(PIXEL_PACK_BUFFER, 0, len as isize, 1).cast::<u8>();
            if from.is_null() {
                (gl.BindBuffer)(PIXEL_PACK_BUFFER, 0);
                return Err(Error::new("E_GL", "cannot read a frame back"));
            }
            let src = std::slice::from_raw_parts(from, len);
            out.clear();
            if p.direct {
                out.extend_from_slice(src);
            } else {
                // The low bytes of the channels that are stored.
                let (step, size) = if self.deep() { (4, 2) } else { (1, 1) };
                src.chunks_exact(p.bytes).for_each(|c| c.chunks_exact(step).take(self.stored_bytes() / size).for_each(|c| out.extend_from_slice(&c[..size])));
            }
            (gl.UnmapBuffer)(PIXEL_PACK_BUFFER);
            (gl.BindBuffer)(PIXEL_PACK_BUFFER, 0);
        }
        self.cx.check("read back")
    }
}
