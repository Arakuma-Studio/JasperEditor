//! The OpenGL ES 3.x entry points the renderer uses, resolved through EGL.
#![allow(non_snake_case)]
use crate::error::{Error, Result};
use std::ffi::{c_char, c_int, c_uint, c_void};

macro_rules! gl_api {
    ($($f:ident ( $($a:ident : $t:ty),* ) $(-> $r:ty)?;)*) => {
        pub struct Gl { $(pub $f: unsafe extern "system" fn($($t),*) $(-> $r)?,)* }
        impl Gl {
            /// # Safety
            /// `get` must return entry points of the context that is current on this thread.
            pub unsafe fn load(get: impl Fn(&str) -> *const c_void) -> Result<Self> {
                $(let $f = {
                    let p = get(concat!("gl", stringify!($f)));
                    if p.is_null() { return Err(Error::new("E_NO_GPU", concat!("the OpenGL driver has no gl", stringify!($f)))); }
                    // SAFETY: the ES 3 signature of this entry point.
                    unsafe { std::mem::transmute::<*const c_void, unsafe extern "system" fn($($t),*) $(-> $r)?>(p) }
                };)*
                Ok(Self { $($f,)* })
            }
        }
    };
}

gl_api! {
    GetString(name: c_uint) -> *const u8;
    GetError() -> c_uint;
    GetIntegerv(name: c_uint, v: *mut c_int);
    CreateShader(kind: c_uint) -> c_uint;
    ShaderSource(s: c_uint, n: c_int, src: *const *const c_char, len: *const c_int);
    CompileShader(s: c_uint);
    GetShaderiv(s: c_uint, p: c_uint, v: *mut c_int);
    GetShaderInfoLog(s: c_uint, n: c_int, len: *mut c_int, log: *mut c_char);
    DeleteShader(s: c_uint);
    CreateProgram() -> c_uint;
    AttachShader(p: c_uint, s: c_uint);
    BindAttribLocation(p: c_uint, i: c_uint, name: *const c_char);
    LinkProgram(p: c_uint);
    GetProgramiv(p: c_uint, n: c_uint, v: *mut c_int);
    GetProgramInfoLog(p: c_uint, n: c_int, len: *mut c_int, log: *mut c_char);
    DeleteProgram(p: c_uint);
    UseProgram(p: c_uint);
    GetUniformLocation(p: c_uint, name: *const c_char) -> c_int;
    GetActiveUniform(p: c_uint, i: c_uint, cap: c_int, len: *mut c_int, size: *mut c_int, kind: *mut c_uint, name: *mut c_char);
    Uniform1i(l: c_int, v: c_int);
    Uniform1f(l: c_int, v: f32);
    Uniform2f(l: c_int, a: f32, b: f32);
    Uniform1fv(l: c_int, n: c_int, v: *const f32);
    Uniform2fv(l: c_int, n: c_int, v: *const f32);
    Uniform3fv(l: c_int, n: c_int, v: *const f32);
    Uniform4fv(l: c_int, n: c_int, v: *const f32);
    Uniform1iv(l: c_int, n: c_int, v: *const c_int);
    Uniform2iv(l: c_int, n: c_int, v: *const c_int);
    Uniform3iv(l: c_int, n: c_int, v: *const c_int);
    Uniform4iv(l: c_int, n: c_int, v: *const c_int);
    UniformMatrix3fv(l: c_int, n: c_int, t: u8, v: *const f32);
    UniformMatrix4fv(l: c_int, n: c_int, t: u8, v: *const f32);
    GenTextures(n: c_int, t: *mut c_uint);
    DeleteTextures(n: c_int, t: *const c_uint);
    BindTexture(target: c_uint, t: c_uint);
    ActiveTexture(unit: c_uint);
    TexParameteri(target: c_uint, p: c_uint, v: c_int);
    TexStorage2D(target: c_uint, levels: c_int, fmt: c_uint, w: c_int, h: c_int);
    TexStorage3D(target: c_uint, levels: c_int, fmt: c_uint, w: c_int, h: c_int, d: c_int);
    TexSubImage2D(target: c_uint, level: c_int, x: c_int, y: c_int, w: c_int, h: c_int, fmt: c_uint, kind: c_uint, p: *const c_void);
    TexSubImage3D(target: c_uint, level: c_int, x: c_int, y: c_int, z: c_int, w: c_int, h: c_int, d: c_int, fmt: c_uint, kind: c_uint, p: *const c_void);
    GenerateMipmap(target: c_uint);
    PixelStorei(p: c_uint, v: c_int);
    GenFramebuffers(n: c_int, f: *mut c_uint);
    DeleteFramebuffers(n: c_int, f: *const c_uint);
    BindFramebuffer(target: c_uint, f: c_uint);
    FramebufferTexture2D(target: c_uint, at: c_uint, tt: c_uint, t: c_uint, level: c_int);
    CheckFramebufferStatus(target: c_uint) -> c_uint;
    ReadPixels(x: c_int, y: c_int, w: c_int, h: c_int, fmt: c_uint, kind: c_uint, p: *mut c_void);
    Viewport(x: c_int, y: c_int, w: c_int, h: c_int);
    Enable(c: c_uint);
    Disable(c: c_uint);
    BlendEquation(m: c_uint);
    BlendFunc(s: c_uint, d: c_uint);
    ClearColor(r: f32, g: f32, b: f32, a: f32);
    Clear(m: c_uint);
    GenVertexArrays(n: c_int, v: *mut c_uint);
    DeleteVertexArrays(n: c_int, v: *const c_uint);
    BindVertexArray(v: c_uint);
    GenBuffers(n: c_int, b: *mut c_uint);
    DeleteBuffers(n: c_int, b: *const c_uint);
    BindBuffer(target: c_uint, b: c_uint);
    BufferData(target: c_uint, n: isize, p: *const c_void, usage: c_uint);
    MapBufferRange(target: c_uint, at: isize, n: isize, access: c_uint) -> *mut c_void;
    UnmapBuffer(target: c_uint) -> u8;
    EnableVertexAttribArray(i: c_uint);
    VertexAttribPointer(i: c_uint, n: c_int, kind: c_uint, norm: u8, stride: c_int, p: *const c_void);
    DrawArrays(mode: c_uint, first: c_int, n: c_int);
    DrawArraysInstanced(mode: c_uint, first: c_int, n: c_int, instances: c_int);
    DrawElements(mode: c_uint, n: c_int, kind: c_uint, at: *const c_void);
    DepthMask(on: u8);
    DepthFunc(f: c_uint);
    ClearDepthf(v: f32);
    PolygonOffset(factor: f32, units: f32);
    GenRenderbuffers(n: c_int, r: *mut c_uint);
    DeleteRenderbuffers(n: c_int, r: *const c_uint);
    BindRenderbuffer(target: c_uint, r: c_uint);
    RenderbufferStorageMultisample(target: c_uint, samples: c_int, fmt: c_uint, w: c_int, h: c_int);
    FramebufferRenderbuffer(target: c_uint, at: c_uint, rt: c_uint, r: c_uint);
    GetInternalformativ(target: c_uint, fmt: c_uint, p: c_uint, n: c_int, v: *mut c_int);
    Flush();
    Finish();
    Scissor(x: c_int, y: c_int, w: c_int, h: c_int);
    BlitFramebuffer(x0: c_int, y0: c_int, x1: c_int, y1: c_int, dx0: c_int, dy0: c_int, dx1: c_int, dy1: c_int, mask: c_uint, filter: c_uint);
    FramebufferTextureLayer(target: c_uint, at: c_uint, t: c_uint, level: c_int, layer: c_int);
    GenSamplers(n: c_int, s: *mut c_uint);
    SamplerParameteri(s: c_uint, p: c_uint, v: c_int);
    BindSampler(unit: c_uint, s: c_uint);
}

