// Small capitals as a browser makes them: the font's own when it has them, else capitals at 70 % of the size. Letters
// become capitals here, so everything after works on the text that is drawn.
use crate::fonts::Face;
use crate::scene::{Caps, Span, Style, TextScene};
use crate::{layout, Refusal};
use std::borrow::Cow;
use std::ops::Range;

/// Blink's `kSmallCapsFontSizeMultiplier`; the size becomes a whole number.
const SMALL: f32 = 0.7;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Part {
    Whole,
    /// Small, as written.
    Small,
    /// Small, made a capital. Chrome shapes these apart from the others: nothing is kerned across.
    Raised,
}

/// How a style's letters are drawn: as they are with some features, or in parts (UTF-16 ranges).
pub enum Drawn {
    Features(Style),
    Parts { text: String, parts: Vec<(Range<usize>, Part)> },
}

fn has(face: &Face, feature: &[u8; 4]) -> bool {
    let table = |f: &Face| f.typeface.copy_table_data(u32::from_be_bytes(*b"GSUB"));
    let Some(data) = table(face) else { return false };
    let b = data.as_bytes();
    let short = |at: usize| b.get(at..at + 2).map(|v| u16::from_be_bytes([v[0], v[1]]) as usize);
    // Header: version (4 bytes), script list, feature list; a feature record is a tag and an offset.
    let Some(list) = short(6) else { return false };
    let n = short(list).unwrap_or(0);
    (0..n).any(|i| b.get(list + 2 + 6 * i..list + 6 + 6 * i) == Some(feature))
}

/// The same style with small letters. Its line keeps the height of the whole size.
pub fn style(s: &Style, part: Part) -> Style {
    if part == Part::Whole {
        return s.clone();
    }
    Style { raised: part == Part::Raised, size: (s.size * SMALL).round(), strut: Some(s.strut.unwrap_or(s.size)), caps: None, ..s.clone() }
}

pub fn drawn(text: &str, s: &Style, caps: Caps, faces: &[Face]) -> Result<Drawn, Refusal> {
    let all = caps == Caps::AllSmall;
    if has(&faces[0], b"smcp") && (!all || has(&faces[0], b"c2sc")) {
        let mut s = Style { caps: None, ..s.clone() };
        s.features.insert("smcp".into(), 1);
        if all {
            s.features.insert("c2sc".into(), 1);
        }
        return Ok(Drawn::Features(s));
    }
    let mut out = String::with_capacity(text.len());
    let mut parts: Vec<(Range<usize>, Part)> = Vec::new();
    let mut at = 0;
    for c in text.chars() {
        let mut up = c.to_uppercase();
        let (first, more) = (up.next().unwrap_or(c), up.next().is_some());
        if more || first.len_utf16() != c.len_utf16() {
            return Err(Refusal::new("small-caps", format!("{c} has no single capital")));
        }
        out.push(first);
        // An accent stays with its letter.
        let part = match parts.last() {
            Some((_, p)) if is_mark(c) => *p,
            _ if first != c => Part::Raised,
            _ if all => Part::Small,
            _ => Part::Whole,
        };
        let to = at + c.len_utf16();
        match parts.last_mut() {
            Some((r, p)) if *p == part => r.end = to,
            _ => parts.push((at..to, part)),
        }
        at = to;
    }
    Ok(Drawn::Parts { text: out, parts })
}

fn is_mark(c: char) -> bool {
    matches!(c as u32, 0x300..=0x36f | 0x483..=0x489 | 0x1ab0..=0x1aff | 0x1dc0..=0x1dff | 0x20d0..=0x20ff | 0xfe20..=0xfe2f)
}

/// The scene with its small capitals resolved. New styles come after the old ones, whose numbers stay.
pub fn resolve(t: &TextScene) -> Result<Cow<'_, TextScene>, Refusal> {
    if t.styles.iter().all(|s| s.caps.is_none()) {
        return Ok(Cow::Borrowed(t));
    }
    let mut out = t.clone();
    let faces = t.styles.iter().map(|s| layout::style_fonts(&t.fonts, s).map(|f| f.faces)).collect::<Result<Vec<_>, _>>()?;
    let mut made: Vec<(usize, Part, usize)> = Vec::new();
    for b in &mut out.blocks {
        let units: Vec<u16> = b.text.encode_utf16().collect();
        let end = units.len();
        let mut spans: Vec<Span> = Vec::new();
        let first = b.spans.first().map_or(end, |s| s.from);
        spans.push(Span { from: 0, to: first, style: b.style });
        spans.extend(b.spans.iter().cloned());
        let last = spans.last().map_or(end, |s| s.to);
        spans.push(Span { from: last, to: end, style: b.style });
        let mut text = String::with_capacity(b.text.len());
        let mut cut: Vec<Span> = Vec::new();
        for s in spans.iter().filter(|s| s.from < s.to.min(end)) {
            let (from, to) = (s.from, s.to.min(end));
            let part = String::from_utf16_lossy(&units[from..to]);
            let style = &t.styles[s.style];
            let Some(caps) = style.caps else {
                text.push_str(&part);
                cut.push(Span { from, to, style: s.style });
                continue;
            };
            match drawn(&part, style, caps, &faces[s.style])? {
                Drawn::Features(f) => {
                    out.styles[s.style] = f;
                    text.push_str(&part);
                    cut.push(Span { from, to, style: s.style });
                }
                Drawn::Parts { text: up, parts } => {
                    text.push_str(&up);
                    for (r, part) in parts {
                        let known = made.iter().find(|m| m.0 == s.style && m.1 == part).map(|m| m.2);
                        let style = known.unwrap_or_else(|| {
                            if part == Part::Whole {
                                return s.style;
                            }
                            out.styles.push(self::style(style, part));
                            made.push((s.style, part, out.styles.len() - 1));
                            out.styles.len() - 1
                        });
                        cut.push(Span { from: from + r.start, to: from + r.end, style });
                    }
                }
            }
        }
        b.text = text;
        b.spans = cut;
    }
    out.styles.iter_mut().for_each(|s| s.caps = None);
    Ok(Cow::Owned(out))
}
