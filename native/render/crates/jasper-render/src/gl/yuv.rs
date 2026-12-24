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

/// What a finished picture becomes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Form {
    /// RGBA for main memory instead of a 4:2:0 picture for an encoder.
    pub rgba: bool,
    /// 16-bit integers: P010, or RGBA of 0..65535.
    pub deep: bool,
    /// RGBA with straight alpha instead of the picture over black.
    pub alpha: bool,
    /// Kr and Kb of BT.2020.
    pub bt2020: bool,
    /// The colours go through the table `u_lut`.
    pub table: bool,
    /// Instead of all that, separate planes for main memory.
    pub planes: Option<Planes>,
}

/// Planes of Y, Cb, Cr and alpha, one directly after the other, little endian: what ffmpeg calls `yuv422p10le`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Planes {
    /// Pixels that share a chroma sample, across and down.
    pub shared: (u32, u32),
    pub bits: u32,
    pub alpha: bool,
}

impl Planes {
    /// Those the encoder of these ffmpeg arguments takes, if a picture of this size can be stored so. A video filter of the
    /// caller expects RGBA.
    pub fn of(encoder: &[String], size: (u32, u32)) -> Option<(Self, &str)> {
        if encoder.iter().any(|a| a.starts_with("-vf") || a.starts_with("-filter")) {
            return None;
        }
        let name = encoder.iter().rposition(|a| a == "-pix_fmt").and_then(|i| encoder.get(i + 1))?;
        let (alpha, rest) = name.strip_prefix("yuva").map_or_else(|| (false, name.strip_prefix("yuv")), |r| (true, Some(r)));
        let (layout, bits) = rest?.split_once('p')?;
        let shared = match layout {
            "420" => (2, 2),
            "422" => (2, 1),
            "444" => (1, 1),
            _ => return None,
        };
        let bits = match bits {
            "" => 8,
            "10le" => 10,
            "12le" => 12,
            "16le" => 16,
            _ => return None,
        };
        (size.0 % shared.0 == 0 && size.1 % shared.1 == 0).then_some((Self { shared, bits, alpha }, name))
    }

    /// Rows of the texture that holds them, which is as wide as the picture.
    pub fn rows(self, height: u32) -> u32 {
        height * (1 + u32::from(self.alpha)) + height * 2 / (self.shared.0 * self.shared.1)
    }
}

