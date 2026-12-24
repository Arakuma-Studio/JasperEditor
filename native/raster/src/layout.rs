// Text layout with the line boxes a browser makes: Skia's paragraph shaper (HarfBuzz, ICU) breaks and shapes the lines,
// and everything vertical or aligned is computed here in Blink's units (1/64 px), so a line lands on the same pixel row.
use crate::fonts::{self, Face};
use crate::scene::{Align, Block, Direction, Style, TextScene};
use crate::{breaks, Refusal};
use skia_safe::{
    font::Edging,
    font_style::{Slant, Width},
    textlayout::{
        FontCollection, Paragraph, ParagraphBuilder, ParagraphStyle, TextAlign, TextDirection, TextStyle,
    },
    Color, Font, FontHinting, FontStyle, GlyphId, Point, Rect,
};
use std::collections::BTreeSet;
use std::ops::Range;

/// Blink's LayoutUnit: 1/64 px.
fn unit(v: f32) -> f32 {
    (v * 64.0).floor() / 64.0
}
fn unit_up(v: f32) -> f32 {
    // A hair of float noise must not add a unit.
    (v * 64.0 - 1e-3).ceil() / 64.0
}

/// How every glyph is drawn: vertical-only hinting from the built-in FreeType, sub-pixel positions, grey edges.
pub fn dress(font: &mut Font) {
    font.set_subpixel(true)
        .set_linear_metrics(true)
        .set_hinting(FontHinting::Slight)
        .set_edging(Edging::AntiAlias);
}

/// Line metrics of a style's first font: whole pixels above and below the baseline, as Blink rounds them.
#[derive(Debug, Clone, Copy)]
pub struct Metrics {
    pub ascent: f32,
    pub descent: f32,
    /// The same with half of the leading on each side.
    pub above: f32,
    pub below: f32,
}

pub struct StyleFonts {
    pub faces: Vec<Face>,
    pub metrics: Metrics,
}

pub fn style_fonts(paths: &[String], s: &Style) -> Result<StyleFonts, Refusal> {
    let faces = s
        .fonts
        .iter()
        .map(|&i| fonts::face(&paths[i], s.weight, s.size, &s.axes))
        .collect::<Result<Vec<_>, _>>()?;
    let size = s.strut.unwrap_or(s.size);
    let mut font = Font::new(faces[0].typeface.clone(), size);
    dress(&mut font);
    let (_, m) = font.metrics();
    // A half rounds up, also where the arithmetic lands a hair below it.
    let ascent = (-m.ascent + 1e-3).round();
    let descent = (m.descent + 1e-3).round();
    let line = unit(s.line_height * size);
    let above = ascent + ((line - (ascent + descent)) / 2.0).floor();
    Ok(StyleFonts { faces, metrics: Metrics { ascent, descent, above, below: line - above } })
}

/// Glyphs of one font and style on one line.
pub struct GlyphRun {
    pub font: Font,
    pub glyphs: Vec<GlyphId>,
    /// Pen positions in the picture's layer space.
    pub pos: Vec<Point>,
    pub style: usize,
    /// Index into `Layout::lines`.
    pub line: usize,
}

#[derive(Debug, Clone)]
pub struct Line {
    pub block: usize,
    pub x: f32,
    pub width: f32,
    /// The width it is aligned by.
    pub taken: f32,
    pub top: f32,
    pub baseline: f32,
    pub height: f32,
}

/// Where one piece of the text (a grapheme) lies. `line` is an index into `Layout::lines`.
#[derive(Debug, Clone)]
pub struct Cell {
    pub x: f32,
    pub width: f32,
    pub baseline: f32,
    pub line: usize,
    pub style: usize,
    /// Bounds of what its glyphs fill; empty for spaces.
    pub ink: Rect,
}

pub struct Layout {
    pub runs: Vec<GlyphRun>,
    pub lines: Vec<Line>,
    /// Per asked piece, in order; `None` = it is not laid out (a line break).
    pub cells: Vec<Option<Cell>>,
    pub width: f32,
    pub height: f32,
    /// Fonts of this computer that stand in for missing letters (`fonts::installed`).
    pub installed: BTreeSet<String>,
    pub metrics: Vec<Metrics>,
}

