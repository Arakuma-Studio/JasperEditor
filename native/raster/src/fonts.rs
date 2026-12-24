// Typefaces from font files. A document names exact files, so nothing is matched or synthesised here: the bytes are read
// (WOFF and WOFF2 are unpacked), the variation axes are set, and every worker thread shares the result.
use crate::layout::GlyphRun;
use crate::Refusal;
use sha2::{Digest, Sha256};
use skia_safe::{
    font_arguments::{variation_position::Coordinate, VariationPosition},
    textlayout::{FontCollection, TypefaceFontProvider},
    Data, FontArguments, FontMgr, FourByteTag, Typeface,
};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::{Mutex, OnceLock},
};

/// Largest font file read, packed and unpacked (CJK families reach 20-30 MB).
const MAX_FONT_BYTES: usize = 128 * 1024 * 1024;
/// Most faces kept in memory; the table starts over when a session passes it.
const MAX_FACES: usize = 512;

/// A typeface at one position of its variation axes.
#[derive(Clone)]
pub struct Face {
    pub typeface: Typeface,
    /// The family name it is registered under: unique for the file and axes.
    pub alias: String,
}

type FaceKey = (String, Vec<(String, u32)>);

fn files() -> &'static Mutex<HashMap<String, Typeface>> {
    static FILES: OnceLock<Mutex<HashMap<String, Typeface>>> = OnceLock::new();
    FILES.get_or_init(Default::default)
}

fn faces() -> &'static Mutex<HashMap<FaceKey, Face>> {
    static FACES: OnceLock<Mutex<HashMap<FaceKey, Face>>> = OnceLock::new();
    FACES.get_or_init(Default::default)
}

/// Every typeface made from a font file, also those the caches have dropped: a thread's font collection may still use one
/// that another thread made at the same time, or before.
fn ours() -> &'static Mutex<HashSet<u32>> {
    static OURS: OnceLock<Mutex<HashSet<u32>>> = OnceLock::new();
    OURS.get_or_init(Default::default)
}

/// The bytes of a font file as plain sfnt.
fn sfnt(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    let out = match bytes.get(..4) {
        Some(b"wOF2") => wuff::decompress_woff2(&bytes).map_err(|e| format!("{e:?}"))?,
        Some(b"wOFF") => wuff::decompress_woff1(&bytes).map_err(|e| format!("{e:?}"))?,
        _ => bytes,
    };
    if out.len() > MAX_FONT_BYTES {
        return Err("the font is too large".into());
    }
    Ok(out)
}

fn file_typeface(path: &str) -> Result<Typeface, Refusal> {
    if let Some(t) = files().lock().unwrap().get(path) {
        return Ok(t.clone());
    }
    let bad = |why: String| Refusal::new("font-file", format!("{}: {why}", name_of(path)));
    let size = std::fs::metadata(path).map_err(|e| bad(e.to_string()))?.len();
    if size > MAX_FONT_BYTES as u64 {
        return Err(bad("the font is too large".into()));
    }
    let bytes = sfnt(std::fs::read(path).map_err(|e| bad(e.to_string()))?).map_err(bad)?;
    let mgr = FontMgr::custom_empty().unwrap_or_default();
    let t = mgr
        .new_from_data(Data::new_copy(&bytes), None)
        .ok_or_else(|| bad("not a readable font".into()))?;
    ours().lock().unwrap().insert(t.unique_id());
    let mut map = files().lock().unwrap();
    if map.len() >= MAX_FACES {
        map.clear();
    }
    map.insert(path.to_string(), t.clone());
    Ok(t)
}

/// The file name without its directory: refusals are shown to people and must not carry their paths.
fn name_of(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or(path)
}

fn tag(s: &str) -> Option<FourByteTag> {
    let c: Vec<char> = s.chars().collect();
    (c.len() == 4 && s.is_ascii()).then(|| FourByteTag::from_chars(c[0], c[1], c[2], c[3]))
}

