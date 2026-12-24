//! Stored pictures <-> RGB on the GPU. A 4:2:0 picture is one single-channel texture: `height` luma rows, then `height / 2`
//! rows of interleaved chroma (NV12, or P016 in 16-bit integers). Texels are read by index, so no driver filter is involved.
use crate::transport::{Alpha, Matrix, Range, Siting, VideoColor};

/// Output pixel -> stored pixel, for a picture shown turned counter-clockwise by `rotation` degrees. `u_size`: stored size.
fn turn(rotation: u32) -> &'static str {
    match rotation {
        90 => "ivec2(u_size.x - 1 - q.y, q.x)",
        180 => "u_size - 1 - q",
        270 => "ivec2(q.y, u_size.y - 1 - q.x)",
        _ => "q",
    }
}

/// Fragment shader: 4:2:0 picture to opaque RGB. `deep`: 16-bit integer texture with the value in the high bits.
pub fn to_rgb(deep: bool, color: &VideoColor, rotation: u32) -> String {
    let sampler = if deep { "highp usampler2D" } else { "highp sampler2D" };
    // To 8-bit code values.
    let read = if deep { "float(texelFetch(u_yuv, p, 0).r) / 256.0" } else { "texelFetch(u_yuv, p, 0).r * 255.0" };
    let at = match color.siting {
        Siting::Center => "vec2(px) * 0.5 - 0.25",
        Siting::Left => "vec2(float(px.x) * 0.5, float(px.y) * 0.5 - 0.25)",
        Siting::Topleft => "vec2(px) * 0.5",
    };
    let turn = turn(rotation);
    format!(
        "#version 300 es
precision highp float;
precision highp int;
uniform {sampler} u_yuv;
uniform ivec2 u_size;
// luma offset and gain, chroma gain (code values to 0..1)
uniform vec3 u_range;
// Kr, Kb
uniform vec2 u_k;
out vec4 o;
float at(ivec2 p) {{ return {read}; }}
vec2 uv(ivec2 c) {{
  c = clamp(c, ivec2(0), u_size / 2 - 1);
  ivec2 p = ivec2(c.x * 2, u_size.y + c.y);
  return vec2(at(p), at(p + ivec2(1, 0)));
}}
void main() {{
  ivec2 q = ivec2(gl_FragCoord.xy);
  ivec2 px = {turn};
  vec2 c = {at};
  vec2 b = floor(c);
  vec2 f = c - b;
  ivec2 i = ivec2(b);
  vec2 d = mix(mix(uv(i), uv(i + ivec2(1, 0)), f.x), mix(uv(i + ivec2(0, 1)), uv(i + ivec2(1, 1)), f.x), f.y) - 128.0;
  float y = (at(px) - u_range.x) * u_range.y;
  d *= u_range.z;
  float r = y + 2.0 * (1.0 - u_k.x) * d.y;
  float bl = y + 2.0 * (1.0 - u_k.y) * d.x;
  float g = (y - u_k.x * r - u_k.y * bl) / (1.0 - u_k.x - u_k.y);
  o = vec4(clamp(vec3(r, g, bl), 0.0, 1.0), 1.0);
}}
"
    )
}

/// Fragment shader: stored RGBA (8-bit, or 16-bit integers when `deep`) to an upright premultiplied picture.
pub fn from_rgba(deep: bool, alpha: Alpha, invert: bool, rotation: u32) -> String {
    let (sampler, read) = if deep { ("highp usampler2D", "vec4(texelFetch(u_rgba, px, 0)) / 65535.0") } else { ("highp sampler2D", "texelFetch(u_rgba, px, 0)") };
    let turn = turn(rotation);
    let invert = if invert { "c.a = 1.0 - c.a;" } else { "" };
    let alpha = match alpha {
        Alpha::None => "c.a = 1.0;",
        Alpha::Straight => "c.rgb *= c.a;",
        Alpha::Premultiplied => "",
    };
    format!(
        "#version 300 es
precision highp float;
precision highp int;
uniform {sampler} u_rgba;
uniform ivec2 u_size;
out vec4 o;
void main() {{
  ivec2 q = ivec2(gl_FragCoord.xy);
  ivec2 px = {turn};
  vec4 c = {read};
  {invert}
  {alpha}
  o = c;
}}
"
    )
}