/// First strong character: true = right-to-left (UAX #9, P2).
pub fn is_rtl(text: &str) -> bool {
    for c in text.chars() {
        let u = c as u32;
        match u {
            0x200e => return false,
            0x200f | 0x061c => return true,
            0x0590..=0x08ff | 0xfb1d..=0xfdff | 0xfe70..=0xfeff | 0x10800..=0x10fff | 0x1e800..=0x1efff if c.is_alphabetic() => {
                return true
            }
            _ if c.is_alphabetic() => return false,
            _ => {}
        }
    }
    false
}

/// Characters whose drawing this layout does not match a browser's: refuse rather than approximate.
pub fn refuse_text(text: &str) -> Result<(), Refusal> {
    for c in text.chars() {
        match c {
            '\t' => return Err(Refusal::new("tab-character", "tab stops are not drawn natively")),
            '\u{ad}' => return Err(Refusal::new("soft-hyphen", "soft hyphens are not drawn natively")),
            '\n' => {}
            c if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') => {
                return Err(Refusal::new("control-character", format!("U+{:04X} in the text", c as u32)))
            }
            _ => {}
        }
    }
    Ok(())
}

pub fn text_style(s: &Style, faces: &[Face]) -> TextStyle {
    let mut t = TextStyle::new();
    let mut names: Vec<&str> = faces.iter().map(|f| f.alias.as_str()).collect();
    // Neighbours with other spacing or features are shaped apart, as in a browser. Skia only parts them when their list of
    // fonts differs: this name is no font.
    let apart = format!("~{} {} {:?}", s.spacing, s.raised, s.features);
    names.push(&apart);
    t.set_font_families(&names).set_font_size(s.size).set_letter_spacing(s.spacing).set_color(Color::BLACK);
    // Only an installed font that stands in for a missing letter is chosen by it: the document's faces have one each.
    t.set_font_style(FontStyle::new((s.weight as i32).into(), Width::NORMAL, Slant::Upright));
    // Spaced letters do not join (CSS Text).
    for tag in ["liga", "clig"] {
        if s.spacing != 0.0 && !s.features.contains_key(tag) {
            t.add_font_feature(tag, 0);
        }
    }
    for (tag, v) in &s.features {
        t.add_font_feature(tag, *v);
    }
    t
}

/// True when a character of `text` is in none of `faces`.
pub fn needs_system(text: &str, faces: &[Face]) -> bool {
    text.chars()
        .filter(|c| !fonts::is_silent(*c))
        .any(|c| faces.iter().all(|f| f.typeface.unichar_to_glyph(c as i32) == 0))
}

/// UTF-8 offsets of ascending UTF-16 offsets.
pub fn utf8_offsets(text: &str, utf16: impl IntoIterator<Item = usize>) -> Vec<usize> {
    let mut out = Vec::new();
    let mut chars = text.char_indices();
    let (mut at8, mut at16) = (0, 0);
    for want in utf16 {
        while at16 < want {
            let Some((i, c)) = chars.next() else { break };
            at8 = i + c.len_utf8();
            at16 += c.len_utf16();
        }
        out.push(at8);
    }
    out
}

/// Text drawn by one or more glyphs that cannot be split (a letter with its accents, a ligature).
struct Cluster {
    start: usize,
    x0: f32,
    x1: f32,
    /// Its width at the end of a line, where nothing is kerned to it.
    alone: f32,
    rtl: bool,
    ink: Rect,
}

