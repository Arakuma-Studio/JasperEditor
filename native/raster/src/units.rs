// Animated text: characters, words or lines that move, turn, fade and blur on their own. The caller has laid the text out
// (`measure`) and evaluated the animation; here every piece is shaped alone and painted through its unit's matrix.
use crate::layout::{needs_system, style_fonts, text_style, GlyphRun, StyleFonts};
use crate::paint::{self, Parts, Pass, Plan};
use crate::picture::{is_tinted, run};
use crate::draw::mode;
use crate::scene::{Blend, Order, Piece, Style, Unit, UnitsScene};
use crate::{caps, fonts, layout, measure, Refusal};
use skia_safe::{
    canvas::SaveLayerRec,
    image_filters,
    textlayout::{ParagraphBuilder, ParagraphStyle, TextAlign, TextDirection},
    Canvas, Matrix, Paint, Point, Rect,
};
use std::collections::{BTreeSet, HashMap};

/// A unit ready to paint.
struct Set<'a> {
    unit: &'a Unit,
    runs: Vec<GlyphRun>,
    plan: Plan,
    /// What it paints before its matrix, without shadows.
    ink: Option<Rect>,
    tinted: bool,
}

struct Shaped {
    runs: Vec<GlyphRun>,
    installed: BTreeSet<String>,
}

fn shape(p: &Piece, s: &Style, f: &StyleFonts) -> Result<Shaped, Refusal> {
    layout::refuse_text(&p.text)?;
    let system = needs_system(&p.text, &f.faces);
    let mut ps = ParagraphStyle::new();
    ps.turn_hinting_off();
    ps.set_apply_rounding_hack(false);
    ps.set_letter_spacing_by_css_spec(true);
    ps.set_fake_missing_font_styles(false);
    ps.set_text_direction(if p.rtl { TextDirection::RTL } else { TextDirection::LTR });
    ps.set_text_align(TextAlign::Left);
    // Small capitals: parts of the piece in two sizes, or one with a feature.
    let parts: Vec<(String, Style)> = match s.caps.map(|c| caps::drawn(&p.text, s, c, &f.faces)).transpose()? {
        None => vec![(p.text.clone(), s.clone())],
        Some(caps::Drawn::Features(s)) => vec![(p.text.clone(), s)],
        Some(caps::Drawn::Parts { text, parts }) => {
            let units: Vec<u16> = text.encode_utf16().collect();
            parts.into_iter().map(|(r, part)| (String::from_utf16_lossy(&units[r]), caps::style(s, part))).collect()
        }
    };
    ps.set_text_style(&text_style(s, &f.faces));
    let mut b = ParagraphBuilder::new(&ps, fonts::collection(&f.faces, system));
    for (text, s) in &parts {
        b.push_style(&text_style(s, &f.faces)).add_text(text).pop();
    }
    let mut par = b.build();
    par.layout(1.0e6);
    let mut runs = Vec::new();
    par.visit(|_, info| {
        let Some(i) = info else { return };
        let mut font = i.font().clone();
        layout::dress(&mut font);
        let o = i.origin();
        runs.push(GlyphRun {
            font,
            glyphs: i.glyphs().to_vec(),
            pos: i.positions().iter().map(|q| Point::new(q.x + o.x, q.y)).collect(),
            style: p.style,
            line: 0,
        });
    });
    // The paragraph may start its line elsewhere: a piece starts at its own left end.
    let left = runs.iter().filter_map(|r| r.pos.first()).fold(f32::MAX, |m, q| m.min(q.x));
    runs.iter_mut().flat_map(|r| &mut r.pos).for_each(|q| q.x -= left);
    let mut installed = BTreeSet::new();
    runs.iter().for_each(|r| fonts::note(&mut installed, r, &f.faces));
    Ok(Shaped { runs, installed })
}

