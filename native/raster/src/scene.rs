// What a request asks to draw. `packages/raster` writes these; every number is checked (`check`) before use because the
// input may come over HTTP.
use crate::Refusal;
use serde::Deserialize;
use std::collections::BTreeMap;

pub type Rgba = [f32; 4];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Scene {
    Text(TextScene),
    Units(UnitsScene),
    Draw(DrawScene),
    Svg(SvgScene),
}

/// An SVG stretched over the box `[0, 0, width, height]`: a file (`FontFiles` has its path), or the text itself.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SvgScene {
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    pub width: f32,
    pub height: f32,
}

// --- text ------------------------------------------------------------------------------------------------------------

/// Blocks of text stacked downwards, painted together: one shadow and one stroke pass over all of them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextScene {
    /// Font files; styles refer to them by position.
    pub fonts: Vec<String>,
    pub styles: Vec<Style>,
    pub blocks: Vec<Block>,
    /// Fonts of this computer the scene was measured with (`fonts::installed`): drawing with any other is refused.
    #[serde(default)]
    pub installed: Vec<String>,
    #[serde(default)]
    pub place: Option<Place>,
    /// A filled box behind everything: `[x, y, width, height]`.
    #[serde(default)]
    pub background: Option<BoxFill>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxFill {
    pub rect: [f32; 4],
    pub color: Rgba,
    #[serde(default)]
    pub radius: f32,
}

