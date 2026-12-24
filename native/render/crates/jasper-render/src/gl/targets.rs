//! Textures with a framebuffer, reused by size and format.
use super::api::*;
use super::context::Context;
use crate::error::{Error, Result};
use serde::Deserialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    #[default]
    Rgba8,
    Rgba16f,
    Rgba32f,
    Depth24,
    /// Planar video data.
    R8,
    R16ui,
    /// Deep pictures from ffmpeg.
    Rgba16ui,
}

impl Format {
    pub fn internal(self) -> u32 {
        match self {
            Format::Rgba8 => RGBA8,
            Format::Rgba16f => RGBA16F,
            Format::Rgba32f => RGBA32F,
            Format::Depth24 => DEPTH_COMPONENT24,
            Format::R8 => R8,
            Format::R16ui => R16UI,
            Format::Rgba16ui => RGBA16UI,
        }
    }
    pub fn bytes(self) -> u64 {
        match self {
            Format::R8 => 1,
            Format::R16ui => 2,
            Format::Rgba8 | Format::Depth24 => 4,
            Format::Rgba16f | Format::Rgba16ui => 8,
            Format::Rgba32f => 16,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    /// A texture, or a renderbuffer when it has `samples`.
    pub tex: u32,
    /// 0 for what is only read or only attached.
    pub fbo: u32,
    pub width: u32,
    pub height: u32,
    pub format: Format,
    pub mipmaps: bool,
    pub samples: u32,
    /// The mipmap chain belongs to the present picture.
    pub fresh_mips: bool,
}

impl Target {
    pub fn bytes(&self) -> u64 {
        self.width as u64 * self.height as u64 * self.format.bytes() * u64::from(self.samples.max(1)) * if self.mipmaps { 4 } else { 3 } / 3
    }

    /// A new texture (with a framebuffer unless it is an integer format, which is only read).
    pub fn new(cx: &Context, width: u32, height: u32, format: Format, mipmaps: bool) -> Result<Self> {
        if width == 0 || height == 0 || width > 16384 || height > 16384 {
            return Err(Error::new("E_JOB_INVALID", format!("a {width}x{height} texture is out of range")));
        }
        let gl = &cx.gl;
        let (mut tex, mut fbo) = (0, 0);
        let levels = if mipmaps { 32 - width.max(height).leading_zeros() } else { 1 };
        // SAFETY: names written to locals; sizes checked above.
        unsafe {
            (gl.GenTextures)(1, &mut tex);
            (gl.ActiveTexture)(TEXTURE0);
            (gl.BindTexture)(TEXTURE_2D, tex);
            (gl.TexStorage2D)(TEXTURE_2D, levels as i32, format.internal(), width as i32, height as i32);
            let f = if matches!(format, Format::Rgba8 | Format::Rgba16f) { LINEAR } else { NEAREST };
            for (p, v) in [(0x2801, f), (0x2800, f), (0x2802, 0x812F), (0x2803, 0x812F)] {
                (gl.TexParameteri)(TEXTURE_2D, p, v);
            }
            if !matches!(format, Format::R16ui | Format::Rgba16ui) {
                (gl.GenFramebuffers)(1, &mut fbo);
                (gl.BindFramebuffer)(FRAMEBUFFER, fbo);
                let at = if format == Format::Depth24 { DEPTH_ATTACHMENT } else { COLOR_ATTACHMENT0 };
                (gl.FramebufferTexture2D)(FRAMEBUFFER, at, TEXTURE_2D, tex, 0);
                let s = (gl.CheckFramebufferStatus)(FRAMEBUFFER);
                if s != 0x8CD5 {
                    (gl.DeleteFramebuffers)(1, &fbo);
                    (gl.DeleteTextures)(1, &tex);
                    let _ = cx.check("texture");
                    return Err(Error::new("E_NO_GPU", format!("this GPU cannot draw into {format:?} textures")).detail(format!("{s:#x}")));
                }
            }
        }
        let t = Self { tex, fbo, width, height, format, mipmaps, samples: 0, fresh_mips: false };
        cx.check("texture").inspect_err(|_| t.delete(gl))?;
        Ok(t)
    }

    /// A buffer to draw into with up to `samples` samples per pixel, never read as a texture.
    fn buffer(cx: &Context, width: u32, height: u32, format: Format, samples: u32) -> Result<Self> {
        if width == 0 || height == 0 || width > 16384 || height > 16384 {
            return Err(Error::new("E_JOB_INVALID", format!("a {width}x{height} buffer is out of range")));
        }
        let (gl, mut name) = (&cx.gl, 0);
        // SAFETY: a name written to a local; sizes checked above, samples by `samples_of`.
        unsafe {
            (gl.GenRenderbuffers)(1, &mut name);
            (gl.BindRenderbuffer)(RENDERBUFFER, name);
            (gl.RenderbufferStorageMultisample)(RENDERBUFFER, if samples > 1 { samples as i32 } else { 0 }, format.internal(), width as i32, height as i32);
        }
        let t = Self { tex: name, fbo: 0, width, height, format, mipmaps: false, samples: samples.max(1), fresh_mips: false };
        cx.check("buffer").inspect_err(|_| t.delete(gl))?;
        Ok(t)
    }

    pub fn delete(self, gl: &Gl) {
        // SAFETY: own names, deleted once.
        unsafe {
            if self.samples > 0 {
                (gl.DeleteRenderbuffers)(1, &self.tex);
                return;
            }
            (gl.DeleteFramebuffers)(1, &self.fbo);
            (gl.DeleteTextures)(1, &self.tex);
        }
    }
}

/// Free textures. Taken ones belong to the frame being drawn and are given back at its end.
pub struct Targets {
    free: Vec<Target>,
    /// Bytes of every texture handed out or free.
    used: u64,
    limit: u64,
}

impl Targets {
    pub fn new(limit: u64) -> Self {
        Self { free: vec![], used: 0, limit }
    }

    pub fn take(&mut self, cx: &Context, width: u32, height: u32, format: Format, mipmaps: bool) -> Result<Target> {
        self.any(cx, (width, height, format, mipmaps, 0))
    }

    /// A buffer with samples, for a draw list.
    pub fn take_buffer(&mut self, cx: &Context, width: u32, height: u32, format: Format, samples: u32) -> Result<Target> {
        self.any(cx, (width, height, format, false, samples.max(1)))
    }

    fn any(&mut self, cx: &Context, kind: (u32, u32, Format, bool, u32)) -> Result<Target> {
        // The most recently returned first; the front of the list is the coldest.
        if let Some(i) = self.free.iter().rposition(|t| (t.width, t.height, t.format, t.mipmaps, t.samples) == kind) {
            return Ok(self.free.remove(i));
        }
        let (width, height, format, mipmaps, samples) = kind;
        let need = width as u64 * height as u64 * format.bytes() * u64::from(samples.max(1));
        while self.used + need > self.limit && !self.free.is_empty() {
            let old = self.free.remove(0);
            self.used -= old.bytes();
            old.delete(&cx.gl);
        }
        if self.used + need > self.limit {
            return Err(Error::new("E_GPU_MEMORY", "a frame needs more texture memory than allowed"));
        }
        let make = || if samples > 0 { Target::buffer(cx, width, height, format, samples) } else { Target::new(cx, width, height, format, mipmaps) };
        let t = match make() {
            Err(e) if e.code == "E_GPU_MEMORY" && !self.free.is_empty() => {
                self.clear(cx);
                make()?
            }
            r => r?,
        };
        self.used += t.bytes();
        Ok(t)
    }

    /// Gives the memory of every free texture back to the driver.
    pub fn clear(&mut self, cx: &Context) {
        for t in std::mem::take(&mut self.free) {
            self.used -= t.bytes();
            t.delete(&cx.gl);
        }
        // SAFETY: no arguments; the memory is free once the commands that used it have ended.
        unsafe { (cx.gl.Finish)() };
    }

    pub fn give(&mut self, t: Target) {
        self.free.push(Target { fresh_mips: false, ..t });
    }
}
