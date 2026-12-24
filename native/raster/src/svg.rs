// SVG files as a browser shows them in an <img>, drawn by resvg. What resvg does not draw as a browser does is refused
// (`unsupported`, `heard`): the caller then draws the file with a browser.
use crate::scene::SvgScene;
use crate::Refusal;
use resvg::{
    tiny_skia::{PixmapMut, Transform},
    usvg::{self, roxmltree, ImageKind, Node, Options, Tree},
};
use skia_safe::{images, AlphaType, Canvas, ColorType, Data, ImageInfo, Rect};
use std::{
    cell::RefCell,
    collections::HashSet,
    sync::{Mutex, Once},
};

const MAX_BYTES: u64 = 64 * 1024 * 1024;
/// Pixels of a picture inside the file.
const MAX_IMAGE: f32 = 100.0e6;
/// How far the box may be from the proportions of the file: sizes are stored as whole pixels.
const STRETCH: f32 = 0.05;

/// Without text (Chrome sets it in its own way), markers, lights and the other filters that differ.
const ELEMENTS: &[&str] = &[
    "a", "circle", "clipPath", "defs", "desc", "ellipse", "g", "image", "line", "linearGradient", "mask", "metadata", "path",
    "pattern", "polygon", "polyline", "radialGradient", "rect", "script", "stop", "style", "svg", "symbol", "title", "use",
    "view", "filter", "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite", "feDropShadow", "feFlood", "feFuncA",
    "feFuncB", "feFuncG", "feFuncR", "feGaussianBlur", "feMerge", "feMergeNode", "feOffset",
];

/// Properties a style may set. Another one may change the picture in a way only a browser knows.
const PROPERTIES: &[&str] = &[
    "clip-path", "clip-rule", "color", "color-interpolation", "color-interpolation-filters", "color-rendering", "cursor", "display",
    "enable-background", "fill", "fill-opacity", "fill-rule", "filter", "flood-color", "flood-opacity", "image-rendering",
    "isolation", "marker", "marker-end", "marker-mid", "marker-start", "mask", "mask-type", "mix-blend-mode", "opacity",
    "overflow", "paint-order", "pointer-events", "shape-rendering", "stop-color", "stop-opacity", "stroke",
    "stroke-dasharray", "stroke-dashoffset", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-opacity",
    "stroke-width", "visibility",
];
/// Editors write them on everything; there is no text.
const TEXT: &[&str] = &["font", "letter-", "word-", "text-", "line-height", "writing-mode", "white-space", "direction", "baseline-shift", "dominant-", "alignment-", "inline-size", "shape-inside", "shape-padding", "shape-margin", "block-progression"];

fn no(what: impl Into<String>) -> Refusal {
    Refusal::new("svg-feature", what)
}

/// The first thing in the file that would look different here.
fn unsupported(doc: &roxmltree::Document) -> Option<Refusal> {
    let ids: HashSet<&str> = doc.descendants().filter_map(|n| n.attribute("id")).collect();
    for n in doc.descendants().filter(|n| n.is_element()) {
        let name = n.tag_name().name();
        if !matches!(n.tag_name().namespace(), None | Some("http://www.w3.org/2000/svg")) {
            continue;
        }
        if !ELEMENTS.contains(&name) {
            return Some(no(format!("<{name}>")));
        }
        for a in n.attributes().filter(|a| a.namespace().is_none() || a.name() == "href") {
            let (key, v) = (a.name(), a.value().trim());
            let found = match key {
                "id" | "class" | "d" | "points" => None,
                "style" => declarations(name, v, &ids),
                "href" => {
                    let there = if name == "image" { v.starts_with("data:image/") } else { name == "a" || v.strip_prefix('#').is_some_and(|i| ids.contains(i)) };
                    (!there).then(|| no("a reference out of the file"))
                }
                _ => value(name, key, v, &ids),
            };
            if found.is_some() {
                return found;
            }
            // Only photos are cut to fill their place as a browser does it.
            if key == "href" && name == "image" && v.starts_with("data:image/svg") && n.attribute("preserveAspectRatio").is_some_and(|p| p.contains("slice") || p.contains("Min") || p.contains("Max")) {
                return Some(no("a placed picture inside the file"));
            }
        }
        if name == "style" {
            let css: String = n.children().filter_map(|t| t.text()).collect();
            if let Some(r) = sheet(&css, &ids) {
                return Some(r);
            }
        }
    }
    let root = doc.root_element();
    let sized = |k| root.attribute(k).is_some_and(|v| !v.contains('%'));
    if root.attribute("viewBox").is_none() && !(sized("width") && sized("height")) {
        return Some(no("a file without a size"));
    }
    None
}

