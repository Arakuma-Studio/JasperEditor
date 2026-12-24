//! Draws frames: brings decoded pictures into textures, runs the passes of each frame and leaves NV12 pictures for the
//! encoder. Everything here runs on the one thread that owns the OpenGL context.
use crate::cuda::{Cuda, GlResource, Stream, array_to_dev, dev_to_array};
use crate::error::{Error, Result};
use crate::gl::api::*;
use crate::gl::program::Geometry;
use crate::gl::{Context, Format, Programs, Target, Targets, yuv};
use crate::job::{Blend, Frames, Header, Pass};
use crate::pool::{Frame, Layout, Pixels};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

/// Copies a unit square through `u_matrix` (to target pixels, top left origin): a layer with an affine transform.
const LAYER_VERTEX: &str = "#version 300 es
uniform mat3 u_matrix;
uniform vec2 u_resolution;
out vec2 v_uv;
void main() {
  vec2 q = vec2((gl_VertexID & 1) != 0 ? 1.0 : 0.0, (gl_VertexID >= 2 && gl_VertexID <= 4) ? 1.0 : 0.0);
  v_uv = q;
  vec2 p = (u_matrix * vec3(q, 1.0)).xy;
  gl_Position = vec4(p / u_resolution * 2.0 - 1.0, 0.0, 1.0);
}
";
const LAYER: &str = "#version 300 es
precision highp float;
uniform sampler2D u_source;
uniform float u_opacity;
in vec2 v_uv;
out vec4 o;
void main() { o = texture(u_source, v_uv) * u_opacity; }
";
const PREMULTIPLY: &str = "#version 300 es
precision highp float;
uniform sampler2D u_source;
out vec4 o;
void main() { vec4 c = texelFetch(u_source, ivec2(gl_FragCoord.xy), 0); o = vec4(c.rgb * c.a, c.a); }
";

/// Texture memory the renderer may use.
const TEXTURE_LIMIT: u64 = 4 << 30;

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

pub struct Renderer {
    /// By use: free input pictures by size and layout, and the encoder pictures.
    inputs: Vec<Shared>,
    outputs: Vec<Shared>,
    interop: Option<Interop>,
    cache: Vec<(Arc<Frame>, Target)>,
    stills: HashMap<String, Target>,
    targets: Targets,
    programs: Programs,
    compiled: HashMap<String, usize>,
    geometry: Geometry,
    dummy: [u32; 3],
    pbo: Option<(u32, usize)>,
    pub cx: Context,
    size: (u32, u32),
    chroma: (yuv::Chroma, yuv::Chroma),
    drawn: usize,
}

/// One output frame ready to draw.
pub struct Job {
    pub inputs: Vec<(String, Arc<Frame>)>,
    pub frames: Arc<Frames>,
}

