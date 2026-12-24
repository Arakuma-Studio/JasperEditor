//! Compiled programs by source text, with their uniforms by name and type.
use super::api::*;
use super::context::Context;
use crate::error::{Error, Result};
use std::collections::HashMap;
use std::ffi::{CString, c_char};

/// The covering triangle of the frame-program contract (rule 5).
const VERTEX: &str = "#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
";

#[derive(Debug, Clone, Copy)]
pub struct Uniform {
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
    pub uniforms: HashMap<String, Uniform>,
    pub samplers: Vec<Sampler>,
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
                    0x8B5E | 0x8DD2 => TEXTURE_2D,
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
            Program { id, uniforms, samplers }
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

    /// Sets a uniform of the active program by name (own shaders only); one the compiler removed is ignored.
    pub fn set(&self, gl: &Gl, name: &str, value: &[f32]) -> Result<()> {
        match self.uniforms.get(name) {
            Some(u) if u.words() == value.len() => {
                let bits: Vec<u32> = value.iter().map(|x| if u.is_int() { (*x as i32).cast_unsigned() } else { x.to_bits() }).collect();
                u.set(gl, &bits);
                Ok(())
            }
            None => Ok(()),
            Some(_) => Err(Error::new("E_INTERNAL", format!("uniform {name} has another size"))),
        }
    }
}

impl Uniform {
    pub fn is_int(self) -> bool {
        !matches!(self.kind, FLOAT | 0x8B50..=0x8B52 | 0x8B5B | 0x8B5C)
    }
    /// 32-bit words of one element.
    pub fn width(self) -> usize {
        match self.kind {
            0x8B50 | 0x8B53 | 0x8B57 => 2,
            0x8B51 | 0x8B54 | 0x8B58 => 3,
            0x8B52 | 0x8B55 | 0x8B59 => 4,
            0x8B5B => 9,
            0x8B5C => 16,
            _ => 1,
        }
    }
    pub fn words(self) -> usize {
        self.width() * self.size.max(1) as usize
    }
    /// Whether values can be written at all (matrices of other sizes and unsigned numbers are not part of the contract).
    pub fn known(self) -> bool {
        matches!(self.kind, FLOAT | 0x1404 | 0x8B50..=0x8B59 | 0x8B5B | 0x8B5C)
    }

    /// Writes whole elements (integers as their bits); the program must be active.
    pub fn set(self, gl: &Gl, words: &[u32]) {
        let n = ((words.len() / self.width()) as i32).min(self.size);
        let (l, i, f) = (self.loc, words.as_ptr().cast::<i32>(), words.as_ptr().cast::<f32>());
        // SAFETY: at most `words.len()` 32-bit values are read; u32, i32 and f32 have the same size and alignment.
        unsafe {
            match (self.width(), self.is_int()) {
                (1, true) => (gl.Uniform1iv)(l, n, i),
                (2, true) => (gl.Uniform2iv)(l, n, i),
                (3, true) => (gl.Uniform3iv)(l, n, i),
                (_, true) => (gl.Uniform4iv)(l, n, i),
                (1, _) => (gl.Uniform1fv)(l, n, f),
                (2, _) => (gl.Uniform2fv)(l, n, f),
                (3, _) => (gl.Uniform3fv)(l, n, f),
                (4, _) => (gl.Uniform4fv)(l, n, f),
                (9, _) => (gl.UniformMatrix3fv)(l, n, 0, f),
                _ => (gl.UniformMatrix4fv)(l, n, 0, f),
            }
        }
    }
}