pub const TEXTURE_2D: u32 = 0x0DE1;
pub const TEXTURE_3D: u32 = 0x806F;
pub const TEXTURE_2D_ARRAY: u32 = 0x8C1A;
pub const TEXTURE0: u32 = 0x84C0;
pub const FRAMEBUFFER: u32 = 0x8D40;
pub const NEAREST: i32 = 0x2600;
pub const LINEAR: i32 = 0x2601;
pub const LINEAR_MIPMAP_LINEAR: i32 = 0x2703;
pub const RED: u32 = 0x1903;
pub const RGBA: u32 = 0x1908;
pub const RED_INTEGER: u32 = 0x8D94;
pub const UNSIGNED_BYTE: u32 = 0x1401;
pub const UNSIGNED_SHORT: u32 = 0x1403;
pub const FLOAT: u32 = 0x1406;
pub const R8: u32 = 0x8229;
pub const R16UI: u32 = 0x8234;
pub const RGBA8: u32 = 0x8058;
pub const RGBA16F: u32 = 0x881A;
pub const RGBA32F: u32 = 0x8814;
pub const RGB32F: u32 = 0x8815;
pub const RGBA16UI: u32 = 0x8D76;
pub const DEPTH_COMPONENT24: u32 = 0x81A6;
pub const RGB: u32 = 0x1907;
pub const RGBA_INTEGER: u32 = 0x8D99;
pub const READ_FRAMEBUFFER: u32 = 0x8CA8;
pub const COLOR_ATTACHMENT0: u32 = 0x8CE0;
pub const COLOR_BUFFER_BIT: u32 = 0x4000;
pub const DEPTH_ATTACHMENT: u32 = 0x8D00;
pub const DEPTH_BUFFER_BIT: u32 = 0x100;
pub const DEPTH_TEST: u32 = 0x0B71;
pub const POLYGON_OFFSET_FILL: u32 = 0x8037;
pub const RENDERBUFFER: u32 = 0x8D41;
pub const ARRAY_BUFFER: u32 = 0x8892;
pub const ELEMENT_ARRAY_BUFFER: u32 = 0x8893;
pub const UNSIGNED_INT: u32 = 0x1405;
pub const BLEND: u32 = 0x0BE2;
pub const SCISSOR_TEST: u32 = 0x0C11;
pub const TRIANGLES: u32 = 4;
pub const PIXEL_PACK_BUFFER: u32 = 0x88EB;
pub const PIXEL_UNPACK_BUFFER: u32 = 0x88EC;