impl Renderer {
    pub fn new(cx: Context, cuda: Option<&Arc<Cuda>>, h: &Header) -> Result<Self> {
        let interop = match cuda {
            Some(c) => Some(Interop { cuda: c.clone(), stream: c.stream()? }),
            None => None,
        };
        let geometry = Geometry::new(&cx)?;
        let mut dummy = [0u32; 3];
        let zero = [0u8; 4];
        let gl = &cx.gl;
        // SAFETY: 1x1 textures from a 4-byte pixel.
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
            (gl.Disable)(0x0B71);
            (gl.Disable)(0x0BD0); // dithering
            (gl.PixelStorei)(0x0CF5, 1);
            (gl.PixelStorei)(0x0D05, 1);
        }
        cx.check("setup")?;
        Ok(Self { inputs: vec![], outputs: vec![], interop, cache: vec![], stills: HashMap::new(), targets: Targets::new(TEXTURE_LIMIT), programs: Programs::default(), compiled: HashMap::new(), geometry, dummy, pbo: None, cx, size: (h.width, h.height), chroma: (h.chroma_in, h.chroma_out), drawn: 0 })
    }

    /// Uploads a picture (straight RGBA) that stays for the whole job.
    pub fn add_still(&mut self, id: &str, width: u32, height: u32, rgba: &[u8]) -> Result<()> {
        let t = self.upload_rgba(width, height, rgba)?;
        self.stills.insert(id.to_string(), t);
        Ok(())
    }

    fn upload_rgba(&mut self, w: u32, h: u32, rgba: &[u8]) -> Result<Target> {
        if rgba.len() < w as usize * h as usize * 4 {
            return Err(Error::new("E_INTERNAL", "short picture"));
        }
        let raw = self.targets.take(&self.cx, w, h, Format::Rgba8, false)?;
        // SAFETY: the buffer holds w*h pixels (checked).
        unsafe {
            (self.cx.gl.ActiveTexture)(TEXTURE0);
            (self.cx.gl.BindTexture)(TEXTURE_2D, raw.tex);
            (self.cx.gl.TexSubImage2D)(TEXTURE_2D, 0, 0, 0, w as i32, h as i32, RGBA, UNSIGNED_BYTE, rgba.as_ptr().cast());
        }
        let out = self.targets.take(&self.cx, w, h, Format::Rgba8, false)?;
        let p = self.programs.get(&self.cx, PREMULTIPLY, None)?;
        self.quick(p, &out, raw.tex, |_| Ok(()))?;
        self.targets.give(raw);
        Ok(out)
    }

    /// One internal full-target draw from one texture.
    fn quick(&self, program: usize, out: &Target, tex: u32, set: impl FnOnce(&crate::gl::program::Program) -> Result<()>) -> Result<()> {
        let gl = &self.cx.gl;
        let p = self.programs.at(program);
        // SAFETY: names of this context.
        unsafe {
            (gl.BindFramebuffer)(FRAMEBUFFER, out.fbo);
            (gl.Viewport)(0, 0, out.width as i32, out.height as i32);
            (gl.Disable)(0x0BE2);
            (gl.ActiveTexture)(TEXTURE0);
            (gl.BindTexture)(TEXTURE_2D, tex);
        }
        p.activate(gl);
        set(p)?;
        self.geometry.draw(gl, None);
        Ok(())
    }

    fn shared(cx: &Context, interop: Option<&Interop>, w: u32, h: u32, format: Format, write: bool) -> Result<Shared> {
        let tex = Target::new(cx, w, h * 3 / 2, format, false)?;
        // 1 = read only, 2 = write discard (from CUDA's side).
        let res = interop.map(|i| i.cuda.register_texture(tex.tex, if write { 1 } else { 2 })).transpose()?;
        Ok(Shared { res, tex })
    }

    /// Makes every input of the batch available as an RGBA texture.
    fn bring_in(&mut self, jobs: &[Job]) -> Result<()> {
        // The copies of the last batch must have ended before its frame buffers go back to the decoders.
        if let Some(io) = &self.interop {
            io.stream.sync()?;
        }
        let used = |f: &Arc<Frame>| jobs.iter().any(|j| j.inputs.iter().any(|i| Arc::ptr_eq(&i.1, f)));
        let mut k = 0;
        while k < self.cache.len() {
            if used(&self.cache[k].0) {
                k += 1;
            } else {
                let (_, t) = self.cache.swap_remove(k);
                self.targets.give(t);
            }
        }
        let mut fresh: Vec<Arc<Frame>> = Vec::new();
        for (_, f) in jobs.iter().flat_map(|j| &j.inputs) {
            if !fresh.iter().chain(self.cache.iter().map(|c| &c.0)).any(|x| Arc::ptr_eq(x, f)) {
                fresh.push(f.clone());
            }
        }
        // Planar pictures go through one shared texture each; RGBA ones are uploaded directly.
        let mut planar: Vec<(Arc<Frame>, Shared)> = Vec::new();
        for f in fresh {
            if f.layout == Layout::Rgba {
                if let Pixels::Host(v) = f.pixels() {
                    let t = self.upload_rgba(f.width, f.height, v)?;
                    self.cache.push((f, t));
                }
                continue;
            }
            let format = if f.layout == Layout::P016 { Format::R16ui } else { Format::R8 };
            let (w, h) = (f.width, f.height * 3 / 2);
            let s = match self.inputs.iter().position(|s| (s.tex.width, s.tex.height, s.tex.format) == (w, h, format)) {
                Some(i) => self.inputs.swap_remove(i),
                None => Self::shared(&self.cx, self.interop.as_ref(), w, f.height, format, false)?,
            };
            if let Pixels::Host(v) = f.pixels() {
                if v.len() < w as usize * h as usize {
                    return Err(Error::new("E_INTERNAL", "short picture"));
                }
                // SAFETY: the buffer holds the whole 8-bit picture (checked; software decoding gives NV12 only).
                unsafe {
                    (self.cx.gl.ActiveTexture)(TEXTURE0);
                    (self.cx.gl.BindTexture)(TEXTURE_2D, s.tex.tex);
                    (self.cx.gl.TexSubImage2D)(TEXTURE_2D, 0, 0, 0, w as i32, h as i32, RED, UNSIGNED_BYTE, v.as_ptr().cast());
                }
            }
            planar.push((f, s));
        }
        let mapped: Vec<_> = planar.iter().filter_map(|(f, s)| match f.pixels() { Pixels::Device(b) => s.res.as_ref().map(|r| (f, b, r)), Pixels::Host(_) => None }).collect();
        if let (Some(io), false) = (&self.interop, mapped.is_empty()) {
            let list: Vec<_> = mapped.iter().map(|m| m.2).collect();
            io.cuda.with_mapped(&list, &io.stream, |arrays| {
                for ((f, b, _), a) in mapped.iter().zip(arrays) {
                    let width = f.width as usize * if f.layout == Layout::P016 { 2 } else { 1 };
                    io.cuda.copy(&dev_to_array(b.ptr, b.pitch, *a, width, f.height as usize * 3 / 2), Some(&io.stream))?;
                }
                Ok(())
            })?;
        }
        for (f, s) in planar {
            let p = self.programs.get(&self.cx, &yuv::to_rgb(f.layout == Layout::P016, self.chroma.0), None)?;
            let out = self.targets.take(&self.cx, f.width, f.height, Format::Rgba8, false)?;
            let gl = &self.cx.gl;
            self.quick(p, &out, s.tex.tex, |p| {
                p.set(gl, "u_size", &[f.width as f32, f.height as f32])?;
                p.set(gl, "u_range", &yuv::range(f.color.is_some_and(|c| c.full_range)))?;
                p.set(gl, "u_k", &yuv::matrix(f.color.map(|c| c.matrix), f.height))
            })?;
            self.inputs.push(s);
            self.cache.push((f, out));
        }
        self.cx.check("input frames")
    }

    fn program(&mut self, h: &Header, name: &str) -> Result<usize> {
        if let Some(&i) = self.compiled.get(name) {
            return Ok(i);
        }
        let i = match name {
            "@layer" => self.programs.get(&self.cx, LAYER, Some(LAYER_VERTEX)),
            _ => {
                let s = h.programs.get(name).ok_or_else(|| Error::new("E_JOB_INVALID", format!("unknown program {name}")))?;
                self.programs.get(&self.cx, &s.fragment, s.vertex.as_deref())
            }
        }
        .map_err(|mut e| {
            e.message = format!("program {name}: {}", e.message);
            e
        })?;
        self.compiled.insert(name.to_string(), i);
        Ok(i)
    }

    /// Runs the passes of one frame and returns its picture.
    fn draw(&mut self, h: &Header, job: &Job) -> Result<Target> {
        let mut named: HashMap<&str, Target> = HashMap::new();
        let mut out: Option<Target> = None;
        for pass in &job.frames.passes {
            let pi = self.program(h, &pass.program)?;
            let (fresh, t) = match pass.target.as_deref() {
                Some(n) => match named.get(n) {
                    Some(t) => (false, *t),
                    None => {
                        let (w, hh) = (if pass.width == 0 { h.width } else { pass.width }, if pass.height == 0 { h.height } else { pass.height });
                        let t = self.targets.take(&self.cx, w, hh, pass.format, pass.mipmaps)?;
                        t.filter(&self.cx.gl, pass.nearest);
                        named.insert(n, t);
                        (true, t)
                    }
                },
                None => match out {
                    Some(t) => (false, t),
                    None => {
                        let t = self.targets.take(&self.cx, h.width, h.height, Format::Rgba8, false)?;
                        out = Some(t);
                        (true, t)
                    }
                },
            };
            self.pass(pass, pi, &t, fresh, |name| {
                named.get(name).or_else(|| self.stills.get(name)).copied().or_else(|| {
                    let f = &job.inputs.iter().find(|i| i.0 == name)?.1;
                    self.cache.iter().find(|c| Arc::ptr_eq(&c.0, f)).map(|c| c.1)
                })
            })?;
        }
        named.into_values().for_each(|t| self.targets.give(t));
        self.cx.check("passes")?;
        out.ok_or_else(|| Error::new("E_JOB_INVALID", "a frame without an output pass"))
    }

    fn pass(&self, pass: &Pass, program: usize, t: &Target, fresh: bool, find: impl Fn(&str) -> Option<Target>) -> Result<()> {
        let gl = &self.cx.gl;
        let p = self.programs.at(program);
        // SAFETY: names of this context; counts were limited when the job was read.
        unsafe {
            (gl.BindFramebuffer)(FRAMEBUFFER, t.fbo);
            (gl.Viewport)(0, 0, t.width as i32, t.height as i32);
            if pass.clear || (fresh && (pass.blend != Blend::Replace || p.own_vertex)) {
                (gl.ClearColor)(0.0, 0.0, 0.0, 0.0);
                (gl.Clear)(0x4000);
            }
            if pass.blend == Blend::Replace {
                (gl.Disable)(0x0BE2);
            } else {
                (gl.Enable)(0x0BE2);
                (gl.BlendEquation)(match pass.blend { Blend::Max => 0x8008, Blend::Min => 0x8007, _ => 0x8006 });
                (gl.BlendFunc)(1, if pass.blend == Blend::Over { 0x0303 } else { 1 });
            }
        }
        p.activate(gl);
        let (w, h) = (t.width as f32, t.height as f32);
        p.set(gl, "u_flipY", &[0.0])?;
        p.set(gl, "u_resolution", &[w, h])?;
        p.set(gl, "u_texel", &[1.0 / w, 1.0 / h])?;
        for (name, v) in &pass.uniforms {
            p.set_value(gl, name, v)?;
        }
        for (unit, s) in p.samplers.iter().enumerate() {
            let tex = match (s.target, pass.textures.get(&s.name)) {
                (TEXTURE_2D, Some(n)) => find(n).map(|t| t.tex).ok_or_else(|| Error::new("E_JOB_INVALID", format!("no texture {n}")))?,
                (TEXTURE_2D, None) => self.dummy[0],
                (TEXTURE_2D_ARRAY, _) => self.dummy[1],
                _ => self.dummy[2],
            };
            // SAFETY: as above.
            unsafe {
                (gl.ActiveTexture)(TEXTURE0 + unit as u32);
                (gl.BindTexture)(s.target, tex);
            }
        }
        self.geometry.draw(gl, p.own_vertex.then_some((if pass.vertices == 0 { 6 } else { pass.vertices as i32 }, pass.instances as i32)));
        if t.mipmaps {
            // SAFETY: as above.
            unsafe {
                (gl.ActiveTexture)(TEXTURE0);
                (gl.BindTexture)(TEXTURE_2D, t.tex);
                (gl.GenerateMipmap)(TEXTURE_2D);
            }
        }
        Ok(())
    }

    /// Pictures of the last batch.
    pub fn last_batch(&self) -> usize {
        self.drawn
    }

    /// Draws a batch: one NV12 picture per frame, for `copy_out` or `read_back`.
    pub fn batch(&mut self, h: &Header, jobs: &[Job], time: &mut Timing) -> Result<()> {
        let t0 = Instant::now();
        self.bring_in(jobs)?;
        let t1 = Instant::now();
        let to_nv12 = self.programs.get(&self.cx, &yuv::from_rgb(self.chroma.1), None)?;
        for (i, job) in jobs.iter().enumerate() {
            let rgb = self.draw(h, job)?;
            if self.outputs.len() <= i {
                self.outputs.push(Self::shared(&self.cx, self.interop.as_ref(), self.size.0, self.size.1, Format::R8, true)?);
            }
            let gl = &self.cx.gl;
            self.quick(to_nv12, &self.outputs[i].tex, rgb.tex, |p| {
                p.set(gl, "u_size", &[self.size.0 as f32, self.size.1 as f32])?;
                p.set(gl, "u_k", &yuv::matrix(Some(1), 1080))
            })?;
            self.targets.give(rgb);
        }
        // SAFETY: no arguments.
        unsafe { (self.cx.gl.Flush)() };
        self.cx.check("batch")?;
        self.drawn = jobs.len();
        time.upload += (t1 - t0).as_secs_f64();
        time.draw += t1.elapsed().as_secs_f64();
        Ok(())
    }

    /// Copies the pictures of the last batch into device buffers (address, pitch), queued on `stream`.
    pub fn copy_out(&self, to: &[(u64, usize)], stream: &Stream) -> Result<()> {
        let Some(io) = &self.interop else { return Err(Error::new("E_INTERNAL", "no CUDA")) };
        let list: Vec<_> = self.outputs.iter().take(to.len()).filter_map(|o| o.res.as_ref()).collect();
        io.cuda.with_mapped(&list, stream, |arrays| {
            for (a, &(ptr, pitch)) in arrays.iter().zip(to) {
                io.cuda.copy(&array_to_dev(*a, ptr, pitch, self.size.0 as usize, self.size.1 as usize * 3 / 2), Some(stream))?;
            }
            Ok(())
        })
    }

    /// Waits until everything drawn so far is done.
    pub fn wait_idle(&self) {
        // SAFETY: no arguments.
        unsafe { (self.cx.gl.Finish)() };
    }

    /// Reads picture `i` of the last batch into main memory (machines without NVENC).
    pub fn read_back(&mut self, i: usize, out: &mut Vec<u8>) -> Result<()> {
        let (w, h) = (self.size.0 as usize, self.size.1 as usize * 3 / 2);
        let gl = &self.cx.gl;
        // SAFETY: the pixel buffer holds w*h bytes (RED) or w*h*4 (RGBA); the mapping is copied before unmapping.
        unsafe {
            (gl.BindFramebuffer)(FRAMEBUFFER, self.outputs[i].tex.fbo);
            let mut fmt = 0;
            (gl.GetIntegerv)(0x8B9B, &mut fmt);
            let (fmt, n) = if fmt as u32 == RED { (RED, 1) } else { (RGBA, 4) };
            let pbo = match self.pbo {
                Some(p) if p.1 == n => p.0,
                _ => {
                    let mut b = 0;
                    (gl.GenBuffers)(1, &mut b);
                    (gl.BindBuffer)(PIXEL_PACK_BUFFER, b);
                    (gl.BufferData)(PIXEL_PACK_BUFFER, (w * h * n) as isize, std::ptr::null(), 0x88E9);
                    self.pbo = Some((b, n));
                    b
                }
            };
            (gl.BindBuffer)(PIXEL_PACK_BUFFER, pbo);
            (gl.ReadPixels)(0, 0, w as i32, h as i32, fmt, UNSIGNED_BYTE, std::ptr::null_mut());
            let p = (gl.MapBufferRange)(PIXEL_PACK_BUFFER, 0, (w * h * n) as isize, 1).cast::<u8>();
            if p.is_null() {
                (gl.BindBuffer)(PIXEL_PACK_BUFFER, 0);
                return Err(Error::new("E_GL", "cannot read a frame back"));
            }
            let src = std::slice::from_raw_parts(p, w * h * n);
            out.clear();
            if n == 1 { out.extend_from_slice(src) } else { out.extend(src.iter().step_by(4)) }
            (gl.UnmapBuffer)(PIXEL_PACK_BUFFER);
            (gl.BindBuffer)(PIXEL_PACK_BUFFER, 0);
        }
        self.cx.check("read back")
    }
}
