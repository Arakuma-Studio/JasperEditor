# Native raster

`jasper-raster` (`native/raster`, Rust, Skia) draws texts, captions and shapes as premultiplied RGBA pictures. The preview
and exports use the same pictures. What it cannot draw like Chrome it refuses with a code, and the layer bake draws it.

| Part | Where |
|---|---|
| Clip → what to draw, names of pictures | `packages/raster` (pure) |
| Layout, glyphs, strokes, shadows, shapes, stored pictures | `native/raster` |
| Process, planner for frame programs, memory cache, prefetch | `apps/engine/src/raster` |
| `POST /api/raster/measure`, `POST /api/raster/draw` | `apps/engine/src/routes/raster.ts`, client `measureRaster` / `drawRaster` |

Build: `pnpm raster:build` (needs cargo). `JASPER_RASTER` names another binary. Without one the capability
`features.raster` says why and the routes answer 503 `RASTER_UNAVAILABLE`.

## Pictures and names

- A picture is a function of its scene, rectangle and scale. Fonts are read from the files the document names; hinting, gamma
  and contrast are constants. Only a character that no named font has takes one of the computer's fonts; the stored picture
  is then tied to the set of installed fonts.
- `sceneKey` is made of the scene, the content of its font files and `RASTER_VERSION`. Bump the version in
  `packages/raster/src/key.ts` and `native/raster/src/lib.rs` together when any picture may change: the goldens show it.
- Motion, opacity, effects, position on the timeline and the clip id are not part of a scene.
- Animated clips keep a description (`RasterPayload`); `scenesOf` gives each frame's scene, and equal scenes are one picture.
- Stored in `cache/raster` (kind `raster`): LZ4 with a checksum, so a damaged file is drawn again.

## Rules of the layout

Taken from Chrome by comparison, not from a specification: 1/64 px units; ascent and descent rounded; spaces at the end of a
line hang; spaced letters do not form ligatures; lines between ASCII characters break by Chromium's table, others by UAX #14.
Pieces of an In/Out animation are boxes of their own: the last letter of a line stays kerned to the space after it. A
caption's box counts its end padding twice on the first line it wraps and covers the space that hangs.

## Known differences from Chrome

- Glyph edges differ by hinting: measured SSIM 0.985 to 1.000 over the style suite.
- Chrome moves slanted (faux italic) letters to whole pixels; here they stay where the layout puts them (0.964).
- Letters of an installed font in a bold text use that font's own bold face; Chrome may thicken the regular one.
- Some texts are only laid out in the browser (`layoutPending`); their box is the document's estimate, as in exports.

## Refusals

Texts: `vertical-text`, `small-caps`, `optical-kerning`, `manual-kerning`, `tsume`, `synthetic-face`, `tab-character`,
`soft-hyphen`, `control-character`, `justified-ideographs`, `first-line-indent`, `broken-word`, `expression`, `too-long`;
animators `per-character-3d`, `character-blending`, `animated-axes`, `adjusted-kerning`, `behind-camera`. Captions: `caption-markup`,
`system-font`. Shapes: `blend-mode`. Any: `font-missing`, `font-file`, `font-axes`, `invalid-request`, `text-too-long`,
`picture-size`, `out-of-memory`, `internal`, `crashed`. SVG and PDF stills,
Lottie, HTML and generators are not drawn (`unsupported-kind`).

## Tests

- `apps/engine/test/raster.test.ts`: goldens (`JASPER_BLESS=1` rewrites them), fuzzed scenes, a killed process, the routes.
- `JASPER_RASTER_ORACLE=1 pnpm exec vitest run apps/engine/test/raster-chrome.e2e.test.ts`: every case against Chrome.
- `cargo test --release` in `native/raster`.
- After a change of `Cargo.lock`: `node scripts/crate-notices.mjs`, then `pnpm notices`.