/// Fragment shader: opaque RGB to BT.709 limited NV12, drawn into a texture of `height * 3 / 2` rows. Chroma is the mean of
/// its 2x2 pixels (centre siting, like the way in).
pub const FROM_RGB: &str = "#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_rgb;
uniform ivec2 u_size;
out vec4 o;
const vec3 K = vec3(0.2126, 0.7152, 0.0722);
vec3 src(ivec2 p) { return texelFetch(u_rgb, clamp(p, ivec2(0), u_size - 1), 0).rgb; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  float v;
  if (p.y < u_size.y) {
    v = 16.0 + 219.0 * dot(src(p), K);
  } else {
    ivec2 q = ivec2(p.x & ~1, (p.y - u_size.y) * 2);
    vec3 c = 0.25 * (src(q) + src(q + ivec2(1, 0)) + src(q + ivec2(0, 1)) + src(q + ivec2(1, 1)));
    float y = dot(c, K);
    v = 128.0 + 112.0 * ((p.x & 1) == 0 ? (c.b - y) / (1.0 - K.b) : (c.r - y) / (1.0 - K.r));
  }
  o = vec4(floor(v + 0.5) / 255.0, 0.0, 0.0, 1.0);
}
";

/// Kr, Kb.
pub fn matrix(m: Matrix) -> [f32; 2] {
    match m {
        Matrix::Bt601 => [0.299, 0.114],
        Matrix::Bt2020 => [0.2627, 0.0593],
        Matrix::Bt709 | Matrix::Rgb => [0.2126, 0.0722],
    }
}

/// `u_range` of `to_rgb`, in 8-bit code values (deeper ones carry a fraction).
pub fn range(c: &VideoColor) -> [f32; 3] {
    match c.range {
        Range::Tv => [16.0, 1.0 / 219.0, 1.0 / 224.0],
        Range::Pc => {
            let top = ((1u32 << c.bit_depth) - 1) as f32 / (1u32 << (c.bit_depth - 8)) as f32;
            [0.0, 1.0 / top, 1.0 / top]
        }
    }
}

/// Converts one raw picture (NV12 to RGBA, or RGBA to NV12) in BT.709 limited range, for comparisons.
pub fn convert(cx: &super::Context, encode: bool, size: (u32, u32), data: &[u8]) -> crate::error::Result<Vec<u8>> {
    use super::api::*;
    use super::{Format, Programs, Target};
    use crate::error::Error;
    let (w, h) = size;
    let pixels = w as usize * h as usize;
    if w % 2 != 0 || h % 2 != 0 || data.len() != if encode { pixels * 4 } else { pixels * 3 / 2 } {
        return Err(Error::new("E_USAGE", "the picture does not have the stated size"));
    }
    let gl = &cx.gl;
    let color = VideoColor { matrix: Matrix::Bt709, range: Range::Tv, siting: Siting::Center, bit_depth: 8 };
    let mut programs = Programs::default();
    let planar = Target::new(cx, w, h * 3 / 2, Format::R8, false)?;
    let rgb = Target::new(cx, w, h, Format::Rgba8, false)?;
    let (from, to, layout) = if encode { (rgb, planar, RGBA) } else { (planar, rgb, RED) };
    let p = programs.get(cx, &if encode { FROM_RGB.to_string() } else { to_rgb(false, &color, 0) }, None)?;
    let p = programs.at(p);
    // SAFETY: `data` holds the source picture and `out` four bytes per target pixel.
    unsafe {
        (gl.PixelStorei)(0x0CF5, 1);
        (gl.Disable)(0x0BD0);
        (gl.ActiveTexture)(TEXTURE0);
        (gl.BindTexture)(TEXTURE_2D, from.tex);
        (gl.TexSubImage2D)(TEXTURE_2D, 0, 0, 0, from.width as i32, from.height as i32, layout, UNSIGNED_BYTE, data.as_ptr().cast());
        (gl.BindFramebuffer)(FRAMEBUFFER, to.fbo);
        (gl.Viewport)(0, 0, to.width as i32, to.height as i32);
        p.activate(gl);
        p.set(gl, "u_size", &[w as f32, h as f32])?;
        if !encode {
            p.set(gl, "u_range", &range(&color))?;
            p.set(gl, "u_k", &matrix(color.matrix))?;
        }
        (gl.DrawArrays)(TRIANGLES, 0, 3);
        let mut out = vec![0u8; to.width as usize * to.height as usize * 4];
        (gl.ReadPixels)(0, 0, to.width as i32, to.height as i32, RGBA, UNSIGNED_BYTE, out.as_mut_ptr().cast());
        cx.check("convert")?;
        Ok(if encode { out.into_iter().step_by(4).collect() } else { out })
    }
}
