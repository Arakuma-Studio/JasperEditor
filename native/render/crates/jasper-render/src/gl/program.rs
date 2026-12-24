//! Compiled programs by source text, with their uniforms by name and type.
use super::api::*;
use super::context::Context;
use crate::error::{Error, Result};
use serde::Deserialize;
use std::collections::HashMap;
use std::ffi::{CString, c_char};
use std::ptr::null_mut;

/// The vertex shader of `fx/host.ts`: one triangle over the target, `v_uv` (0,0) at the top left.
const VERTEX: &str = "#version 300 es
in vec2 a_pos;
uniform float u_flipY;
out vec2 v_uv;
void main() {
  vec2 uv = a_pos * 0.5 + 0.5;
  v_uv = vec2(uv.x, mix(uv.y, 1.0 - uv.y, u_flipY));
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
";

/// A uniform value of a job: a number or a list of numbers.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Value {
    One(f32),
    Many(Vec<f32>),
}

impl Value {
    fn slice(&self) -> &[f32] {
        match self {
            Value::One(v) => std::slice::from_ref(v),
            Value::Many(v) => v,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Uniform {
    loc: i32,
    kind: u32,
    size: i32,
}

pub struct Sampler {
    pub name: String,
    pub target: u32,
    loc: i32,
}

pub struct Program {
    id: u32,
    uniforms: HashMap<String, Uniform>,
    pub samplers: Vec<Sampler>,
    pub own_vertex: bool,
}

#[derive(Default)]
pub struct Programs {
    list: Vec<Program>,
    by_source: HashMap<(String, String), usize>,
}

fn compile(gl: &Gl, kind: u32, src: &str) -> Result<u32> {
    // SAFETY: the source is passed with its length; the log buffer is sized by the driver's own count.
    unsafe {
        let s = (gl.CreateShader)(kind);
        let (p, n) = (src.as_ptr().cast::<c_char>(), src.len() as i32);
        (gl.ShaderSource)(s, 1, &p, &n);
        (gl.CompileShader)(s);
        let mut ok = 0;
        (gl.GetShaderiv)(s, 0x8B81, &mut ok);
        if ok != 0 {
            return Ok(s);
        }
        let mut log = vec![0u8; 4096];
        let mut n = 0;
        (gl.GetShaderInfoLog)(s, 4096, &mut n, log.as_mut_ptr().cast());
        (gl.DeleteShader)(s);
        log.truncate(n.clamp(0, 4096) as usize);
        Err(Error::new("E_SHADER", "a shader does not compile").detail(String::from_utf8_lossy(&log).trim().to_string()))
    }
}

impl Programs {
    /// The program of these sources, compiled on first use. `vertex` absent = the full-target triangle.
    pub fn get(&mut self, cx: &Context, fragment: &str, vertex: Option<&str>) -> Result<usize> {
        let key = (fragment.to_string(), vertex.unwrap_or_default().to_string());
        if let Some(&i) = self.by_source.get(&key) {
            return Ok(i);
        }
        let gl = &cx.gl;
        let fs = compile(gl, 0x8B30, fragment)?;
        let vs = match compile(gl, 0x8B31, vertex.unwrap_or(VERTEX)) {
            Ok(v) => v,
            Err(e) => {
                // SAFETY: own shader.
                unsafe { (gl.DeleteShader)(fs) };
                return Err(e);
            }
        };
        // SAFETY: shaders and buffers owned here; names are NUL terminated by the driver.
        let program = unsafe {
            let id = (gl.CreateProgram)();
            (gl.AttachShader)(id, vs);
            (gl.AttachShader)(id, fs);
            (gl.BindAttribLocation)(id, 0, c"a_pos".as_ptr());
            (gl.LinkProgram)(id);
            (gl.DeleteShader)(fs);
            (gl.DeleteShader)(vs);
            let mut ok = 0;
            (gl.GetProgramiv)(id, 0x8B82, &mut ok);
            if ok == 0 {
                let mut log = vec![0u8; 4096];
                let mut n = 0;
                (gl.GetProgramInfoLog)(id, 4096, &mut n, log.as_mut_ptr().cast());
                (gl.DeleteProgram)(id);
                log.truncate(n.clamp(0, 4096) as usize);
                return Err(Error::new("E_SHADER", "a program does not link").detail(String::from_utf8_lossy(&log).trim().to_string()));
            }
            let mut count = 0;
            (gl.GetProgramiv)(id, 0x8B86, &mut count);
            let mut uniforms = HashMap::new();
            let mut samplers = vec![];
            for i in 0..count.max(0) as u32 {
                let mut name = [0u8; 256];
                let (mut len, mut size, mut kind) = (0, 0, 0);
                (gl.GetActiveUniform)(id, i, 255, &mut len, &mut size, &mut kind, name.as_mut_ptr().cast());
                let name = String::from_utf8_lossy(&name[..len.clamp(0, 255) as usize]).into_owned();
                let loc = (gl.GetUniformLocation)(id, CString::new(name.as_str()).unwrap_or_default().as_ptr());
                let name = name.strip_suffix("[0]").unwrap_or(&name).to_string();
                let target = match kind {
                    0x8B5E | 0x8DCA | 0x8DD2 => TEXTURE_2D,
                    0x8B5F => TEXTURE_3D,
                    0x8DC1 => TEXTURE_2D_ARRAY,
                    _ => {
                        uniforms.insert(name, Uniform { loc, kind, size });
                        continue;
                    }
                };
                samplers.push(Sampler { name, target, loc });
            }
            // Sampler units never change: set once.
            (gl.UseProgram)(id);
            for (unit, s) in samplers.iter().enumerate() {
                (gl.Uniform1i)(s.loc, unit as i32);
            }
            Program { id, uniforms, samplers, own_vertex: vertex.is_some() }
        };
        cx.check("program")?;
        self.list.push(program);
        self.by_source.insert(key, self.list.len() - 1);
        Ok(self.list.len() - 1)
    }

    pub fn at(&self, i: usize) -> &Program {
        &self.list[i]
    }
}

impl Program {
    pub fn activate(&self, gl: &Gl) {
        // SAFETY: linked program of this context.
        unsafe { (gl.UseProgram)(self.id) };
    }

    /// Sets a uniform by its declared type; names the program does not use are ignored, like in WebGL.
    pub fn set(&self, gl: &Gl, name: &str, value: &[f32]) -> Result<()> {
        let Some(u) = self.uniforms.get(name) else { return Ok(()) };
        let (width, int) = match u.kind {
            FLOAT => (1, false),
            0x8B50 => (2, false),
            0x8B51 => (3, false),
            0x8B52 => (4, false),
            0x8B5B => (9, false),
            0x1404 | 0x8B56 => (1, true),
            0x8B53 | 0x8B57 => (2, true),
            0x8B54 | 0x8B58 => (3, true),
            0x8B55 | 0x8B59 => (4, true),
            k => return Err(Error::new("E_JOB_INVALID", format!("uniform {name} has unsupported type {k:#x}"))),
        };
        if value.len() < width || value.len() % width != 0 {
            return Err(Error::new("E_JOB_INVALID", format!("uniform {name} needs {width} numbers, got {}", value.len())));
        }
        let n = ((value.len() / width) as i32).min(u.size);
        let l = u.loc;
        // SAFETY: the program is active and at most `value.len()` numbers are read.
        unsafe {
            if int {
                let v: Vec<i32> = value.iter().map(|x| *x as i32).collect();
                let v = v.as_ptr();
                match width {
                    1 => (gl.Uniform1iv)(l, n, v),
                    2 => (gl.Uniform2iv)(l, n, v),
                    3 => (gl.Uniform3iv)(l, n, v),
                    _ => (gl.Uniform4iv)(l, n, v),
                }
            } else {
                let v = value.as_ptr();
                match width {
                    1 => (gl.Uniform1fv)(l, n, v),
                    2 => (gl.Uniform2fv)(l, n, v),
                    3 => (gl.Uniform3fv)(l, n, v),
                    4 => (gl.Uniform4fv)(l, n, v),
                    _ => (gl.UniformMatrix3fv)(l, n, 0, v),
                }
            }
        }
        Ok(())
    }

    pub fn set_value(&self, gl: &Gl, name: &str, value: &Value) -> Result<()> {
        self.set(gl, name, value.slice())
    }
}

/// Vertex arrays of the two draw kinds.
pub struct Geometry {
    full: u32,
    empty: u32,
}

impl Geometry {
    pub fn new(cx: &Context) -> Result<Self> {
        let gl = &cx.gl;
        let (mut v, mut b) = ([0u32; 2], 0);
        let tri: [f32; 6] = [-1.0, -1.0, 3.0, -1.0, -1.0, 3.0];
        // SAFETY: names written into arrays of the stated length; the triangle is copied by BufferData.
        unsafe {
            (gl.GenVertexArrays)(2, v.as_mut_ptr());
            (gl.BindVertexArray)(v[0]);
            (gl.GenBuffers)(1, &mut b);
            (gl.BindBuffer)(0x8892, b);
            (gl.BufferData)(0x8892, 24, tri.as_ptr().cast(), 0x88E4);
            (gl.EnableVertexAttribArray)(0);
            (gl.VertexAttribPointer)(0, 2, FLOAT, 0, 0, null_mut());
        }
        cx.check("geometry")?;
        Ok(Self { full: v[0], empty: v[1] })
    }

    pub fn draw(&self, gl: &Gl, own_vertex: Option<(i32, i32)>) {
        // SAFETY: vertex arrays of this context.
        unsafe {
            match own_vertex {
                None => {
                    (gl.BindVertexArray)(self.full);
                    (gl.DrawArrays)(TRIANGLES, 0, 3);
                }
                Some((vertices, instances)) => {
                    (gl.BindVertexArray)(self.empty);
                    (gl.DrawArraysInstanced)(TRIANGLES, 0, vertices, instances);
                }
            }
        }
    }
}