/// Whether `element` with `key` set to `v` (an attribute or a property) looks different here.
fn value(element: &str, key: &str, v: &str, ids: &HashSet<&str>) -> Option<Refusal> {
    let only = |list: &[&str]| !list.contains(&v);
    let part = element.starts_with("fe");
    let bad = match key {
        "vector-effect" => only(&["none"]),
        "systemLanguage" | "requiredExtensions" | "requiredFeatures" => true,
        "fill" | "stroke" => v.starts_with("url(") && !v.ends_with(')'),
        "stroke-width" => v.starts_with('-'),
        // Between none and all of the colour the two agree.
        "values" => element == "feColorMatrix" && v.parse::<f32>().is_ok_and(|s| !(0.0..=1.0).contains(&s)),
        "color-interpolation" => only(&["sRGB", "auto"]),
        "marker" | "marker-start" | "marker-mid" | "marker-end" => only(&["none"]),
        "filter" | "clip-path" | "mask" => element == "svg" || element == key || !(v == "none" || v.starts_with("url(")),
        "display" => v == "none" && matches!(element, "svg" | "defs" | "clipPath" | "mask" | "linearGradient" | "radialGradient" | "pattern" | "symbol"),
        "image-rendering" => only(&["auto", "optimizeQuality"]),
        "stroke-linejoin" => only(&["miter", "round", "bevel"]),
        "transform-origin" | "transform-box" | "patternTransform" => true,
        "transform" => element == "symbol",
        "primitiveUnits" => only(&["userSpaceOnUse"]),
        "x" | "y" | "width" | "height" if part => true,
        _ => false,
    };
    let missing = v.match_indices("url(").any(|(i, _)| {
        let to = v[i + 4..].split(')').next().unwrap_or("").trim().trim_matches(['"', '\'']);
        !to.strip_prefix('#').is_some_and(|t| ids.contains(t))
    });
    (bad || missing || modern(v)).then(|| no(format!("{key}=\"{}\"", v.chars().take(40).collect::<String>())))
}

/// CSS functions and units newer than SVG.
fn modern(value: &str) -> bool {
    let v = value.to_ascii_lowercase();
    ["var(", "calc(", "env(", "min(", "max(", "clamp(", "color(", "color-mix(", "lab(", "lch(", "hwb(", "light-dark("]
        .iter()
        .any(|f| v.contains(f))
        || ["ex", "rem", "vw", "vh", "vmin", "vmax", "ch", "lh", "q"].iter().any(|u| v.strip_suffix(u).is_some_and(|n| n.parse::<f32>().is_ok()))
}

fn declarations(element: &str, css: &str, ids: &HashSet<&str>) -> Option<Refusal> {
    for d in css.split(';') {
        let Some((name, v)) = d.split_once(':') else { continue };
        let name = name.trim().to_ascii_lowercase();
        // Notes of editors, and what only another browser reads.
        if name.starts_with('-') && !name.starts_with("--") || TEXT.iter().any(|t| name.starts_with(t)) {
            continue;
        }
        if !PROPERTIES.contains(&name.as_str()) {
            return Some(no(format!("the CSS property {name}")));
        }
        let v = v.trim();
        let v = v.strip_suffix("!important").unwrap_or(v).trim();
        if let Some(r) = value(element, &name, v, ids) {
            return Some(r);
        }
    }
    None
}

fn sheet(css: &str, ids: &HashSet<&str>) -> Option<Refusal> {
    let mut plain = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(i) = rest.find("/*") {
        plain.push_str(&rest[..i]);
        rest = rest[i..].find("*/").map_or("", |j| &rest[i + j + 2..]);
    }
    plain.push_str(rest);
    if plain.contains('@') {
        return Some(no("an at-rule of CSS"));
    }
    for rule in plain.split('}') {
        let Some((selector, body)) = rule.split_once('{') else { continue };
        if selector.contains([':', '+', '~']) {
            return Some(no("a CSS selector of another element's state or place"));
        }
        // Which elements it is for is not looked up: `defs` stands for the strictest.
        if let Some(r) = declarations("defs", body, ids) {
            return Some(r);
        }
    }
    None
}