fn prepare(scene: &UnitsScene) -> Result<(Vec<Set<'_>>, BTreeSet<String>), Refusal> {
    let faces: Vec<StyleFonts> = scene.styles.iter().map(|s| style_fonts(&scene.fonts, s)).collect::<Result<_, _>>()?;
    let mut shaped: HashMap<(usize, &str, bool), Shaped> = HashMap::new();
    let mut installed = BTreeSet::new();
    let mut out = Vec::with_capacity(scene.units.len());
    for unit in &scene.units {
        let mut runs = Vec::new();
        for p in &unit.pieces {
            let key = (p.style, p.text.as_str(), p.rtl);
            if !shaped.contains_key(&key) {
                shaped.insert(key, shape(p, &scene.styles[p.style], &faces[p.style])?);
            }
            let s = &shaped[&key];
            installed.extend(s.installed.iter().cloned());
            runs.extend(s.runs.iter().map(|r| GlyphRun {
                font: r.font.clone(),
                glyphs: r.glyphs.clone(),
                pos: r.pos.iter().map(|q| Point::new(q.x + p.x, q.y + p.y)).collect(),
                style: r.style,
                line: 0,
            }));
        }
        let mut used: Vec<usize> = unit.pieces.iter().map(|p| p.style).collect();
        used.sort_unstable();
        used.dedup();
        let plan = paint::plan(used.iter().map(|i| &scene.styles[*i]));
        let mut ink = None;
        for r in &runs {
            measure::add_run(&mut ink, r, &Style { shadow: None, ..scene.styles[r.style].clone() });
        }
        let tinted = is_tinted(&runs);
        out.push(Set { unit, runs, plan, ink, tinted });
    }
    Ok((out, installed))
}

fn matrix(m: &[f32; 9]) -> Matrix {
    Matrix::new_all(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8])
}

/// Runs `inner` where the unit is: clipped, faded, blurred and moved as one.
fn placed(canvas: &Canvas, u: &Unit, blend: Blend, bounds: Option<Rect>, inner: impl FnOnce(&Canvas)) {
    if u.opacity <= 0.0 {
        return;
    }
    let count = canvas.save();
    if let Some(c) = &u.clip {
        canvas.clip_rect(Rect::from_xywh(c[0], c[1], c[2], c[3]), None, true);
    }
    let m = matrix(&u.matrix);
    let blurred = u.blur[0] > 0.0 || u.blur[1] > 0.0;
    if blurred || u.opacity < 1.0 || blend != Blend::Normal {
        let mut p = Paint::default();
        p.set_alpha_f(u.opacity);
        p.set_blend_mode(mode(blend));
        if blurred {
            p.set_image_filter(image_filters::blur((u.blur[0], u.blur[1]), None, None, None));
        }
        // Perspective can send a corner to infinity: then the whole picture is the layer.
        let area = bounds.map(|b| m.map_rect(b).0.with_outset((2.0, 2.0))).filter(|r| r.is_finite() && !m.has_perspective());
        let rec = SaveLayerRec::default().paint(&p);
        match &area {
            Some(r) => canvas.save_layer(&rec.bounds(r)),
            None => canvas.save_layer(&rec),
        };
    }
    canvas.concat(&m);
    inner(canvas);
    canvas.restore_to_count(count);
}

