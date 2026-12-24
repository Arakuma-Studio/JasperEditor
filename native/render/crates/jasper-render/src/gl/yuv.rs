//! 4:2:0 <-> RGB on the GPU. A picture is one single-channel texture: `height` luma rows, then `height / 2` rows of
//! interleaved chroma (NV12, or P016 in 16-bit integers). Texels are read by index, so no driver filter is involved.
use serde::Deserialize;

/// How chroma is brought to full resolution (and back).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Chroma {
    /// Bilinear, samples in the middle of 2x2 pixels: what Chrome's GPU raster draws.
    #[default]
    Center,
    /// Bilinear, samples on the left pixel column (the siting H.264 and HEVC declare by default).
    Left,
    /// No interpolation.
    Nearest,
}

/// Fragment shader: YUV picture to opaque RGBA. `deep`: 16-bit integer texture (P010/P016).
pub fn to_rgb(deep: bool, chroma: Chroma) -> String {
    let sampler = if deep { "highp usampler2D" } else { "highp sampler2D" };
    // To 8-bit code values: P016 holds the value in the high bits.
    let read = if deep { "float(texelFetch(u_yuv, p, 0).r) / 256.0" } else { "texelFetch(u_yuv, p, 0).r * 255.0" };
    let at = match chroma {
        Chroma::Center => "vec2(px) * 0.5 - 0.25",
        Chroma::Left => "vec2(float(px.x) * 0.5, float(px.y) * 0.5 - 0.25)",
        Chroma::Nearest => "vec2(px / 2)",
    };
    format!(
        "#version 300 es
precision highp float;
precision highp int;
uniform {sampler} u_yuv;
// width, height of the picture in pixels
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
  ivec2 px = ivec2(gl_FragCoord.xy);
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

/// Fragment shader: opaque RGB to NV12 limited range, drawn into a texture of `height * 3 / 2` rows.
pub fn from_rgb(chroma: Chroma) -> String {
    // Weights of the source columns around 2x (centre: x, x+1; left: x-1, x, x+1) and of the rows 2y, 2y+1.
    let mix = match chroma {
        Chroma::Left => "0.25 * (src(q + ivec2(-1, 0)) + src(q + ivec2(1, 0))) + 0.5 * src(q)",
        _ => "0.5 * (src(q) + src(q + ivec2(1, 0)))",
    };
    format!(
        "#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_rgb;
uniform ivec2 u_size;
uniform vec2 u_k;
out vec4 o;
vec3 src(ivec2 p) {{ return texelFetch(u_rgb, clamp(p, ivec2(0), u_size - 1), 0).rgb; }}
vec3 row(ivec2 q) {{ return {mix}; }}
void main() {{
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 k = vec3(u_k.x, 1.0 - u_k.x - u_k.y, u_k.y);
  float v;
  if (p.y < u_size.y) {{
    v = 16.0 + 219.0 * dot(src(p), k);
  }} else {{
    ivec2 q = ivec2(p.x & ~1, (p.y - u_size.y) * 2);
    vec3 c = 0.5 * (row(q) + row(q + ivec2(0, 1)));
    float y = dot(c, k);
    v = 128.0 + 112.0 * ((p.x & 1) == 0 ? (c.b - y) / (1.0 - u_k.y) : (c.r - y) / (1.0 - u_k.x));
  }}
  o = vec4(floor(v + 0.5) / 255.0, 0.0, 0.0, 1.0);
}}
"
    )
}

/// Kr and Kb of an H.273 matrix code; unknown ones by picture height, as players do.
pub fn matrix(code: Option<u8>, height: u32) -> [f32; 2] {
    match code {
        Some(1) => [0.2126, 0.0722],
        Some(5 | 6) => [0.299, 0.114],
        Some(9 | 10) => [0.2627, 0.0593],
        Some(7) => [0.212, 0.087],
        _ if height >= 720 => [0.2126, 0.0722],
        _ => [0.299, 0.114],
    }
}

/// `u_range` of `to_rgb` in 8-bit code values.
pub fn range(full: bool) -> [f32; 3] {
    if full { [0.0, 1.0 / 255.0, 1.0 / 255.0] } else { [16.0, 1.0 / 219.0, 1.0 / 224.0] }
}

/// Converts one raw picture (NV12 to RGBA, or RGBA to NV12 in BT.709 limited range), for comparisons.
pub fn convert(cx: &super::Context, encode: bool, size: (u32, u32), chroma: Chroma, data: &[u8]) -> crate::error::Result<Vec<u8>> {
    use super::api::*;
    use super::program::{Geometry, Programs};
    use super::{Format, Target};
    use crate::error::Error;
    let (w, h) = size;
    let nv12 = (w as usize) * (h as usize) * 3 / 2;
    let rgba = (w as usize) * (h as usize) * 4;
    if w % 2 != 0 || h % 2 != 0 || data.len() != if encode { rgba } else { nv12 } {
        return Err(Error::new("E_USAGE", "the picture does not have the stated size"));
    }
    let gl = &cx.gl;
    let geometry = Geometry::new(cx)?;
    let mut programs = Programs::default();
    let yuv_tex = Target::new(cx, w, h * 3 / 2, Format::R8, false)?;
    let rgb_tex = Target::new(cx, w, h, Format::Rgba8, false)?;
    let (from, to, format) = if encode { (rgb_tex, yuv_tex, RGBA) } else { (yuv_tex, rgb_tex, RED) };
    let p = programs.get(cx, &if encode { from_rgb(chroma) } else { to_rgb(false, chroma) }, None)?;
    let p = programs.at(p);
    // SAFETY: `data` holds the source picture and `out` four bytes per target pixel.
    unsafe {
        (gl.PixelStorei)(0x0CF5, 1);
        (gl.Disable)(0x0BD0);
        (gl.ActiveTexture)(TEXTURE0);
        (gl.BindTexture)(TEXTURE_2D, from.tex);
        (gl.TexSubImage2D)(TEXTURE_2D, 0, 0, 0, from.width as i32, from.height as i32, format, UNSIGNED_BYTE, data.as_ptr().cast());
        (gl.BindFramebuffer)(FRAMEBUFFER, to.fbo);
        (gl.Viewport)(0, 0, to.width as i32, to.height as i32);
        p.activate(gl);
        p.set(gl, "u_size", &[w as f32, h as f32])?;
        p.set(gl, "u_range", &range(false))?;
        p.set(gl, "u_k", &matrix(Some(1), h))?;
        geometry.draw(gl, None);
        let mut out = vec![0u8; to.width as usize * to.height as usize * 4];
        (gl.ReadPixels)(0, 0, to.width as i32, to.height as i32, RGBA, UNSIGNED_BYTE, out.as_mut_ptr().cast());
        cx.check("convert")?;
        Ok(if encode { out.into_iter().step_by(4).collect() } else { out })
    }
}
