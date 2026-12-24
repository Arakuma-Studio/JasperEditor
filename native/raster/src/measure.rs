// Sizes without pixels: what a scene covers, its lines, and where each asked piece of text lies.
use crate::layout::{layout, GlyphRun, Line, Metrics};
use crate::paint::{self, stroke_extent, MITER};
use crate::scene::{Scene, Style, TextScene};
use crate::{caps, draw, svg, units, Refusal};
use serde::{Deserialize, Serialize};
use skia_safe::Rect;
use std::{cell::RefCell, collections::{BTreeSet, HashMap}};

#[derive(Deserialize)]
pub struct Item {
    pub scene: Scene,
    /// Text pieces per block, UTF-16 `[from, to]`: ask for their cells.
    #[serde(default)]
    pub pieces: Vec<Vec<[usize; 2]>>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Measured {
    /// Everything the scene paints lies in `[x, y, width, height]`; null = it paints nothing.
    pub ink: Option<[f32; 4]>,
    /// The text's own size: its longest line and the height of its lines.
    pub width: f32,
    pub height: f32,
    /// Per line `[block, x, width, top, baseline, height]`.
    pub lines: Vec<[f32; 6]>,
    /// Per piece `[x, width, baseline, line, ink left, ink top, ink right, ink bottom]` (the ink of its fill, in
    /// the same space as `x`; equal edges = no ink); null = not laid out.
    pub cells: Vec<Option<[f32; 8]>>,
    /// Per style `[ascent, descent]`.
    pub metrics: Vec<[f32; 2]>,
    /// Fonts of this computer that stand in for missing letters; the scene has to name them to be drawn.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    pub installed: BTreeSet<String>,
}

pub fn measure(item: &Item) -> Result<Measured, Refusal> {
    item.scene.check()?;
    match &item.scene {
        Scene::Text(t) => text(t, &item.pieces),
        Scene::Units(u) => {
            let (ink, installed) = units::ink(u)?;
            Ok(Measured { ink: ink.map(list), installed, ..Default::default() })
        }
        Scene::Svg(s) => {
            svg::read(s)?.fit(s)?;
            let ink = Some([0.0, 0.0, s.width, s.height]);
            Ok(Measured { ink, width: s.width, height: s.height, ..Default::default() })
        }
        Scene::Draw(d) => Ok(Measured { ink: draw::ink(d)?.map(list), ..Default::default() }),
    }
}

fn list(r: Rect) -> [f32; 4] {
    [r.left, r.top, r.width(), r.height()]
}

pub fn join(a: &mut Option<Rect>, b: Rect) {
    if b.is_finite() && !b.is_empty() {
        *a = Some(a.map_or(b, |r| Rect::join2(r, b)));
    }
}

/// What a style adds around the outline of a glyph, as `(stroke reach of a pass, offset and blur of the shadow)`.
/// The outline is stroked for real: a miter reaches much further than the stroke is wide, but only where a corner is.
pub fn glyph_ink(font: &skia_safe::Font, glyph: u16, s: &Style) -> Option<(Rect, Rect)> {
    type Key = (u32, u32, u16, u32, u32);
    thread_local! { static CACHE: RefCell<HashMap<Key, Option<(Rect, Rect)>>> = RefCell::default(); }
    let reach = stroke_extent(s) * 2.0 + s.embolden;
    let grown = s.shadow.map_or(reach, |h| reach + 2.0 * h.spread);
    let key = (font.typeface().unique_id(), font.size().to_bits(), glyph, reach.to_bits(), grown.to_bits());
    CACHE.with(|c| {
        if let Some(r) = c.borrow().get(&key) {
            return *r;
        }
        let found = outline(font, glyph, reach, grown);
        let mut c = c.borrow_mut();
        if c.len() > 20_000 {
            c.clear();
        }
        c.insert(key, found);
        found
    })
}

fn outline(font: &skia_safe::Font, glyph: u16, reach: f32, grown: f32) -> Option<(Rect, Rect)> {
    let Some(path) = font.get_path(glyph) else {
        // A picture glyph (emoji): it is drawn, never stroked.
        let mut b = [Rect::default()];
        font.get_bounds(&[glyph], &mut b, None);
        return (!b[0].is_empty()).then_some((b[0], b[0]));
    };
    let base = path.compute_tight_bounds();
    if base.is_empty() {
        return None;
    }
    let stroked = |w: f32| {
        if w <= 0.0 {
            return base;
        }
        let mut p = paint::stroke_paint(&[1.0; 4], w);
        p.set_stroke_miter(MITER);
        let mut out = skia_safe::PathBuilder::new();
        skia_safe::path_utils::fill_path_with_paint(&path, &p, &mut out, None, None);
        Rect::join2(base, out.detach().compute_tight_bounds())
    };
    Some((stroked(reach), stroked(grown)))
}

/// Adds the ink of glyphs at `pos` (already in layer space) to `ink`.
pub fn add_run(ink: &mut Option<Rect>, r: &GlyphRun, s: &Style) {
    for (g, q) in r.glyphs.iter().zip(&r.pos) {
        if let Some((body, silhouette)) = glyph_ink(&r.font, *g, s) {
            let at = |b: Rect| {
                let lean = s.slant.abs() * b.height().max(b.bottom.abs()).max(b.top.abs());
                b.with_offset((q.x, q.y - s.rise)).with_outset((lean, 0.0))
            };
            join(ink, at(body));
            if let Some(h) = s.shadow.filter(|h| h.color[3] > 0.0) {
                // Three box filters reach 3 x their half-width: a little more than 3 sigma.
                let far = 3.1 * h.sigma + if h.sigma > 0.0 { 2.0 } else { 0.0 };
                join(ink, at(silhouette).with_offset((h.dx, h.dy)).with_outset((far, far)));
            }
        }
    }
}

fn text(t: &TextScene, pieces: &[Vec<[usize; 2]>]) -> Result<Measured, Refusal> {
    let pieces: Vec<Vec<std::ops::Range<usize>>> =
        pieces.iter().map(|b| b.iter().map(|p| p[0]..p[1].max(p[0])).collect()).collect();
    if pieces.iter().any(|b| b.windows(2).any(|w| w[1].start < w[0].start)) {
        return Err(Refusal::new("invalid-request", "text pieces out of order"));
    }
    let asked = t.styles.len();
    let t = &*caps::resolve(t)?;
    let lay = layout(t, &pieces)?;
    let mut ink = None;
    if let Some(b) = &t.background {
        join(&mut ink, Rect::from_xywh(b.rect[0], b.rect[1], b.rect[2], b.rect[3]));
    }
    for l in &lay.lines {
        if let Some(b) = &t.blocks[l.block].line_box {
            let m = lay.metrics[t.blocks[l.block].style];
            join(&mut ink, Rect::new(l.x, l.baseline - m.ascent - b.pad_y, l.x + l.width, l.baseline + m.descent + b.pad_y));
        }
    }
    for r in &lay.runs {
        add_run(&mut ink, r, &t.styles[r.style]);
    }
    let cells = lay
        .cells
        .iter()
        .map(|c| c.as_ref().map(|c| [c.x, c.width, c.baseline, c.line as f32, c.ink.left, c.ink.top, c.ink.right, c.ink.bottom]))
        .collect();
    Ok(Measured {
        ink: ink.map(list),
        width: lay.width,
        height: lay.height,
        lines: lay.lines.iter().map(row).collect(),
        cells,
        metrics: lay.metrics.iter().take(asked).map(|m: &Metrics| [m.ascent, m.descent]).collect(),
        installed: lay.installed,
    })
}

fn row(l: &Line) -> [f32; 6] {
    [l.block as f32, l.x, l.width, l.top, l.baseline, l.height]
}