// What usvg and resvg say while they work: they go on without what they do not understand.
thread_local! { static HEARD: RefCell<Option<String>> = const { RefCell::new(None) }; }
struct Ear;
impl log::Log for Ear {
    fn enabled(&self, m: &log::Metadata) -> bool {
        m.level() <= log::Level::Warn
    }
    fn log(&self, r: &log::Record) {
        let said = r.args().to_string();
        // A browser skips these too.
        let same = ["Skipped", "skipped", "ignored", "zero-sized", "cannot be filled", "less than 2 points", "value: ''"];
        if self.enabled(r.metadata()) && !same.iter().any(|s| said.contains(s)) {
            HEARD.with(|h| {
                h.borrow_mut().get_or_insert(said);
            });
        }
    }
    fn flush(&self) {}
}
fn listen() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let _ = log::set_logger(&Ear);
        log::set_max_level(log::LevelFilter::Warn);
    });
    HEARD.with(|h| h.borrow_mut().take());
}
fn heard() -> Result<(), Refusal> {
    HEARD.with(|h| h.borrow_mut().take()).map_or(Ok(()), |s| Err(no(s.chars().take(200).collect::<String>())))
}

pub struct Drawing {
    tree: Tree,
    /// Its box says how it is fitted: without a viewBox (or when it says so) it is stretched.
    stretched: bool,
}

pub fn read(s: &SvgScene) -> Result<Drawing, Refusal> {
    let file;
    let text = match (&s.source, &s.file) {
        (Some(t), _) => t.as_str(),
        (None, Some(path)) => {
            let bad = |e: std::io::Error| Refusal::new("svg-unreadable", e.kind().to_string());
            if std::fs::metadata(path).map_err(bad)?.len() > MAX_BYTES {
                return Err(Refusal::new("svg-unreadable", "the file is too large"));
            }
            let bytes = std::fs::read(path).map_err(bad)?;
            file = String::from_utf8(bytes).map_err(|_| no("a file that is not UTF-8"))?;
            file.trim_start_matches('\u{feff}')
        }
        _ => return Err(Refusal::new("invalid-request", "an SVG without a file")),
    };
    parse(text, 0)
}

fn parse(text: &str, depth: usize) -> Result<Drawing, Refusal> {
    let options = roxmltree::ParsingOptions { allow_dtd: true, nodes_limit: 1_000_000, ..Default::default() };
    let doc = roxmltree::Document::parse_with_options(text, options)
        .map_err(|e| Refusal::new("svg-unreadable", e.to_string()))?;
    if let Some(r) = unsupported(&doc) {
        return Err(r);
    }
    let root = doc.root_element();
    let stretched = root.attribute("viewBox").is_none() || root.attribute("preserveAspectRatio").is_some_and(|v| v.trim() == "none");
    let refused: Mutex<Option<Refusal>> = Mutex::new(None);
    let opt = Options {
        max_depth: 256,
        image_href_resolver: usvg::ImageHrefResolver {
            resolve_data: Box::new(|mime, data, opt| {
                let say = |r: Refusal| {
                    refused.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(r);
                    None
                };
                if mime == "image/svg+xml" {
                    // A file in a file is drawn like the outer one, or not at all.
                    if depth >= 4 {
                        return say(no("pictures in pictures"));
                    }
                    let Ok(inner) = std::str::from_utf8(&data) else { return say(no("a compressed picture inside the file")) };
                    return match parse(inner, depth + 1) {
                        Ok(d) => Some(ImageKind::SVG(d.tree)),
                        Err(r) => say(r),
                    };
                }
                if let Some(r) = raster(&data) {
                    return say(r);
                }
                (usvg::ImageHrefResolver::default_data_resolver())(mime, data, opt).or_else(|| say(no(format!("a {mime} picture"))))
            }),
            // A browser loads nothing from outside the file either.
            resolve_string: Box::new(|_, _| None),
        },
        ..Default::default()
    };
    listen();
    let tree = Tree::from_xmltree(&doc, &opt).map_err(|e| Refusal::new("svg-unreadable", e.to_string()))?;
    drop(opt);
    heard()?;
    if let Some(r) = refused.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return Err(r);
    }
    check(tree.root())?;
    Ok(Drawing { tree, stretched })
}

