// Shapes: paths with a fill or a stroke, blended and grouped as SVG elements are.
use crate::measure::join;
use crate::paint::rgba;
use crate::scene::{Blend, Cap, DrawScene, Ink, Join, Node, PathNode, Pen, Stop};
use crate::Refusal;
use skia_safe::{
    canvas::SaveLayerRec, dash_path_effect, gradient::{shaders, Colors, Gradient, Interpolation}, paint, path_utils, utils::parse_path, BlendMode, Canvas, ClipOp,
    Color4f, Matrix, Paint, Path, PathBuilder, PathFillType, Point, Rect, TileMode,
};

pub fn mode(b: Blend) -> BlendMode {
    match b {
        Blend::Normal => BlendMode::SrcOver,
        Blend::Multiply => BlendMode::Multiply,
        Blend::Screen => BlendMode::Screen,
        Blend::Overlay => BlendMode::Overlay,
        Blend::Darken => BlendMode::Darken,
        Blend::Lighten => BlendMode::Lighten,
        Blend::ColorDodge => BlendMode::ColorDodge,
        Blend::ColorBurn => BlendMode::ColorBurn,
        Blend::HardLight => BlendMode::HardLight,
        Blend::SoftLight => BlendMode::SoftLight,
        Blend::Difference => BlendMode::Difference,
        Blend::Exclusion => BlendMode::Exclusion,
        Blend::Hue => BlendMode::Hue,
        Blend::Saturation => BlendMode::Saturation,
        Blend::Color => BlendMode::Color,
        Blend::Luminosity => BlendMode::Luminosity,
        Blend::PlusLighter => BlendMode::Plus,
    }
}

fn path(d: &str, even_odd: bool) -> Result<Path, Refusal> {
    let mut p = parse_path::from_svg(d).ok_or_else(|| Refusal::new("invalid-request", "path data"))?;
    if !p.is_finite() {
        return Err(Refusal::new("invalid-request", "path data out of range"));
    }
    p.set_fill_type(if even_odd { PathFillType::EvenOdd } else { PathFillType::Winding });
    Ok(p)
}

fn gradient<'a>(colors: &'a [Color4f], at: &'a [f32]) -> Gradient<'a> {
    Gradient::new(Colors::new(colors, Some(at), TileMode::Clamp, None), Interpolation::default())
}

fn shade(p: &mut Paint, ink: &Ink) -> Result<(), Refusal> {
    let split = |stops: &[Stop]| -> (Vec<Color4f>, Vec<f32>) {
        let mut last = 0.0;
        // An offset before the one in front of it counts as that one (SVG).
        stops
            .iter()
            .map(|s| {
                last = s.offset.max(last);
                (rgba(&s.color), last)
            })
            .unzip()
    };
    // One stop, or a gradient of no length, is the last colour (SVG).
    let flat = |p: &mut Paint, stops: &[Stop]| {
        p.set_color4f(rgba(&stops[stops.len() - 1].color), None);
    };
    let shader = match ink {
        Ink::Solid { color } => {
            p.set_color4f(rgba(color), None);
            return Ok(());
        }
        Ink::Linear { start, end, stops } => {
            if start == end || stops.len() < 2 {
                flat(p, stops);
                return Ok(());
            }
            let (colors, at) = split(stops);
            let ends = (Point::new(start[0], start[1]), Point::new(end[0], end[1]));
            shaders::linear_gradient(ends, &gradient(&colors, &at), None)
        }
        Ink::Radial { center, radius, focal, stops } => {
            if *radius <= 0.0 || stops.len() < 2 {
                flat(p, stops);
                return Ok(());
            }
            let (colors, at) = split(stops);
            let (f, c) = (Point::new(focal[0], focal[1]), Point::new(center[0], center[1]));
            shaders::two_point_conical_gradient((f, 0.0), (c, *radius), &gradient(&colors, &at), None)
        }
    };
    p.set_shader(shader.ok_or_else(|| Refusal::new("invalid-request", "a gradient"))?);
    Ok(())
}