/// The face of `path` for a CSS `weight` and `size`, as a browser sets it up: a variable font's `wght` follows the
/// weight and `opsz` the size, then the style's own axes win.
pub fn face(path: &str, weight: f32, size: f32, axes: &BTreeMap<String, f32>) -> Result<Face, Refusal> {
    let base = file_typeface(path)?;
    let params = base.variation_design_parameters().unwrap_or_default();
    let mut at: BTreeMap<String, f32> = BTreeMap::new();
    for p in &params {
        // The binding prints a tag as a number.
        let name: String = p.tag.to_be_bytes().map(char::from).iter().collect();
        let auto = match name.as_str() {
            "wght" => Some(weight),
            "opsz" => Some(size),
            _ => None,
        };
        if let Some(v) = axes.get(&name).copied().or(auto) {
            if v.is_finite() {
                at.insert(name, v.clamp(p.min, p.max));
            }
        }
    }
    let key: FaceKey = (path.to_string(), at.iter().map(|(k, v)| (k.clone(), v.to_bits())).collect());
    if let Some(f) = faces().lock().unwrap().get(&key) {
        return Ok(f.clone());
    }
    let typeface = if at.is_empty() {
        base
    } else {
        let coords: Vec<Coordinate> =
            at.iter().filter_map(|(k, v)| tag(k).map(|axis| Coordinate { axis, value: *v })).collect();
        let args = FontArguments::new().set_variation_design_position(VariationPosition { coordinates: &coords });
        base.clone_with_arguments(&args)
            .ok_or_else(|| Refusal::new("font-axes", format!("{} refused its axes", name_of(path))))?
    };
    ours().lock().unwrap().insert(typeface.unique_id());
    let mut h = Sha256::new();
    h.update(format!("{key:?}"));
    let alias = format!("f{}", hex(&h.finalize()[..12]));
    let face = Face { typeface, alias };
    let mut map = faces().lock().unwrap();
    if map.len() >= MAX_FACES {
        map.clear();
    }
    map.insert(key, face.clone());
    Ok(face)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The computer's own fonts: only for characters no font of the document has (emoji, CJK…).
fn system() -> FontMgr {
    thread_local! { static SYSTEM: RefCell<Option<FontMgr>> = const { RefCell::new(None) }; }
    SYSTEM.with(|s| s.borrow_mut().get_or_insert_with(FontMgr::new).clone())
}

/// The name a font of this computer has in scenes and keys: what a person calls it, then what is in it. The `head` table
/// holds a checksum of the whole file, so another version of the font has another name.
fn installed(t: &Typeface) -> String {
    thread_local! { static NAMES: RefCell<HashMap<u32, String>> = RefCell::default(); }
    NAMES.with(|n| {
        n.borrow_mut()
            .entry(t.unique_id())
            .or_insert_with(|| {
                let style = t.font_style();
                let mut h = Sha256::new();
                h.update(t.post_script_name().unwrap_or_default());
                h.update(format!("{style:?} {}", t.count_glyphs()));
                if let Some(head) = t.copy_table_data(u32::from_be_bytes(*b"head")) {
                    h.update(head.as_bytes());
                }
                let bold = if *style.weight() >= 600 { " Bold" } else { "" };
                format!("{}{bold}#{}", t.family_name(), hex(&h.finalize()[..6]))
            })
            .clone()
    })
}

/// A character that no font has. It is drawn as an empty box, here; another computer may have a font for it.
pub const NO_FONT: &str = "#none";

/// Remembers the font of a run when it is not one of the document's.
pub fn note(list: &mut BTreeSet<String>, r: &GlyphRun) {
    let t = r.font.typeface();
    if !ours().lock().unwrap().contains(&t.unique_id()) {
        list.insert(installed(&t));
    }
    if r.glyphs.contains(&0) {
        list.insert(NO_FONT.into());
    }
}

/// A picture may only use the installed fonts its scene names: its key would not tell it from another computer's.
pub fn agree(used: &BTreeSet<String>, named: &[String]) -> Result<(), Refusal> {
    match used.iter().find(|f| !named.contains(f)) {
        None => Ok(()),
        Some(f) => Err(Refusal::new("installed-font", f.clone())),
    }
}

thread_local! { static COLLECTIONS: RefCell<HashMap<(Vec<String>, bool), FontCollection>> = RefCell::new(HashMap::new()); }

/// A paragraph font collection that knows `faces` (by alias) and, with `with_system`, the computer's fonts.
pub fn collection(faces: &[Face], with_system: bool) -> FontCollection {
    let mut key: Vec<String> = faces.iter().map(|f| f.alias.clone()).collect();
    key.sort();
    key.dedup();
    COLLECTIONS.with(|c| {
        let mut c = c.borrow_mut();
        if c.len() >= 32 {
            c.clear();
        }
        c.entry((key, with_system))
            .or_insert_with(|| {
                let mut p = TypefaceFontProvider::new();
                let mut seen = Vec::new();
                for f in faces {
                    if !seen.contains(&&f.alias) {
                        p.register_typeface(f.typeface.clone(), Some(f.alias.as_str()));
                        seen.push(&f.alias);
                    }
                }
                let mut fc = FontCollection::new();
                fc.set_asset_font_manager(Some(p.into()));
                if with_system {
                    fc.set_default_font_manager(system(), None);
                } else {
                    fc.disable_font_fallback();
                }
                fc
            })
            .clone()
    })
}

/// Characters that never need a glyph of their own.
pub fn is_silent(c: char) -> bool {
    c.is_whitespace()
        || c.is_control()
        || matches!(c as u32, 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 | 0x2066..=0x2069 | 0xfe00..=0xfe0f | 0xfeff | 0xe0000..=0xe01ef)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_font_file_read_twice_is_no_font_of_the_computer() {
        let file = concat!(env!("CARGO_MANIFEST_DIR"), "/../../apps/engine/fonts/display/orbitron/files/orbitron.ttf");
        let item = serde_json::json!({"scene": {
            "type": "text",
            "fonts": ["f"],
            "styles": [{"fonts": [0], "weight": 700, "size": 40, "spacing": 0, "lineHeight": 1.2, "fill": [1, 1, 1, 1]}],
            "blocks": [{"text": "Twice", "style": 0, "width": 400, "wrap": true, "align": "left", "direction": "auto"}],
        }});
        let mut item: crate::measure::Item = serde_json::from_value(item).unwrap();
        item.scene.locate(&HashMap::from([("f".to_string(), file.into())])).unwrap();
        for _ in 0..2 {
            assert!(crate::measure::measure(&item).unwrap().installed.is_empty());
            // What two threads that ask at the same time do.
            files().lock().unwrap().clear();
            faces().lock().unwrap().clear();
        }
    }
}