/// Pixels a browser would turn or recolour, which resvg takes as they are.
fn raster(data: &[u8]) -> Option<Refusal> {
    let head = &data[..data.len().min(256 * 1024)];
    let at = |what: &[u8]| head.windows(what.len()).position(|w| w == what);
    let profile = at(b"ICC_PROFILE\0").or_else(|| at(b"iCCP")).or_else(|| at(b"ICCP"));
    if let Some(i) = profile {
        // "sRGB IEC61966-2.1", as text or as UTF-16.
        let near = &head[i..head.len().min(i + 4096)];
        if !near.windows(4).any(|w| w == b"sRGB") && !near.windows(8).any(|w| w == b"\0s\0R\0G\0B") {
            return Some(no("a picture with a colour profile"));
        }
    }
    let turned = at(b"Exif\0\0").is_some_and(|i| {
        let t = &head[i + 6..];
        let little = t.starts_with(b"II");
        let tag: &[u8] = if little { &[0x12, 0x01, 0x03, 0x00] } else { &[0x01, 0x12, 0x00, 0x03] };
        let t = &t[..t.len().min(4096)];
        t.windows(4).position(|w| w == tag).is_some_and(|k| t.get(if little { k + 8 } else { k + 9 }).is_some_and(|v| *v > 1))
    });
    turned.then(|| no("a turned photo"))
}

/// What only the finished drawing tells.
fn check(g: &usvg::Group) -> Result<(), Refusal> {
    // A browser cuts the result of a filter to its region, resvg also what goes in.
    let ink = g.stroke_bounding_box();
    let holds = |r: usvg::NonZeroRect| ink.is_none_or(|k| r.left() <= k.left() && r.top() <= k.top() && r.right() >= k.right() && r.bottom() >= k.bottom());
    if g.filters().iter().any(|f| !holds(f.rect())) {
        return Err(no("a filter whose region cuts the shape"));
    }
    for n in g.children() {
        match n {
            Node::Group(g) => check(g)?,
            Node::Image(i) if i.size().width() * i.size().height() > MAX_IMAGE => return Err(no("a huge picture inside the file")),
            _ => {}
        }
    }
    Ok(())
}

impl Drawing {
    /// Its own coordinates → the layer box.
    pub fn fit(&self, s: &SvgScene) -> Result<Transform, Refusal> {
        let size = self.tree.size();
        let (x, y) = (s.width / size.width(), s.height / size.height());
        if self.stretched {
            return Ok(Transform::from_scale(x, y));
        }
        if (x / y - 1.0).abs() > STRETCH {
            return Err(no("a box of other proportions than the file"));
        }
        let k = x.min(y);
        Ok(Transform::from_row(k, 0.0, 0.0, k, (s.width - size.width() * k) / 2.0, (s.height - size.height() * k) / 2.0))
    }

    /// Draws it in the box `[0, 0, width, height]` of the layer. `at`: the picture's place; `scale`: its pixels per layer pixel.
    pub fn draw(&self, canvas: &Canvas, s: &SvgScene, (width, height): (u32, u32), at: (f32, f32), scale: f32) -> Result<(), Refusal> {
        let mut pixels = vec![0u8; width as usize * height as usize * 4];
        let mut map = PixmapMut::from_bytes(&mut pixels, width, height).ok_or_else(|| Refusal::new("out-of-memory", "no surface for the file"))?;
        let place = Transform::from_translate(-at.0, -at.1).post_scale(scale, scale);
        listen();
        resvg::render(&self.tree, self.fit(s)?.post_concat(place), &mut map);
        heard()?;
        let info = ImageInfo::new((width as i32, height as i32), ColorType::RGBA8888, AlphaType::Premul, None);
        let image = images::raster_from_data(&info, Data::new_copy(&pixels), width as usize * 4)
            .ok_or_else(|| Refusal::new("out-of-memory", "no surface for the file"))?;
        canvas.save();
        canvas.clip_rect(Rect::from_wh(s.width, s.height), None, true);
        canvas.reset_matrix();
        canvas.draw_image(image, (0, 0), None);
        canvas.restore();
        Ok(())
    }
}