/// Fragment shader: the finished picture (premultiplied RGB) in its output form. A 4:2:0 picture is limited range, in a
/// texture of `height * 3 / 2` rows; its chroma is the mean of 2x2 pixels (centre siting, like the way in). So are planes,
/// whose alpha is full range.
pub fn finish(f: Form) -> String {
    let table = if f.table {
        "uniform highp sampler3D u_lut;
// Tetrahedral: from the corner below along the larger fractions first.
vec3 look(vec3 c) {
  int n = textureSize(u_lut, 0).x - 1;
  c = clamp(c, 0.0, 1.0) * float(n);
  ivec3 i = min(ivec3(c), ivec3(n - 1));
  vec3 d = c - vec3(i);
  ivec3 a, b;
  if (d.r >= d.g) {
    if (d.g >= d.b) { a = ivec3(1, 0, 0); b = ivec3(1, 1, 0); }
    else if (d.r >= d.b) { a = ivec3(1, 0, 0); b = ivec3(1, 0, 1); }
    else { a = ivec3(0, 0, 1); b = ivec3(1, 0, 1); }
  } else {
    if (d.b >= d.g) { a = ivec3(0, 0, 1); b = ivec3(0, 1, 1); }
    else if (d.b >= d.r) { a = ivec3(0, 1, 0); b = ivec3(0, 1, 1); }
    else { a = ivec3(0, 1, 0); b = ivec3(1, 1, 0); }
  }
  float hi = max(d.r, max(d.g, d.b)), lo = min(d.r, min(d.g, d.b)), mid = d.r + d.g + d.b - hi - lo;
  return (1.0 - hi) * texelFetch(u_lut, i, 0).rgb + (hi - mid) * texelFetch(u_lut, i + a, 0).rgb
    + (mid - lo) * texelFetch(u_lut, i + b, 0).rgb + lo * texelFetch(u_lut, i + 1, 0).rgb;
}
"
    } else {
        "vec3 look(vec3 c) { return c; }
"
    };
    let (out, k) = (if f.deep { "uvec4" } else { "vec4" }, if f.bt2020 { "0.2627, 0.6780, 0.0593" } else { "0.2126, 0.7152, 0.0722" });
    let head = format!(
        "#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D u_rgb;
uniform ivec2 u_size;
out {out} o;
{table}"
    );
    if let Some(p) = f.planes {
        let straight = if f.alpha { "c.a > 0.0 ? c.rgb / c.a : vec3(0.0)" } else { "c.rgb" };
        let alpha = if f.alpha { "clamp(texelFetch(u_rgb, ivec2(i % u_size.x, i / u_size.x), 0).a, 0.0, 1.0)" } else { "1.0" };
        let store = if p.bits > 8 { "uvec4(uint(v * TOP + 0.5), 0u, 0u, 1u)" } else { "vec4(floor(v * 255.0 + 0.5) / 255.0, 0.0, 0.0, 1.0)" };
        let ((x, y), top, unit) = (p.shared, (1u32 << p.bits) - 1, 1u32 << (p.bits - 8));
        return format!(
            "{head}const vec3 K = vec3({k});
const ivec2 S = ivec2({x}, {y});
const float TOP = {top}.0, UNIT = {unit}.0 / TOP;
vec3 src(ivec2 p) {{
  vec4 c = texelFetch(u_rgb, p, 0);
  return look(clamp({straight}, 0.0, 1.0));
}}
void main() {{
  ivec2 p = ivec2(gl_FragCoord.xy);
  float v;
  // The number of the sample behind the luma, and the samples of a chroma plane.
  int i = (p.y - u_size.y) * u_size.x + p.x, w = u_size.x / S.x, n = w * (u_size.y / S.y);
  if (p.y < u_size.y) {{
    v = (16.0 + 219.0 * dot(src(p), K)) * UNIT;
  }} else if (i < 2 * n) {{
    bool red = i >= n;
    if (red) i -= n;
    ivec2 q = ivec2(i % w, i / w) * S;
    vec3 c = vec3(0.0);
    for (int a = 0; a < S.x * S.y; a++) c += src(q + ivec2(a % S.x, a / S.x));
    c /= float(S.x * S.y);
    float y = dot(c, K);
    v = (128.0 + 112.0 * (red ? (c.r - y) / (1.0 - K.r) : (c.b - y) / (1.0 - K.b))) * UNIT;
  }} else {{
    i -= 2 * n;
    v = {alpha};
  }}
  o = {store};
}}
"
        );
    }
    if f.rgba {
        let straight = if f.alpha { "c.a = clamp(c.a, 0.0, 1.0); c.rgb = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);" } else { "c.a = 1.0;" };
        let store = if f.deep { "uvec4(clamp(c, 0.0, 1.0) * 65535.0 + 0.5)" } else { "c" };
        return format!(
            "{head}void main() {{
  vec4 c = texelFetch(u_rgb, ivec2(gl_FragCoord.xy), 0);
  {straight}
  c.rgb = look(c.rgb);
  o = {store};
}}
"
        );
    }
    let store = if f.deep { "uvec4(uint(v * 4.0 + 0.5) << 6u, 0u, 0u, 1u)" } else { "vec4(floor(v + 0.5) / 255.0, 0.0, 0.0, 1.0)" };
    format!(
        "{head}const vec3 K = vec3({k});
vec3 src(ivec2 p) {{ return look(clamp(texelFetch(u_rgb, clamp(p, ivec2(0), u_size - 1), 0).rgb, 0.0, 1.0)); }}
void main() {{
  ivec2 p = ivec2(gl_FragCoord.xy);
  float v;
  if (p.y < u_size.y) {{
    v = 16.0 + 219.0 * dot(src(p), K);
  }} else {{
    ivec2 q = ivec2(p.x & ~1, (p.y - u_size.y) * 2);
    vec3 c = 0.25 * (src(q) + src(q + ivec2(1, 0)) + src(q + ivec2(0, 1)) + src(q + ivec2(1, 1)));
    float y = dot(c, K);
    v = 128.0 + 112.0 * ((p.x & 1) == 0 ? (c.b - y) / (1.0 - K.b) : (c.r - y) / (1.0 - K.r));
  }}
  o = {store};
}}
"
    )
}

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
    let p = programs.get(cx, &if encode { finish(Form::default()) } else { to_rgb(false, &color, 0) }, None)?;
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
