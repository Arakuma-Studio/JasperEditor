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
    /// Planar video data.
    R8,
    R16ui,
}

impl Format {
    fn internal(self) -> u32 {
        match self {
            Format::Rgba8 => RGBA8,
            Format::Rgba16f => RGBA16F,
            Format::Rgba32f => RGBA32F,
            Format::R8 => R8,
            Format::R16ui => R16UI,
        }
    }
    pub fn bytes(self) -> u64 {
        match self {
            Format::R8 => 1,
            Format::R16ui => 2,
            Format::Rgba8 => 4,
            Format::Rgba16f => 8,
            Format::Rgba32f => 16,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub tex: u32,
    pub fbo: u32,
    pub width: u32,
    pub height: u32,
    pub format: Format,
    pub mipmaps: bool,
}

impl Target {
    pub fn bytes(&self) -> u64 {
        self.width as u64 * self.height as u64 * self.format.bytes() * if self.mipmaps { 4 } else { 3 } / 3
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
            if format != Format::R16ui {
                (gl.GenFramebuffers)(1, &mut fbo);
                (gl.BindFramebuffer)(FRAMEBUFFER, fbo);
                (gl.FramebufferTexture2D)(FRAMEBUFFER, 0x8CE0, TEXTURE_2D, tex, 0);
                let s = (gl.CheckFramebufferStatus)(FRAMEBUFFER);
                if s != 0x8CD5 {
                    (gl.DeleteFramebuffers)(1, &fbo);
                    (gl.DeleteTextures)(1, &tex);
                    let _ = cx.check("texture");
                    return Err(Error::new("E_NO_GPU", format!("this GPU cannot draw into {format:?} textures")).detail(format!("{s:#x}")));
                }
            }
        }
        cx.check("texture")?;
        Ok(Self { tex, fbo, width, height, format, mipmaps })
    }

    /// Sets the sampling filter of the texture.
    pub fn filter(&self, gl: &Gl, nearest: bool) {
        let mag = if nearest || self.format == Format::Rgba32f { NEAREST } else { LINEAR };
        let min = if self.mipmaps { LINEAR_MIPMAP_LINEAR } else { mag };
        // SAFETY: own texture.
        unsafe {
            (gl.ActiveTexture)(TEXTURE0);
            (gl.BindTexture)(TEXTURE_2D, self.tex);
            (gl.TexParameteri)(TEXTURE_2D, 0x2801, min);
            (gl.TexParameteri)(TEXTURE_2D, 0x2800, mag);
        }
    }

    pub fn delete(self, gl: &Gl) {
        // SAFETY: own names, deleted once.
        unsafe {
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
        // The most recently returned first; the front of the list is the coldest.
        if let Some(i) = self.free.iter().rposition(|t| (t.width, t.height, t.format, t.mipmaps) == (width, height, format, mipmaps)) {
            return Ok(self.free.remove(i));
        }
        let need = width as u64 * height as u64 * format.bytes();
        while self.used + need > self.limit && !self.free.is_empty() {
            let old = self.free.remove(0);
            self.used -= old.bytes();
            old.delete(&cx.gl);
        }
        if self.used + need > self.limit {
            return Err(Error::new("E_GPU_MEMORY", "a frame needs more texture memory than allowed"));
        }
        let t = Target::new(cx, width, height, format, mipmaps)?;
        self.used += t.bytes();
        Ok(t)
    }

    pub fn give(&mut self, t: Target) {
        self.free.push(t);
    }
}