/// Lays out `scene`. `pieces`: UTF-16 ranges per block whose cells are wanted, in order.
pub fn layout(scene: &TextScene, pieces: &[Vec<Range<usize>>]) -> Result<Layout, Refusal> {
    let style_fonts: Vec<StyleFonts> =
        scene.styles.iter().map(|s| style_fonts(&scene.fonts, s)).collect::<Result<_, _>>()?;
    let mut out = Layout {
        runs: vec![],
        lines: vec![],
        cells: vec![],
        width: 0.0,
        height: 0.0,
        installed: BTreeSet::new(),
        metrics: style_fonts.iter().map(|f| f.metrics).collect(),
    };
    for (index, block) in scene.blocks.iter().enumerate() {
        refuse_text(&block.text)?;
        let pieces = pieces.get(index).map_or(&[][..], |v| v);
        Flow { scene, fonts: &style_fonts, block, index, out: &mut out }.run(pieces)?;
    }
    if let Some(p) = &scene.place {
        let dy = unit(p.y + (p.height - out.height) * p.anchor);
        let dx = vec![p.x; out.lines.len()];
        out.move_lines(0, &dx, dy);
    }
    Ok(out)
}

impl Layout {
    /// Moves the lines from `first` on, each by its `dx`, with everything on them.
    fn move_lines(&mut self, first: usize, dx: &[f32], dy: f32) {
        for (l, dx) in self.lines[first..].iter_mut().zip(dx) {
            l.x += dx;
            l.top += dy;
            l.baseline += dy;
        }
        for r in self.runs.iter_mut().filter(|r| r.line >= first) {
            r.pos.iter_mut().for_each(|q| q.offset((dx[r.line - first], dy)));
        }
        for c in self.cells.iter_mut().flatten().filter(|c| c.line >= first) {
            c.x += dx[c.line - first];
            c.ink.offset((dx[c.line - first], dy));
            c.baseline += dy;
        }
    }
}

/// One block being laid out.
struct Flow<'a> {
    scene: &'a TextScene,
    fonts: &'a [StyleFonts],
    block: &'a Block,
    index: usize,
    out: &'a mut Layout,
}

/// A paragraph of the block, or its part that starts on a line of its own: `range` of the text, without the line break.
#[derive(Clone)]
struct Para<'a> {
    range: Range<usize>,
    text: &'a str,
    rtl: bool,
    /// It ends where the paragraph does, not only where a line must.
    ends: bool,
}

type Spans = Vec<(Range<usize>, usize)>;

fn style_at(spans: &Spans, i: usize) -> usize {
    spans[spans.partition_point(|s| s.0.end <= i).min(spans.len() - 1)].1
}

