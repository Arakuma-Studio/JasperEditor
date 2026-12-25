# Native raster

`jasper-raster` (`native/raster`, Rust, Skia) draws texts, captions, shapes, SVG files, Lottie animations and PDF pages as
premultiplied RGBA pictures. The preview and exports use the same pictures. What it cannot draw like Chrome it refuses with a
code, and the layer bake draws it.

| Part | Where |
|---|---|
| Clip → what to draw, names of pictures | `packages/raster` (pure) |
| Layout, glyphs, strokes, shadows, shapes, stored pictures | `native/raster` |
| SVG files | `native/raster/src/svg.rs` (resvg, after a check of every element and property) |
| Lottie → an SVG for each frame, PDF pages | `apps/engine/src/raster/lottie.ts`, `pdf.ts`, each in a worker (`helper.ts`) |
| Process, planner for frame programs, memory cache, prefetch | `apps/engine/src/raster` |
| `POST /api/raster/measure`, `POST /api/raster/draw` | `apps/engine/src/routes/raster.ts`, client `measureRaster` / `drawRaster` |

Build: `pnpm raster:build` (needs cargo). `JASPER_RASTER` names another binary. Without one the capability
`features.raster` says why and the routes answer 503 `RASTER_UNAVAILABLE`.

## Pictures and names

- A picture is a function of its scene, rectangle and scale. Fonts are read from the files the document names; hinting, gamma
  and contrast are constants.
- A character that no named font has takes one of the computer's fonts. The scene then lists those fonts by name and version
  (`installed`), so the name of the picture has them; a computer where they differ measures again and refuses the old scene
  (`installed-font`). Export plans warn: `INSTALLED_FONT` (another computer may draw it differently), `MISSING_CHARACTERS`
  (no font has it).
- SVG, Lottie and PDF files are named by their content (`media:<hash>`): the engine knows them once it has planned them.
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
- Letters turned in 3D: Chrome draws them from a texture whose baseline is on whole pixels, up to half a pixel off its own
  matrix (0.953 for `camera-3d`; here they are where the matrix says).
- Letters of an installed font in a bold text use that font's own bold face; Chrome may thicken the regular one.
- A look sees the letters' own edges: lines that leave from the middle of the letters (`look.manga-impact`) stand up to a pixel
  apart, because one faint edge pixel moves that middle. The other factory looks and flat templates measure 0.986 to 1.000
  (75), the four 3D templates 0.943 to 0.979: their bevels are traced from the letters' edges, and polished metal shows it.
- Some texts are only laid out in the browser (`layoutPending`); their box is the document's estimate, as in exports.

## Files

- SVG: only what resvg draws like Chrome passes the check, and any warning of resvg refuses the file. Letters, markers, scripts,
  animations, `foreignObject`, lighting, turbulence, convolution, morphology, tiles, at-rules, colour profiles and
  Exif orientation of images are refused.
- Lottie: lottie-web itself makes the SVG of each frame on a small stand-in for the page, without `eval`. Expressions (code
  from a file) and letters that need a font are refused.
- PDF: pdf.js draws on `@napi-rs/canvas`, an optional dependency; without it pages are left to the browser. Letters, notes,
  image masks, soft masks and tiled patterns are refused.

Measured against Chrome (SSIM, public files): SVG 1 078 of 1 081 drawn files at least 0.985, 119 refused; Lottie 98 of 100
files drawn, the worst of four frames at least 0.985 for 86 and at least 0.95 for 97 (thin edges differ; the other is a nearly
empty frame); PDF 72 of 710 test files drawn, all at least 0.985.

## Refusals

Texts: `vertical-text`, `small-caps` (letters whose capitals the font lacks), `optical-kerning`, `manual-kerning`, `tsume`,
`synthetic-face`, `tab-character`, `soft-hyphen`, `control-character`, `justified-ideographs`, `first-line-indent`,
`broken-word`, `expression` (not bound yet), `too-long`, `adjusted-kerning`, `behind-camera`, `installed-font`. Captions:
`caption-markup`, `system-font`. Shapes: `blend-mode`. Files: `svg-feature`, `svg-unreadable`, `lottie-feature`, `pdf-feature`,
`media-failed`, `file-missing`. Any: `font-missing`, `font-file`, `font-axes`, `invalid-request`, `text-too-long`,
`picture-size`, `out-of-memory`, `internal`, `crashed`. HTML and generators are not drawn (`unsupported-kind`).

## Tests

- `apps/engine/test/raster.test.ts`: goldens (`JASPER_BLESS=1` rewrites them), fuzzed scenes, a killed process, the routes.
- `raster-text.test.ts`: expressions and installed fonts. `raster-media.test.ts`: files, from a project's clip to its refusal.
- `JASPER_RASTER_ORACLE=1 pnpm exec vitest run apps/engine/test/raster-chrome.e2e.test.ts`: every case against Chrome.
- `REMOTION_E2E=1 pnpm exec vitest run apps/engine/test/raster-looks.e2e.test.ts`: every factory look and title template, letters
  from here and the look from the frame program, against Remotion stills.
- `cargo test --release` in `native/raster`.
- After a change of `Cargo.lock`: `node scripts/crate-notices.mjs`, then `pnpm notices`.
