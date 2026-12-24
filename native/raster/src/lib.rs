//! jasper-raster: draws text, captions, shapes and vector files as premultiplied RGBA pictures without a browser.
//!
//! A picture is a pure function of its request: every glyph comes from a font file named in it, hinting and gamma are fixed
//! here, and nothing reads the clock, the desktop or the GPU. The one exception is a character that none of the named fonts
//! has: it is drawn with an installed font, and only when the scene names that font (`fonts::agree`).
pub mod blur;
pub mod breaks;
pub mod cache;
pub mod caps;
pub mod draw;
pub mod fonts;
pub mod layout;
pub mod measure;
pub mod paint;
pub mod picture;
pub mod protocol;
pub mod scene;
pub mod svg;
pub mod units;

use serde::Serialize;

/// Bump when any picture may change: it is part of every key. Golden pictures (`tests/golden.rs`) catch a forgotten bump.
pub const RASTER_VERSION: u32 = 2;

/// Why a picture cannot be drawn. `code` is stable; `detail` is for people.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Refusal {
    pub code: &'static str,
    pub detail: String,
}

impl Refusal {
    pub fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self { code, detail: detail.into() }
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}
