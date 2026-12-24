// One picture: a rectangle of the layer at a scale, premultiplied RGBA8, row 0 on top.
use crate::layout::{dress, layout, GlyphRun, Layout};
use crate::paint::{self, Parts, Pass};
use crate::scene::{Scene, Style, TextScene, MAX_PIXELS, MAX_SIDE};
use crate::{draw, svg, units, Refusal};
use serde::Deserialize;
use skia_safe::{
    surfaces, AlphaType, Canvas, ColorType, ImageInfo, PixelGeometry, RRect, Rect, SurfaceProps, SurfacePropsFlags,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Picture {
    pub width: u32,
    pub height: u32,
    /// Top-left of the picture in layer pixels.
    pub x: f32,
    pub y: f32,
    /// Picture pixels per layer pixel.
    pub scale: f32,
    pub scene: Scene,
}

pub struct Drawn {
    pub pixels: Vec<u8>,
    /// An installed font of this computer was needed: the pixels may differ elsewhere.
    pub system_fonts: bool,
}

/// The gamma and contrast Chrome gives text on Linux; fixed here so that no desktop setting changes a picture.
pub fn props() -> SurfaceProps {
    SurfaceProps::new_with_text_properties(SurfacePropsFlags::empty(), PixelGeometry::Unknown, 0.2, 1.2)
}

pub fn draw(p: &Picture) -> Result<Drawn, Refusal> {
    let mut pixels = vec![0u8; check(p)?];
    p.scene.check()?;
    let info = ImageInfo::new((p.width as i32, p.height as i32), ColorType::RGBA8888, AlphaType::Premul, None);
    let system_fonts = {
        let props = props();
        let mut surface = surfaces::wrap_pixels(&info, &mut pixels, None, Some(&props))
            .ok_or_else(|| Refusal::new("out-of-memory", "no surface for the picture"))?;
        let canvas = surface.canvas();
        canvas.scale((p.scale, p.scale));
        canvas.translate((-p.x, -p.y));
        match &p.scene {
            Scene::Text(t) => text(canvas, t)?,
            Scene::Units(u) => units::draw(canvas, u)?,
            Scene::Draw(d) => {
                draw::draw(canvas, d)?;
                false
            }
            Scene::Svg(s) => {
                svg::draw(canvas, s, p)?;
                false
            }
        }
    };
    Ok(Drawn { pixels, system_fonts })
}

fn check(p: &Picture) -> Result<usize, Refusal> {
    if p.width == 0 || p.height == 0 || p.width > MAX_SIDE || p.height > MAX_SIDE {
        return Err(Refusal::new("picture-size", format!("{} x {} pixels", p.width, p.height)));
    }
    let n = p.width as u64 * p.height as u64;
    if n > MAX_PIXELS {
        return Err(Refusal::new("picture-size", format!("{} x {} pixels", p.width, p.height)));
    }
    if !(p.scale.is_finite() && p.scale > 0.0 && p.scale <= 64.0 && p.x.abs() < 1.0e6 && p.y.abs() < 1.0e6) {
        return Err(Refusal::new("invalid-request", "the picture's place or scale"));
    }
    Ok(n as usize * 4)
}

/// A glyph with colours of its own (emoji): a shadow keeps them.
pub fn is_tinted(runs: &[GlyphRun]) -> bool {
    let has = |t: &skia_safe::Typeface, tag: &[u8; 4]| t.get_table_size(u32::from_be_bytes(*tag)).is_some();
    let mut last = None;
    runs.iter().any(|r| {
        let t = r.font.typeface();
        if last == Some(t.unique_id()) {
            return false;
        }
        last = Some(t.unique_id());
        [b"CBDT", b"COLR", b"sbix", b"SVG "].iter().any(|tag| has(&t, tag))
    })
}

fn text(canvas: &Canvas, t: &TextScene) -> Result<bool, Refusal> {
    let lay = layout(t, &[])?;
    if let Some(b) = &t.background {
        paint::background(canvas, b);
    }
    line_boxes(canvas, t, &lay);
    // Only what is drawn decides how it is painted: an unused run style must not force the slow path.
    let mut used: Vec<usize> = lay.runs.iter().map(|r| r.style).collect();
    used.sort_unstable();
    used.dedup();
    let styles: &[Style] = &t.styles;
    let plan = paint::plan(used.iter().map(|i| &styles[*i]));
    let draw = |c: &Canvas, pass: Pass| {
        for r in &lay.runs {
            for p in paint::paints(&styles[r.style], pass) {
                run(c, r, &styles[r.style], &p);
            }
        }
    };
    if !plan.shadows.is_empty() {
        let tinted = is_tinted(&lay.runs);
        for h in &plan.shadows {
            paint::shadow(canvas, h, tinted, &|c| draw(c, Pass::Shadow(*h)));
        }
    }
    paint::body(canvas, &plan, Parts::All, &|pass| draw(canvas, pass));
    Ok(lay.system_fonts)
}

/// Paints a run of glyphs with `p`.
pub fn run(canvas: &Canvas, r: &GlyphRun, s: &Style, p: &skia_safe::Paint) {
    let mut font = r.font.clone();
    dress(&mut font);
    if s.slant != 0.0 {
        font.set_skew_x(-s.slant);
    }
    canvas.draw_glyphs_at(&r.glyphs, &r.pos[..], (0.0, -s.rise), &font, p);
}

fn line_boxes(canvas: &Canvas, t: &TextScene, lay: &Layout) {
    for l in &lay.lines {
        let block = &t.blocks[l.block];
        let Some(b) = &block.line_box else { continue };
        let m = lay.metrics[block.style];
        let r = Rect::new(l.x, l.baseline - m.ascent - b.pad_y, l.x + l.width, l.baseline + m.descent + b.pad_y);
        let p = paint::fill_paint(&b.color);
        if b.radius > 0.0 {
            canvas.draw_rrect(RRect::new_rect_xy(r, b.radius, b.radius), &p);
        } else {
            canvas.draw_rect(r, &p);
        }
    }
}