fn pen(p: &mut Paint, s: &Pen) {
    p.set_style(paint::Style::Stroke)
        .set_stroke_width(s.width)
        .set_stroke_miter(s.miter)
        .set_stroke_cap(match s.cap {
            Cap::Butt => paint::Cap::Butt,
            Cap::Round => paint::Cap::Round,
            Cap::Square => paint::Cap::Square,
        })
        .set_stroke_join(match s.join {
            Join::Miter => paint::Join::Miter,
            Join::Round => paint::Join::Round,
            Join::Bevel => paint::Join::Bevel,
        });
    if s.dash.iter().sum::<f32>() > 0.0 {
        // An odd list is walked twice (SVG).
        let twice = if s.dash.len() % 2 == 1 { 2 } else { 1 };
        p.set_path_effect(dash_path_effect::new(&s.dash.repeat(twice), s.dash_offset));
    }
}

/// The matrix, outline and paint of a node; `None` = it draws nothing.
fn prepared(n: &PathNode) -> Result<Option<(Matrix, Path, Paint)>, Refusal> {
    if n.opacity <= 0.0 || n.stroke.as_ref().is_some_and(|s| s.width <= 0.0) {
        return Ok(None);
    }
    let mut p = Paint::default();
    p.set_anti_alias(true);
    shade(&mut p, &n.paint)?;
    if let Some(s) = &n.stroke {
        pen(&mut p, s);
    }
    p.set_alpha_f(p.alpha_f() * n.opacity);
    let [a, b, c, d, e, f] = n.matrix;
    Ok(Some((Matrix::new_all(a, c, e, b, d, f, 0.0, 0.0, 1.0), path(&n.d, n.even_odd)?, p)))
}

fn nodes(canvas: &Canvas, list: &[Node]) -> Result<(), Refusal> {
    for n in list {
        match n {
            Node::Group { blend, opacity, nodes: inner } => {
                let mut p = Paint::default();
                p.set_blend_mode(mode(*blend)).set_alpha_f(*opacity);
                canvas.save_layer(&SaveLayerRec::default().paint(&p));
                nodes(canvas, inner)?;
                canvas.restore();
            }
            Node::Path(n) => {
                let Some((m, d, mut p)) = prepared(n)? else { continue };
                p.set_blend_mode(mode(n.blend));
                canvas.save();
                canvas.concat(&m);
                if let Some(c) = &n.clip {
                    canvas.clip_path(&path(c, n.even_odd)?, None, true);
                }
                if let Some(c) = &n.cut {
                    canvas.clip_path(&path(c, n.even_odd)?, ClipOp::Difference, true);
                }
                canvas.draw_path(&d, &p);
                canvas.restore();
            }
        }
    }
    Ok(())
}

pub fn draw(canvas: &Canvas, scene: &DrawScene) -> Result<(), Refusal> {
    nodes(canvas, &scene.nodes)
}

/// Everything the shapes paint.
pub fn ink(scene: &DrawScene) -> Result<Option<Rect>, Refusal> {
    fn add(out: &mut Option<Rect>, list: &[Node]) -> Result<(), Refusal> {
        for n in list {
            match n {
                Node::Group { nodes, .. } => add(out, nodes)?,
                Node::Path(n) => {
                    let Some((m, d, p)) = prepared(n)? else { continue };
                    let mut bounds = if n.stroke.is_some() {
                        let mut line = PathBuilder::new();
                        path_utils::fill_path_with_paint(&d, &p, &mut line, None, None);
                        line.detach().compute_tight_bounds()
                    } else {
                        d.compute_tight_bounds()
                    };
                    if let Some(c) = &n.clip {
                        if !bounds.intersect(path(c, n.even_odd)?.compute_tight_bounds()) {
                            continue;
                        }
                    }
                    join(out, m.map_rect(bounds).0);
                }
            }
        }
        Ok(())
    }
    let mut out = None;
    add(&mut out, &scene.nodes)?;
    Ok(out)
}