/// Where the stack of blocks sits. Absent: its top-left is (0, 0).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    /// 0 = the stack starts at `y`, 0.5 = centred in `height`, 1 = ends at `y + height`.
    pub anchor: f32,
    /// Shrunk blocks: 0 = left, 0.5 = centred, 1 = right.
    pub items: f32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub text: String,
    /// Styled pieces in UTF-16 offsets, in order, without gaps. Empty: everything in `style`.
    #[serde(default)]
    pub spans: Vec<Span>,
    /// The block's own style: it sets the least line height, like a CSS block.
    #[serde(default)]
    pub style: usize,
    pub width: f32,
    /// False = lines only break where the text does.
    pub wrap: bool,
    /// The block is as wide as its longest line, at most `width`.
    #[serde(default)]
    pub shrink: bool,
    pub align: Align,
    #[serde(default)]
    pub direction: Direction,
    /// Alignment of the last line of a justified paragraph.
    #[serde(default)]
    pub justify_last: Option<Align>,
    /// Space above and below, and in from the start and end of the line.
    #[serde(default)]
    pub pad: [f32; 4],
    #[serde(default)]
    pub indent: f32,
    /// Every piece is a box of its own: the last letter of a line stays kerned to the space after it.
    #[serde(default)]
    pub apart: bool,
    /// A box behind each line (captions).
    #[serde(default)]
    pub line_box: Option<LineBox>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineBox {
    pub color: Rgba,
    pub pad_x: f32,
    pub pad_y: f32,
    pub radius: f32,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Span {
    pub from: usize,
    pub to: usize,
    pub style: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Align {
    Left,
    Center,
    Right,
    Justify,
}

#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    /// Every paragraph follows its first strong character.
    #[default]
    Auto,
    Ltr,
    Rtl,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Style {
    /// Positions in `fonts`, best first. The first one sets the line metrics.
    pub fonts: Vec<usize>,
    pub weight: f32,
    pub size: f32,
    /// Added after every character, px.
    #[serde(default)]
    pub spacing: f32,
    /// Times the size.
    pub line_height: f32,
    pub fill: Rgba,
    #[serde(default)]
    pub strokes: Vec<Stroke>,
    #[serde(default)]
    pub shadow: Option<Shadow>,
    /// OpenType features by tag.
    #[serde(default)]
    pub features: BTreeMap<String, i32>,
    /// Variation axes by tag.
    #[serde(default)]
    pub axes: BTreeMap<String, f32>,
    /// Drawn this far above the baseline; the line does not change.
    #[serde(default)]
    pub rise: f32,
    /// Outline drawn in the fill colour (faux bold), px.
    #[serde(default)]
    pub embolden: f32,
    #[serde(default)]
    pub caps: Option<Caps>,
    /// The size the line is made for, when the letters are drawn smaller.
    #[serde(skip)]
    pub strut: Option<f32>,
    /// Letters made small capitals: shaped apart from their neighbours.
    #[serde(skip)]
    pub raised: bool,
    /// Shear of each glyph (faux italic): x moves by this share of the height.
    #[serde(default)]
    pub slant: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Caps {
    Small,
    AllSmall,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Stroke {
    /// Place in the style's list: 0 is on top.
    pub slot: u32,
    pub width: f32,
    pub position: StrokePosition,
    pub color: Rgba,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StrokePosition {
    Outside,
    Center,
    Inside,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct Shadow {
    pub dx: f32,
    pub dy: f32,
    pub sigma: f32,
    pub spread: f32,
    pub color: Rgba,
}

// --- units: pieces of text placed one by one (animated text) ----------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitsScene {
    pub fonts: Vec<String>,
    pub styles: Vec<Style>,
    pub units: Vec<Unit>,
    #[serde(default)]
    pub installed: Vec<String>,
    pub order: Order,
    /// How a unit blends with the ones below; shadows do not.
    #[serde(default)]
    pub blend: Blend,
    /// Filled boxes over the text (a caret).
    #[serde(default)]
    pub boxes: Vec<BoxFill>,
    #[serde(default)]
    pub background: Option<BoxFill>,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Order {
    /// Every unit has its own shadow and passes, and fades as one picture.
    Apart,
    /// One shadow under all units; then each unit's strokes and fill before the next unit. Every pass fades by itself.
    PerCharacter,
    FillsOverStrokes,
    StrokesOverFills,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Unit {
    pub pieces: Vec<Piece>,
    /// Row-major 3 x 3 from the text box to the text box (perspective in the last row).
    pub matrix: [f32; 9],
    pub opacity: f32,
    /// Standard deviations of a blur after the matrix, px of the text box.
    #[serde(default)]
    pub blur: [f32; 2],
    /// Only this part of the text box shows; the matrix does not move it.
    #[serde(default)]
    pub clip: Option<[f32; 4]>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Piece {
    pub text: String,
    pub style: usize,
    /// Left end of the piece on its baseline, before the matrix.
    pub x: f32,
    pub y: f32,
    #[serde(default)]
    pub rtl: bool,
}

// --- shapes ----------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawScene {
    pub nodes: Vec<Node>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Node {
    Group {
        #[serde(default)]
        blend: Blend,
        #[serde(default = "one")]
        opacity: f32,
        nodes: Vec<Node>,
    },
    Path(Box<PathNode>),
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PathNode {
    /// SVG path data.
    pub d: String,
    #[serde(default)]
    pub even_odd: bool,
    pub paint: Ink,
    #[serde(default)]
    pub stroke: Option<Pen>,
    /// `[a, b, c, d, e, f]` as in SVG.
    #[serde(default = "identity")]
    pub matrix: [f32; 6],
    #[serde(default = "one")]
    pub opacity: f32,
    #[serde(default)]
    pub blend: Blend,
    /// Only inside this path.
    #[serde(default)]
    pub clip: Option<String>,
    /// Not inside this path.
    #[serde(default)]
    pub cut: Option<String>,
}

fn one() -> f32 {
    1.0
}
fn identity() -> [f32; 6] {
    [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pen {
    pub width: f32,
    #[serde(default)]
    pub cap: Cap,
    #[serde(default)]
    pub join: Join,
    pub miter: f32,
    #[serde(default)]
    pub dash: Vec<f32>,
    #[serde(default)]
    pub dash_offset: f32,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Cap {
    #[default]
    Butt,
    Round,
    Square,
}
#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Join {
    #[default]
    Miter,
    Round,
    Bevel,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum Ink {
    Solid { color: Rgba },
    Linear { start: [f32; 2], end: [f32; 2], stops: Vec<Stop> },
    Radial { center: [f32; 2], radius: f32, focal: [f32; 2], stops: Vec<Stop> },
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Stop {
    pub offset: f32,
    pub color: Rgba,
}

/// The blend modes CSS defines.
#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Blend {
    #[default]
    Normal,
    Multiply,
    Screen,
    Overlay,
    Darken,
    Lighten,
    ColorDodge,
    ColorBurn,
    HardLight,
    SoftLight,
    Difference,
    Exclusion,
    Hue,
    Saturation,
    Color,
    Luminosity,
    PlusLighter,
}

// --- checks ----------------------------------------------------------------------------------------------------------

/// Bounds that keep a request's work and memory finite, whatever it says.
pub const MAX_PIXELS: u64 = 64 * 1024 * 1024;
pub const MAX_SIDE: u32 = 16_384;
const MAX_TEXT: usize = 65_536;
const MAX_ITEMS: usize = 16_384;
const MAX_PATH: usize = 1 << 20;
const MAX_STYLES: usize = 4_096;
const MAX_COORD: f32 = 1.0e6;

fn bad(what: impl Into<String>) -> Refusal {
    Refusal::new("invalid-request", what)
}

fn num(name: &str, v: f32, lo: f32, hi: f32) -> Result<(), Refusal> {
    if v.is_finite() && v >= lo && v <= hi {
        Ok(())
    } else {
        Err(bad(format!("{name} = {v} is outside {lo}..{hi}")))
    }
}
fn coords(name: &str, vs: &[f32]) -> Result<(), Refusal> {
    vs.iter().try_for_each(|v| num(name, *v, -MAX_COORD, MAX_COORD))
}
fn colors(c: &Rgba) -> Result<(), Refusal> {
    c.iter().try_for_each(|v| num("colour", *v, -1024.0, 1024.0))
}

fn styles(fonts: &[String], list: &[Style]) -> Result<(), Refusal> {
    if list.is_empty() || list.len() > MAX_STYLES {
        return Err(bad("the number of styles"));
    }
    for s in list {
        if s.fonts.is_empty() || s.fonts.len() > 16 || s.fonts.iter().any(|f| *f >= fonts.len()) {
            return Err(bad("a style without a valid font"));
        }
        num("font size", s.size, 0.01, 10_000.0)?;
        num("weight", s.weight, 1.0, 1000.0)?;
        num("line height", s.line_height, 0.0, 100.0)?;
        coords("spacing", &[s.spacing, s.rise])?;
        num("embolden", s.embolden, 0.0, 10_000.0)?;
        num("slant", s.slant, -10.0, 10.0)?;
        colors(&s.fill)?;
        if s.strokes.len() > 16 {
            return Err(bad("more than 16 strokes"));
        }
        for k in &s.strokes {
            num("stroke width", k.width, 0.0, 10_000.0)?;
            colors(&k.color)?;
            if k.slot >= 16 {
                return Err(bad("stroke slot"));
            }
        }
        if let Some(h) = &s.shadow {
            coords("shadow", &[h.dx, h.dy])?;
            num("shadow blur", h.sigma, 0.0, 5_000.0)?;
            num("shadow spread", h.spread, 0.0, 10_000.0)?;
            colors(&h.color)?;
        }
    }
    Ok(())
}

/// Font files by the names scenes use.
pub type FontFiles = std::collections::HashMap<String, std::path::PathBuf>;

impl Scene {
    /// Replaces font names by their files. A style keeps the fonts that exist; without its first one it cannot be drawn.
    pub fn locate(&mut self, files: &FontFiles) -> Result<(), Refusal> {
        let (fonts, styles) = match self {
            Scene::Text(t) => (&mut t.fonts, &mut t.styles),
            Scene::Units(u) => (&mut u.fonts, &mut u.styles),
            Scene::Draw(_) => return Ok(()),
            Scene::Svg(s) => {
                if let Some(f) = &mut s.file {
                    let path = files.get(f).ok_or_else(|| Refusal::new("file-missing", f.clone()))?;
                    *f = path.to_string_lossy().into_owned();
                }
                return Ok(());
            }
        };
        let found: Vec<Option<&std::path::PathBuf>> = fonts.iter().map(|f| files.get(f)).collect();
        for s in styles.iter_mut() {
            if let Some(name) = s.fonts.first().and_then(|i| fonts.get(*i)).filter(|n| !files.contains_key(*n)) {
                return Err(Refusal::new("font-missing", name.clone()));
            }
            s.fonts.retain(|i| found.get(*i).is_none_or(|f| f.is_some()));
        }
        let paths = found.iter().map(|f| f.map_or(String::new(), |p| p.to_string_lossy().into_owned())).collect();
        *fonts = paths;
        Ok(())
    }

    pub fn check(&self) -> Result<(), Refusal> {
        match self {
            Scene::Svg(s) => {
                num("the width", s.width, 0.5, MAX_COORD)?;
                num("the height", s.height, 0.5, MAX_COORD)
            }
            Scene::Text(t) => {
                styles(&t.fonts, &t.styles)?;
                if t.blocks.len() > MAX_ITEMS || t.blocks.iter().map(|b| b.text.len()).sum::<usize>() > MAX_TEXT {
                    return Err(Refusal::new("text-too-long", format!("more than {MAX_TEXT} bytes of text")));
                }
                for b in &t.blocks {
                    if b.style >= t.styles.len() || b.spans.iter().any(|s| s.style >= t.styles.len() || s.from > s.to) {
                        return Err(bad("a text span"));
                    }
                    if b.spans.windows(2).any(|w| w[0].to != w[1].from) {
                        return Err(bad("text spans with gaps"));
                    }
                    num("text width", b.width, 0.0, MAX_COORD)?;
                    coords("block spacing", &b.pad)?;
                    coords("indent", &[b.indent])?;
                    if let Some(l) = &b.line_box {
                        colors(&l.color)?;
                        coords("line box", &[l.pad_x, l.pad_y, l.radius])?;
                    }
                }
                if let Some(p) = &t.place {
                    coords("place", &[p.x, p.y, p.width, p.height, p.anchor, p.items])?;
                }
                t.background.iter().try_for_each(fill)
            }
            Scene::Units(u) => {
                styles(&u.fonts, &u.styles)?;
                let pieces = || u.units.iter().flat_map(|u| &u.pieces);
                if u.units.len() > MAX_ITEMS || pieces().count() > MAX_ITEMS || pieces().map(|p| p.text.len()).sum::<usize>() > MAX_TEXT {
                    return Err(Refusal::new("text-too-long", format!("more than {MAX_TEXT} bytes of text")));
                }
                for p in pieces() {
                    if p.style >= u.styles.len() {
                        return Err(bad("a piece's style"));
                    }
                    coords("piece", &[p.x, p.y])?;
                }
                for u in &u.units {
                    coords("a unit's matrix", &u.matrix)?;
                    num("opacity", u.opacity, 0.0, 1.0)?;
                    u.blur.iter().try_for_each(|b| num("blur", *b, 0.0, 5_000.0))?;
                    u.clip.iter().try_for_each(|c| coords("clip", c))?;
                }
                if u.boxes.len() > MAX_ITEMS {
                    return Err(bad("too many boxes"));
                }
                u.boxes.iter().chain(&u.background).try_for_each(fill)
            }
            Scene::Draw(d) => {
                let mut left = MAX_ITEMS;
                nodes(&d.nodes, 0, &mut left)
            }
        }
    }
}

fn fill(b: &BoxFill) -> Result<(), Refusal> {
    coords("background", &b.rect)?;
    num("background radius", b.radius, 0.0, MAX_COORD)?;
    colors(&b.color)
}

fn nodes(list: &[Node], depth: usize, left: &mut usize) -> Result<(), Refusal> {
    if depth > 64 {
        return Err(bad("groups nested deeper than 64"));
    }
    for n in list {
        *left = left.checked_sub(1).ok_or_else(|| bad("too many shapes"))?;
        match n {
            Node::Group { nodes: inner, opacity, .. } => {
                num("opacity", *opacity, 0.0, 1.0)?;
                nodes(inner, depth + 1, left)?;
            }
            Node::Path(p) => {
                num("opacity", p.opacity, 0.0, 1.0)?;
                coords("matrix", &p.matrix)?;
                for d in [Some(&p.d), p.clip.as_ref(), p.cut.as_ref()].into_iter().flatten() {
                    if d.len() > MAX_PATH || d.contains('\0') {
                        return Err(bad("path data"));
                    }
                }
                if let Some(s) = &p.stroke {
                    num("stroke width", s.width, 0.0, MAX_COORD)?;
                    num("miter limit", s.miter, 0.0, MAX_COORD)?;
                    if s.dash.len() > 1024 {
                        return Err(bad("a dash pattern"));
                    }
                    s.dash.iter().try_for_each(|v| num("dash", *v, 0.0, MAX_COORD))?;
                    coords("dash offset", &[s.dash_offset])?;
                }
                match &p.paint {
                    Ink::Solid { color } => colors(color)?,
                    Ink::Linear { start, end, stops } => {
                        coords("gradient", start)?;
                        coords("gradient", end)?;
                        gradient(stops)?;
                    }
                    Ink::Radial { center, radius, focal, stops } => {
                        coords("gradient", center)?;
                        coords("gradient", focal)?;
                        num("gradient radius", *radius, 0.0, MAX_COORD)?;
                        gradient(stops)?;
                    }
                }
            }
        }
    }
    Ok(())
}

fn gradient(stops: &[Stop]) -> Result<(), Refusal> {
    if stops.is_empty() || stops.len() > 1024 {
        return Err(bad("the number of gradient stops"));
    }
    stops.iter().try_for_each(|s| num("gradient stop", s.offset, 0.0, 1.0).and_then(|_| colors(&s.color)))
}