impl Flow<'_> {
    /// Styled pieces in UTF-8 offsets that cover the whole text.
    fn spans(&self) -> Spans {
        let b = self.block;
        let marks = utf8_offsets(&b.text, b.spans.iter().map(|s| s.from).chain(b.spans.last().map(|s| s.to)));
        let mut spans: Spans = Vec::with_capacity(b.spans.len() + 2);
        spans.push((0..marks.first().copied().unwrap_or(b.text.len()), b.style));
        spans.extend(b.spans.iter().enumerate().map(|(i, s)| (marks[i]..marks[i + 1], s.style)));
        spans.push((marks.last().copied().unwrap_or(b.text.len())..b.text.len(), b.style));
        spans.retain(|s| !s.0.is_empty());
        if spans.is_empty() {
            spans.push((0..0, b.style));
        }
        spans
    }

    fn run(mut self, pieces: &[Range<usize>]) -> Result<(), Refusal> {
        let block = self.block;
        let text = block.text.as_str();
        let spans = self.spans();
        let system = spans.iter().any(|(r, s)| needs_system(&text[r.clone()], &self.fonts[*s].faces));
        let mut faces: Vec<Face> = self.fonts[block.style].faces.clone();
        for (_, s) in &spans {
            faces.extend(self.fonts[*s].faces.iter().cloned());
        }
        let collection = fonts::collection(&faces, system);
        let boxed = block.line_box.as_ref().map_or(0.0, |b| b.pad_x);
        let inset = block.pad[2] + block.pad[3];
        let avail = (block.width - inset - 2.0 * boxed).max(0.0);
        if block.indent != 0.0 && block.wrap {
            return Err(Refusal::new("first-line-indent", "an indented first line of wrapped text"));
        }

        let marks = utf8_offsets(text, pieces.iter().flat_map(|p| [p.start, p.end]));
        let pieces: Vec<Range<usize>> = marks.chunks(2).map(|m| m[0]..m[1]).collect();
        let asked = !pieces.is_empty();
        let first_line = self.out.lines.len();
        self.out.height += block.pad[0];
        let mut from = 0;
        for text in text.split('\n') {
            let rtl = match block.direction {
                Direction::Auto => is_rtl(text),
                Direction::Ltr => false,
                Direction::Rtl => true,
            };
            let end = from + text.len();
            let whole = Para { range: from..end, text, rtl, ends: true };
            let mut p = self.shape(&whole, &spans, &collection);
            let mut rows = Vec::new();
            let cuts = if block.wrap { self.wrap(&mut p, &whole, &spans, avail, boxed) } else { vec![] };
            if cuts.is_empty() {
                self.line(&mut p, &whole, &spans, avail, boxed, asked.then_some(&mut rows))?;
            } else {
                let ends = cuts.iter().copied().chain([text.len()]);
                let mut at = 0;
                for cut in ends {
                    let part = Para { range: from + at..from + cut, text: &text[at..cut], rtl, ends: cut == text.len() };
                    // The spaces a line ends in are not drawn, and nothing is kerned to them, unless they are boxes too.
                    let shown = if part.ends || block.apart { part.text } else { part.text.trim_end_matches(' ') };
                    let shown = Para { range: part.range.start..part.range.start + shown.len(), text: shown, ..part.clone() };
                    let mut p = self.shape(&shown, &spans, &collection);
                    self.line(&mut p, &part, &spans, avail, boxed, asked.then_some(&mut rows))?;
                    at = cut;
                }
            }
            if asked {
                self.cells(rows, &whole, &pieces)?;
            }
            from = end + 1;
        }
        self.out.height += block.pad[1];
        let widest = self.out.lines[first_line..].iter().fold(0f32, |m, l| m.max(l.taken));
        self.out.width = self.out.width.max(widest + inset);
        // A shrunk block is as wide as its longest line: it sits in the stack, and its lines are aligned inside it.
        let (within, items) = match (&self.scene.place, block.shrink) {
            (Some(p), true) => (widest.min(block.width), p.items),
            _ => (block.width, 0.0),
        };
        let moves: Vec<f32> = self.out.lines[first_line..]
            .iter()
            .map(|line| {
                if within >= block.width {
                    return block.pad[2];
                }
                let free = (within - line.taken).max(0.0);
                let inner = match block.align {
                    Align::Left | Align::Justify => 0.0,
                    Align::Center => free / 2.0,
                    Align::Right => free,
                };
                block.pad[2] + unit((block.width - within) * items) + unit(inner) - line.x
            })
            .collect();
        self.out.move_lines(first_line, &moves, 0.0);
        Ok(())
    }

    fn shape(&self, para: &Para, spans: &Spans, collection: &FontCollection) -> Paragraph {
        let block = self.block;
        let style = |i: usize| text_style(&self.scene.styles[i], &self.fonts[i].faces);
        let mut ps = ParagraphStyle::new();
        ps.turn_hinting_off();
        ps.set_apply_rounding_hack(false);
        ps.set_letter_spacing_by_css_spec(true);
        ps.set_fake_missing_font_styles(false);
        ps.set_text_direction(if para.rtl { TextDirection::RTL } else { TextDirection::LTR });
        ps.set_text_align(TextAlign::Left);
        ps.set_text_style(&style(block.style));
        let mut b = ParagraphBuilder::new(&ps, collection.clone());
        for (r, s) in spans {
            let (a, z) = (r.start.max(para.range.start), r.end.min(para.range.end));
            if a < z {
                b.push_style(&style(*s));
                b.add_text(&para.text[a - para.range.start..z - para.range.start]);
                b.pop();
            }
        }
        let mut p = b.build();
        p.layout(1.0e6);
        p
    }

    /// Advance of a space in a style.
    fn space(&self, style: usize) -> f32 {
        let s = &self.scene.styles[style];
        let faces = &self.fonts[style].faces;
        let glyph = |f: &Face| f.typeface.unichar_to_glyph(' ' as i32);
        let face = faces.iter().find(|f| glyph(f) != 0).unwrap_or(&faces[0]);
        let mut font = Font::new(face.typeface.clone(), s.size);
        dress(&mut font);
        advance(&font, glyph(face)) + s.spacing
    }

    /// The glyph runs (styles applied) and clusters of a shaped line, in its own coordinates.
    fn visit(&self, p: &mut Paragraph, para: &Para, spans: &Spans, ink: bool) -> (Vec<GlyphRun>, Vec<Cluster>) {
        let (mut runs, mut clusters) = (vec![], vec![]);
        let base = para.range.start;
        p.visit(|_, info| {
            let Some(i) = info else { return };
            let (g, at, u, o) = (i.glyphs(), i.positions(), i.utf8_starts(), i.origin());
            let n = g.len();
            let rtl = if n > 1 && u[0] != u[n - 1] { u[0] > u[n - 1] } else { para.rtl };
            let mut font = i.font().clone();
            dress(&mut font);
            let mut bounds = vec![Rect::default(); n];
            if ink {
                font.get_bounds(g, &mut bounds, None);
            }
            for k in 0..n {
                // The right end of the run is given in line space, without the spaces at the end of the line.
                let x0 = o.x + at[k].x;
                let alone = advance(&font, g[k]) + self.scene.styles[style_at(spans, base + u[k] as usize)].spacing;
                let x1 = if k + 1 < n {
                    o.x + at[k + 1].x
                } else if i.advance_x() > x0 + 0.01 {
                    i.advance_x()
                } else {
                    x0 + alone
                };
                let ink = if bounds[k].is_empty() { Rect::default() } else { bounds[k].with_offset((x0, at[k].y)) };
                clusters.push(Cluster { start: u[k] as usize, x0, x1, alone, rtl, ink });
            }
            let mut k = 0;
            while k < n {
                let style = style_at(spans, base + u[k] as usize);
                let mut e = k;
                while e < n && style_at(spans, base + u[e] as usize) == style {
                    e += 1;
                }
                runs.push(GlyphRun {
                    font: font.clone(),
                    glyphs: g[k..e].to_vec(),
                    pos: at[k..e].iter().map(|q| Point::new(q.x + o.x, q.y)).collect(),
                    style,
                    line: 0,
                });
                k = e;
            }
        });
        (runs, clusters)
    }

    /// Where the lines after the first begin (offsets in the paragraph): each line takes what fits. A word that is longer
    /// than any line starts on a line of its own and is cut between letters.
    fn wrap(&self, p: &mut Paragraph, para: &Para, spans: &Spans, avail: f32, boxed: f32) -> Vec<usize> {
        if p.longest_line() <= avail {
            return vec![];
        }
        let (_, mut clusters) = self.visit(p, para, spans, false);
        clusters.sort_by_key(|c| c.start);
        // Per cluster its start, its width and its width as the last of a line.
        let widths: Vec<(usize, f32, f32)> = clusters
            .chunk_by(|a, b| a.start == b.start)
            .map(|g| {
                let w: f32 = g.iter().map(|c| c.x1 - c.x0).sum();
                (g[0].start, w, if g.len() == 1 && !self.block.apart { g[0].alone } else { w })
            })
            .collect();
        let opportunities = breaks::opportunities(para.text);
        let mut next = 0;
        let mut cuts = Vec::new();
        let (mut from, mut may, mut i) = (0, 0, 0);
        let mut width = 0.0;
        while i < widths.len() {
            let (at, w, alone) = widths[i];
            while next < opportunities.len() && opportunities[next] <= at {
                may = opportunities[next];
                next += 1;
            }
            let space = para.text[at..].starts_with(' ');
            // Chrome only counts the padding at the end of a line's box where the text ends.
            let room = avail + if next < opportunities.len() { boxed } else { 0.0 };
            if !space && at > from && unit_up(width + alone) > room {
                from = if may > from { may } else { at };
                cuts.push(from);
                i = widths.partition_point(|c| c.0 < from);
                width = 0.0;
                next = opportunities.partition_point(|o| *o <= from);
                continue;
            }
            width += w;
            i += 1;
        }
        cuts
    }

    /// Adds a shaped line below what is there, with its glyphs and, in `rows`, the place of its clusters.
    fn line(
        &mut self,
        p: &mut Paragraph,
        para: &Para,
        spans: &Spans,
        avail: f32,
        boxed: f32,
        rows: Option<&mut Vec<Row>>,
    ) -> Result<(), Refusal> {
        let block = self.block;
        let base = para.range.start;
        let (mut runs, mut clusters) = self.visit(p, para, spans, rows.is_some());
        let first = base == 0 || self.block.text.as_bytes()[base - 1] == b'\n';
        let strut = self.fonts[block.style].metrics;
        let (mut above, mut below) = (strut.above, strut.below);
        for (_, s) in spans.iter().filter(|(r, _)| r.start < para.range.end && r.end > base) {
            above = above.max(self.fonts[*s].metrics.above);
            below = below.max(self.fonts[*s].metrics.below);
        }
        // Spaces at the end of a wrapped line hang: they do not count for its alignment. At the end of the paragraph they
        // do as far as they fit, and so do those of a line that never wraps.
        let end = para.text.trim_end_matches(' ').len();
        let (mut left, mut right) = (f32::MAX, f32::MIN);
        for c in clusters.iter().filter(|c| c.start < end) {
            left = left.min(c.x0);
            right = right.max(c.x1);
        }
        if left > right {
            (left, right) = (0.0, 0.0);
        }
        let mut width = unit_up(right - left);
        let mut tail = 0.0;
        // What a line takes in its block beyond what it covers.
        let mut more = 0.0;
        if (para.ends || block.line_box.is_some()) && end < para.text.len() {
            tail = (end..para.text.len()).map(|i| self.space(style_at(spans, base + i))).sum();
            if block.wrap && para.ends {
                tail = tail.min((avail - width).max(0.0));
            }
            width = unit_up(width + tail);
            if !para.ends {
                // Chrome's box covers the spaces that hang; its padding at the end of the first line counts twice.
                more = if first { boxed - tail } else { -tail };
            }
        }
        let mut free = avail - width - more;
        let align = match block.align {
            Align::Justify if para.ends || !block.wrap => {
                block.justify_last.unwrap_or(if para.rtl { Align::Right } else { Align::Left })
            }
            a => a,
        };
        if align == Align::Justify && free > 0.0 {
            // The line's free space goes to its spaces, evenly.
            if para.text.chars().any(|c| c >= '\u{2e80}') {
                return Err(Refusal::new("justified-ideographs", "justified text without spaces"));
            }
            let mut gaps: Vec<f32> =
                clusters.iter().filter(|c| c.start < end && para.text[c.start..].starts_with(' ')).map(|c| c.x0).collect();
            gaps.sort_by(f32::total_cmp);
            if !gaps.is_empty() {
                let each = free / gaps.len() as f32;
                let shift = |x: f32| each * gaps.partition_point(|g| *g < x - 1e-3) as f32;
                for q in runs.iter_mut().flat_map(|r| &mut r.pos) {
                    q.x += shift(q.x);
                }
                for c in &mut clusters {
                    let d = shift(c.x0);
                    c.x0 += d;
                    c.x1 += d;
                    c.ink.offset((d, 0.0));
                }
                width = avail;
                free = 0.0;
            }
        }
        // A line wider than the box spills out at its end, never at its start.
        let at = match (align, para.rtl) {
            (Align::Left, false) | (Align::Justify, false) => 0.0,
            (Align::Left, true) => free.min(0.0),
            (Align::Right, false) => free.max(0.0),
            (Align::Right, true) => free,
            (Align::Center, false) => unit(free / 2.0).max(0.0),
            (Align::Center, true) => unit(free / 2.0).max(free.min(0.0)),
            (Align::Justify, true) => free,
        };
        let at = at + if first && !para.rtl { block.indent } else { 0.0 };
        let (top, line) = (self.out.height, self.out.lines.len());
        let baseline = top + above;
        self.out.lines.push(Line { block: self.index, x: at, width: width + 2.0 * boxed, taken: width + more + 2.0 * boxed, top, baseline, height: above + below });
        self.out.height = top + above + below;
        let dx = at + boxed - left + if para.rtl { tail } else { 0.0 };
        for mut r in runs {
            r.line = line;
            r.pos.iter_mut().for_each(|q| q.offset((dx, baseline)));
            fonts::note(&mut self.out.installed, &r, &self.fonts[r.style].faces);
            self.out.runs.push(r);
        }
        if let Some(rows) = rows {
            clusters.sort_by_key(|c| c.start);
            for group in clusters.chunk_by(|a, b| a.start == b.start) {
                let x0 = group.iter().fold(f32::MAX, |m, c| m.min(c.x0));
                let x1 = group.iter().fold(f32::MIN, |m, c| m.max(c.x1));
                let c = &group[0];
                let style = style_at(spans, base + c.start);
                let rise = self.scene.styles[style].rise;
                let ink = group.iter().fold(Rect::default(), |m, c| union(m, c.ink)).with_offset((dx, baseline - rise));
                let cell = Cell { x: x0 + dx, width: x1 - x0, baseline, line, style, ink };
                rows.push(Row { start: base + c.start, end: 0, rtl: c.rtl, cell });
            }
        }
        Ok(())
    }

    /// Cuts the clusters into the asked pieces: several pieces in one cluster (a ligature) share it evenly, as carets do.
    fn cells(&mut self, mut rows: Vec<Row>, para: &Para, pieces: &[Range<usize>]) -> Result<(), Refusal> {
        let base = para.range.start;
        rows.sort_by_key(|r| r.start);
        for i in 0..rows.len() {
            let to = rows.get(i + 1).map_or(para.range.end, |r| r.start);
            let r = &mut rows[i];
            // Spaces a line dropped at its end have no cluster: they are not part of the one before.
            let text = &para.text[r.start - base..to - base];
            let shown = text.trim_end_matches(' ').len();
            r.end = r.start + if shown == 0 { text.len().min(1) } else { shown };
        }
        let from = |at: usize| pieces.partition_point(|p| p.start < at);
        for p in &pieces[from(base)..from(para.range.end + 1)] {
            if p.start == para.range.end {
                self.out.cells.push(None);
                continue;
            }
            let (a, b) = (p.start, p.end.min(para.range.end));
            let mut cell: Option<Cell> = None;
            for r in rows[rows.partition_point(|r| r.end <= a)..].iter().take_while(|r| r.start < b) {
                let mut c = r.cell.clone();
                let (k0, k1) = (from(r.start), from(r.end));
                if k1 - k0 > 1 && a >= r.start {
                    let n = (k1 - k0) as f32;
                    let k = (from(a) - k0) as f32;
                    c.width /= n;
                    c.x += c.width * if r.rtl { n - 1.0 - k } else { k };
                }
                cell = Some(match cell {
                    Some(o) if o.line == c.line => {
                        let x = o.x.min(c.x);
                        Cell { width: (o.x + o.width).max(c.x + c.width) - x, x, ink: union(o.ink, c.ink), ..o }
                    }
                    Some(_) => return Err(Refusal::new("broken-word", "a word that moves as one is cut by the end of a line")),
                    None => c,
                });
            }
            self.out.cells.push(cell);
        }
        Ok(())
    }
}

fn advance(font: &Font, glyph: GlyphId) -> f32 {
    let mut w = [0f32];
    font.get_widths(&[glyph], &mut w);
    w[0]
}

/// A cluster and the text it draws (`start..end`, UTF-8 offsets in the block).
struct Row {
    start: usize,
    end: usize,
    rtl: bool,
    cell: Cell,
}

fn union(a: Rect, b: Rect) -> Rect {
    match (a.is_empty(), b.is_empty()) {
        (_, true) => a,
        (true, _) => b,
        _ => Rect::join2(a, b),
    }
}