/// The installed fonts it needed.
pub fn draw(canvas: &Canvas, scene: &UnitsScene) -> Result<BTreeSet<String>, Refusal> {
    let (sets, installed) = prepare(scene)?;
    if let Some(b) = &scene.background {
        paint::background(canvas, b);
    }
    // Characters blend with each other, not with what is behind the text.
    let alone = (scene.blend != Blend::Normal).then(|| canvas.save_layer(&SaveLayerRec::default()));
    let glyphs = |c: &Canvas, set: &Set, pass: Pass| {
        for r in &set.runs {
            for p in paint::paints(&scene.styles[r.style], pass) {
                run(c, r, &scene.styles[r.style], &p);
            }
        }
    };
    if scene.order == Order::Apart {
        for set in &sets {
            // A shadow reaches past the ink: without bounds the layer simply covers the picture.
            let bounds = set.ink.filter(|_| set.plan.shadows.is_empty());
            placed(canvas, set.unit, scene.blend, bounds, |c| {
                for h in &set.plan.shadows {
                    paint::shadow(c, h, set.tinted, &|c| glyphs(c, set, Pass::Shadow(*h)));
                }
                paint::body(c, &set.plan, Parts::All, &|pass| glyphs(c, set, pass));
            });
        }
    } else {
        let mut shadows = Vec::new();
        for h in sets.iter().flat_map(|s| &s.plan.shadows) {
            if !shadows.contains(h) {
                shadows.push(*h);
            }
        }
        let tinted = sets.iter().any(|s| s.tinted);
        for h in &shadows {
            paint::shadow(canvas, h, tinted, &|c| {
                for set in &sets {
                    placed(c, set.unit, Blend::Normal, None, |c| glyphs(c, set, Pass::Shadow(*h)));
                }
            });
        }
        let parts = |parts: Parts| {
            for set in &sets {
                paint::each_pass(&set.plan, parts, &mut |step| {
                    placed(canvas, set.unit, scene.blend, set.ink, |c| paint::step(c, &set.plan, step, &|pass| glyphs(c, set, pass)))
                });
            }
        };
        match scene.order {
            Order::FillsOverStrokes => {
                parts(Parts::Strokes { under_fills: true });
                parts(Parts::Fills);
            }
            Order::StrokesOverFills => {
                parts(Parts::Fills);
                parts(Parts::Strokes { under_fills: false });
            }
            _ => parts(Parts::All),
        }
    }
    if let Some(n) = alone {
        canvas.restore_to_count(n);
    }
    for b in &scene.boxes {
        paint::background(canvas, b);
    }
    Ok(installed)
}

/// Everything the scene paints, and the installed fonts it needs.
pub fn ink(scene: &UnitsScene) -> Result<(Option<Rect>, BTreeSet<String>), Refusal> {
    let (sets, installed) = prepare(scene)?;
    let mut out = None;
    for b in scene.boxes.iter().chain(&scene.background) {
        measure::join(&mut out, Rect::from_xywh(b.rect[0], b.rect[1], b.rect[2], b.rect[3]));
    }
    for set in sets.iter().filter(|s| s.unit.opacity > 0.0) {
        let m = matrix(&set.unit.matrix);
        let (bx, by) = (3.1 * set.unit.blur[0], 3.1 * set.unit.blur[1]);
        let mut part: Option<Rect> = None;
        // The shadow of a unit painted apart moves with it; the others are cast after the move.
        let apart = scene.order == Order::Apart;
        let mut own = None;
        for r in &set.runs {
            let s = &scene.styles[r.style];
            if apart {
                measure::add_run(&mut own, r, s);
                continue;
            }
            measure::add_run(&mut own, r, &Style { shadow: None, ..s.clone() });
            if let Some(h) = s.shadow {
                let mut cast = None;
                // The silhouette alone, blurred and offset after the matrix.
                measure::add_run(&mut cast, r, &Style { shadow: Some(crate::scene::Shadow { dx: 0.0, dy: 0.0, sigma: 0.0, ..h }), ..s.clone() });
                if let Some(c) = cast {
                    let far = 3.1 * h.sigma + 2.0;
                    measure::join(&mut part, mapped(&m, c)?.with_offset((h.dx, h.dy)).with_outset((far + bx, far + by)));
                }
            }
        }
        if let Some(o) = own {
            measure::join(&mut part, mapped(&m, o)?.with_outset((bx, by)));
        }
        if let Some(mut p) = part {
            if let Some(c) = &set.unit.clip {
                if !p.intersect(Rect::from_xywh(c[0], c[1], c[2], c[3])) {
                    continue;
                }
            }
            measure::join(&mut out, p);
        }
    }
    Ok((out, installed))
}

/// Bounds after a matrix; text that perspective carries behind the viewer has none.
fn mapped(m: &Matrix, r: Rect) -> Result<Rect, Refusal> {
    if m.has_perspective() {
        let row = [m.persp_x(), m.persp_y(), m[8]];
        let behind = r.to_quad(None).iter().any(|q| row[0] * q.x + row[1] * q.y + row[2] <= 1e-3);
        if behind {
            return Err(Refusal::new("behind-camera", "a character turns past the camera"));
        }
    }
    Ok(m.map_rect(r).0)
}
