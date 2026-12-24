# Line break rules between ASCII characters

- **Upstream:** https://github.com/chromium/chromium
- **Licence:** BSD-3-Clause
- **Copyright:** Copyright 2015 The Chromium Authors
- **Ported by:** native raster, 2026-12-24

| Upstream path | Our path | What |
|---|---|---|
| `third_party/blink/renderer/platform/text/character_property_data_generator.cc` (`LineBreakData::FillAscii`) | `native/raster/src/breaks.rs` | Which pairs of printable ASCII characters a line may break between |

Notes: written as rules in Rust instead of a generated table. The hyphen before a digit follows Blink's break iterator.
Text outside ASCII uses the Unicode algorithm (`unicode-linebreak`).
