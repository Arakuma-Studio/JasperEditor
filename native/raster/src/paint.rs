// How glyphs are painted: background, shadows, strokes and fill, the way `packages/compositions/src/layers/text/paint.tsx`
// describes them (each stroke covers only its own side of the outline).
use crate::blur;
use crate::scene::{BoxFill, Rgba, Shadow, StrokePosition, Style};
use skia_safe::{
    canvas::SaveLayerRec, paint, BlendMode, Canvas, Color4f, Matrix, Paint, RRect, Rect,
};

/// Text strokes are drawn with miter joins up to this ratio, like `-webkit-text-stroke`.
pub const MITER: f32 = 4.0;

/// Colours arrive as 0…1 and go through 8 bits, as CSS colours do; alpha stays exact.
pub fn rgba(c: &Rgba) -> Color4f {
    let b = |v: f32| (v.clamp(0.0, 1.0) * 255.0).round() / 255.0;
    Color4f::new(b(c[0]), b(c[1]), b(c[2]), c[3].clamp(0.0, 1.0))
}

pub fn fill_paint(c: &Rgba) -> Paint {
    let mut p = Paint::new(rgba(c), None);
    p.set_anti_alias(true);
    p
}

pub fn stroke_paint(c: &Rgba, width: f32) -> Paint {
    let mut p = fill_paint(c);
    p.set_style(paint::Style::Stroke).set_stroke_width(width).set_stroke_miter(MITER);
    p
}

pub fn background(canvas: &Canvas, b: &BoxFill) {
    let r = Rect::from_xywh(b.rect[0], b.rect[1], b.rect[2].max(0.0), b.rect[3].max(0.0));
    if b.radius > 0.0 {
        canvas.draw_rrect(RRect::new_rect_xy(r, b.radius, b.radius), &fill_paint(&b.color));
    } else {
        canvas.draw_rect(r, &fill_paint(&b.color));
    }
}

/// How far the strokes of a style reach outside the outline (without miters).
pub fn stroke_extent(s: &Style) -> f32 {
    let reach = s.strokes.iter().map(|k| match k.position {
        StrokePosition::Outside => k.width,
        StrokePosition::Center => k.width / 2.0,
        StrokePosition::Inside => 0.0,
    });
    reach.fold(0.0, f32::max)
}

/// What one pass over the glyphs paints.
#[derive(Clone, Copy)]
pub enum Pass {
    Fill,
    /// White glyphs: the coverage strokes are cut with.
    Mask,
    /// The strokes in one slot at one position.
    Band(u32, StrokePosition),
    /// The grown outline in the opaque colour of this shadow.
    Shadow(Shadow),
}

/// The paints of a style in a pass, bottom first.
pub fn paints(s: &Style, pass: Pass) -> Vec<Paint> {
    let bold = s.embolden;
    let with_bold = |c: &Rgba| {
        let mut v = vec![fill_paint(c)];
        if bold > 0.0 {
            v.push(stroke_paint(c, bold));
        }
        v
    };
    match pass {
        Pass::Fill => with_bold(&s.fill),
        Pass::Mask => with_bold(&[1.0; 4]),
        Pass::Band(slot, position) => {
            let Some(k) = s.strokes.iter().find(|k| k.slot == slot && k.position == position && k.width > 0.0) else {
                return vec![];
            };
            let w = match position {
                StrokePosition::Center => k.width + bold,
                StrokePosition::Outside => 2.0 * k.width + bold,
                StrokePosition::Inside => 2.0 * k.width - bold,
            };
            if w > 0.0 { vec![stroke_paint(&k.color, w)] } else { vec![] }
        }
        Pass::Shadow(h) => {
            if s.shadow != Some(h) {
                return vec![];
            }
            let c = [h.color[0], h.color[1], h.color[2], 1.0];
            let w = 2.0 * (stroke_extent(s) + h.spread) + bold;
            let mut v = vec![fill_paint(&c)];
            if w > 0.0 {
                v.push(stroke_paint(&c, w));
            }
            v
        }
    }
}

/// The passes a set of styles needs.
pub struct Plan {
    pub shadows: Vec<Shadow>,
    /// Bottom first.
    pub bands: Vec<(u32, StrokePosition)>,
    /// Strokes must be cut at the outline; else outside strokes may simply lie under the opaque fill.
    pub cut: bool,
}

pub fn plan<'a>(styles: impl Iterator<Item = &'a Style>) -> Plan {
    let mut out = Plan { shadows: vec![], bands: vec![], cut: false };
    let mut translucent = false;
    for s in styles {
        translucent |= s.fill[3] < 1.0;
        if let Some(h) = s.shadow.filter(|h| h.color[3] > 0.0) {
            if !out.shadows.contains(&h) {
                out.shadows.push(h);
            }
        }
        for k in s.strokes.iter().filter(|k| k.width > 0.0) {
            if !out.bands.contains(&(k.slot, k.position)) {
                out.bands.push((k.slot, k.position));
            }
        }
    }
    let rank = |p: StrokePosition| match p {
        StrokePosition::Center => 0,
        StrokePosition::Inside => 1,
        StrokePosition::Outside => 2,
    };
    out.bands.sort_by_key(|b| (std::cmp::Reverse(b.0), rank(b.1)));
    let slots = |p: StrokePosition| out.bands.iter().filter(move |b| b.1 == p).map(|b| b.0);
    let outside_low = slots(StrokePosition::Outside).min();
    let centre_high = slots(StrokePosition::Center).max();
    out.cut = slots(StrokePosition::Inside).next().is_some()
        || (outside_low.is_some() && translucent)
        || matches!((centre_high, outside_low), (Some(c), Some(o)) if c > o);
    out
}

/// Runs `inner` in a layer that is blended onto the canvas with `mode`.
fn layer(canvas: &Canvas, mode: BlendMode, inner: impl FnOnce()) {
    let mut p = Paint::default();
    p.set_blend_mode(mode);
    canvas.save_layer(&SaveLayerRec::default().paint(&p));
    inner();
    canvas.restore();
}

#[derive(Clone, Copy, PartialEq)]
pub enum Parts {
    All,
    Fills,
    Strokes { under_fills: bool },
}

/// One thing painted over the last: a plain pass, or strokes and fill cut at the outline.
#[derive(Clone, Copy)]
pub enum Step {
    Plain(Pass),
    Cut { with_fill: bool },
}

/// The steps that paint `parts` of a plan, bottom first.
pub fn each_pass(plan: &Plan, parts: Parts, then: &mut dyn FnMut(Step)) {
    let is = |want: StrokePosition| plan.bands.iter().filter(move |b| b.1 == want).map(|b| Step::Plain(Pass::Band(b.0, b.1)));
    let fill = Step::Plain(Pass::Fill);
    if parts == Parts::Fills || (plan.bands.is_empty() && parts == Parts::All) {
        return then(fill);
    }
    if plan.bands.is_empty() {
        return;
    }
    let over_fills = parts == Parts::Strokes { under_fills: false };
    if plan.cut || (over_fills && plan.bands.iter().any(|b| b.1 != StrokePosition::Center)) {
        return then(Step::Cut { with_fill: parts == Parts::All });
    }
    if parts == Parts::All {
        is(StrokePosition::Outside).for_each(&mut *then);
        then(fill);
        is(StrokePosition::Center).for_each(then);
    } else {
        plan.bands.iter().for_each(|b| then(Step::Plain(Pass::Band(b.0, b.1))));
    }
}

/// Paints one step; `glyphs` draws every glyph for one pass.
pub fn step(canvas: &Canvas, plan: &Plan, step: Step, glyphs: &dyn Fn(Pass)) {
    let with_fill = match step {
        Step::Plain(pass) => return glyphs(pass),
        Step::Cut { with_fill } => with_fill,
    };
    // (inner ∩ glyph) + fill × (1 − α(inner)) + (outer − glyph): the glyph's coverage splits the edge pixels.
    let bands = |not: StrokePosition| {
        for &(slot, position) in plan.bands.iter().filter(|b| b.1 != not) {
            glyphs(Pass::Band(slot, position));
        }
    };
    let inner = || bands(StrokePosition::Outside);
    let has_inner = plan.bands.iter().any(|b| b.1 != StrokePosition::Outside);
    layer(canvas, BlendMode::SrcOver, || {
        if has_inner {
            layer(canvas, BlendMode::Plus, || {
                inner();
                layer(canvas, BlendMode::DstIn, || glyphs(Pass::Mask));
            });
        }
        if with_fill {
            layer(canvas, BlendMode::Plus, || {
                glyphs(Pass::Fill);
                if has_inner {
                    layer(canvas, BlendMode::DstOut, inner);
                }
            });
        }
        layer(canvas, BlendMode::Plus, || {
            bands(StrokePosition::Inside);
            layer(canvas, BlendMode::DstOut, || glyphs(Pass::Mask));
        });
    });
}

/// Strokes and fill of `plan` over each other.
pub fn body(canvas: &Canvas, plan: &Plan, parts: Parts, glyphs: &dyn Fn(Pass)) {
    each_pass(plan, parts, &mut |s| step(canvas, plan, s, glyphs));
}

/// The shadow of what `silhouette` draws in the shadow's opaque colour. `tinted`: a glyph has colours of its own (emoji).
pub fn shadow(canvas: &Canvas, h: &Shadow, tinted: bool, silhouette: &dyn Fn(&Canvas)) {
    let m: Matrix = canvas.local_to_device_as_3x3();
    if !tinted && h.sigma > 0.0 && m.is_scale_translate() && (m.scale_x() - m.scale_y()).abs() < 1e-6 && m.scale_x() > 0.0 {
        return blur::shadow(canvas, h, rgba(&h.color), silhouette);
    }
    let mut p = Paint::default();
    p.set_alpha_f(h.color[3].clamp(0.0, 1.0));
    if h.sigma > 0.0 {
        p.set_image_filter(skia_safe::image_filters::blur((h.sigma, h.sigma), None, None, None));
    }
    canvas.save();
    canvas.translate((h.dx, h.dy));
    canvas.save_layer(&SaveLayerRec::default().paint(&p));
    silhouette(canvas);
    canvas.restore();
    canvas.restore();
}
