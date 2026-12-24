# Frame programs (`packages/frame-program`)

A frame program is a finished video frame written as an ordered list of GPU passes over named sources. The contract, with
the pixel rules every executor follows, is `src/contract.ts`; its byte form is `src/transport.ts`. This note says how the
planner gets there and what it promises.

## Planning

`prepareRange(snapshot, options)` does what is constant per clip once. `frame(n)` returns the passes of one frame, and
`same: true` when they equal those of the frame before. A range is independent of every other one, so a long export is
planned in parts on several threads (`scripts/plan-project.ts --workers N`).

| Step | File |
|---|---|
| Stack of a frame: layers, adjustments, transitions, nests, track mattes | `planner/scene.ts`, over `fx/flat-plan.ts` and `fx/composite-plan.ts` |
| Picture of a clip at a moment: source frame, frame blending, optical flow | `planner/source.ts`, `planner/media.ts` |
| Effects, masks, crops and grading of a clip | `planner/chain.ts`, over `fx/plan.ts` |
| Moves and fades that wait to be drawn | `planner/placed.ts` |
| Classic 3D layers | `planner/classic3d.ts`, `three-d/` |
| Advanced 3D: shadow maps, layers, solids, models, environment, glass, depth of field, glints, tone mapping | `planner/advanced3d.ts`, `three-d/advanced.ts`, `three-d/hdr.ts` |
| Generators, solids and gradients | `planner/source.ts` |
| Pictures made elsewhere: text, captions, shapes, HTML, motion graphics | `planner/bakes.ts`; the caller's `BakePlanner` says where the ink is and what the content key is |

`packages/compositions` re-exports the planners it used to own, and its WebGL2 renderer of Advanced 3D reads the shaders
and numbers of `three-d/advanced.ts` and `three-d/hdr.ts` from here.

## What the host gives

`PlanAssets` are optional functions. Without the one a frame needs, the feature is refused.

| Hook | For |
|---|---|
| `baked(request, index)` | Pixels of a text or shape while planning: its outline becomes a solid |
| `model(mediaId)` | A parsed model and the pixels of its textures |
| `panorama(mediaId)` | Linear pixels of an HDR environment |

`PlanOptions.preview` lets the "Draft 3D" setting count. An export must not set it.

`PlanOptions.transparent` leaves the background of the sequence out, like `transparentBackground` of the composition: blend
modes, adjustment layers and stencils work on nothing, and the output keeps the alpha of the stack, premultiplied. The
executor has to be told as well, or it shows the picture over black. The scenes `alpha-*` compare it with Remotion.

## Version 2: draw lists

A stream says version 2 only when a document uses the Advanced 3D renderer; every other stream has the bytes of version 1.
A draw list is one pass whose record carries draws: a mesh (or the covering triangle), a viewport, depth use, polygon
offset, inputs and values. The executor owns the multisampled buffers and the depth buffer; what leaves the pass is a
resolved texture, or a `depth24` texture for shadow maps and depth of field. Clip space has y down like everything else in
a program (`cameraClip(…, down)`), so triangles near a silhouette fall on other samples of a pixel than in the WebGL2
renderer of `packages/compositions`, which draws upwards.

Executors: `native/render/crates/jasper-render/src/render.rs` (`Renderer::list`) and, for tests,
`packages/compositions/test/frame-program-gl/entry.ts`. `native/render/crates/jasper-render/tests/list.ts` holds three
small frames with known pixels.

## What keeps a frame cheap

- **Moves add up.** Motion, Transform, S_Shake (without motion blur, wrap or colour split), flips and fades collect in one
  affine map and an opacity. The picture is sampled once, when a shader needs it or when it reaches the frame. When the
  canvas would cut something off that is still in view, the picture is drawn there first.
- **Passes draw their region.** The region starts at the ink of the source and grows by the `reach` of each effect; it is
  cut to what later passes and the frame can show.
- **Copies say so.** A pass that only copies its first input to have a target of its own carries `copy`. An executor takes
  the input over when nobody else reads it (the native one does).
- **Results are kept by `key`** between consecutive frames, also those of draw lists: an environment is prefiltered once.
- **Hidden layers are skipped** under an opaque one that covers the frame.
- **Effects of a reduced preview** (`scale` below 1) run at the size a layer is shown when all of them are local. At full
  size they never do: measured on real frames, edges came out up to 8 % softer (gradient energy), so the 17 % fewer
  pixels were not worth it.

## Differences from the browser renderer

- Resampling is the GLSL's own, not Skia's. The golden scenes that rotate or shrink pictures compare with the wider
  tolerances listed in `packages/compositions/test/frame-program-gl.test.ts`.
- A picture shown at less than half its size is read with mipmaps and four taps, not one.
- Text and vector pictures are baked at the size Motion shows them, so an enlarged title is sharp.
- A frame that is moved twice (Motion, then an effect such as S_Shake) is resampled once: it is sharper than before.
- Media matted with a colour are un-matted before filtering.
- Passes that need more than 8 bits (linear light, PQ, 10-bit and deeper sources) are 16-bit floats.
- Effect canvases grow by whole pixels. The old fractional offset resampled a layer before its glow; `fx-glows` was
  re-blessed for it, in both renderers.
- The display transform of the Program monitor is not part of the picture.

## Refused

`frame.unsupported` names the clip, the feature and the reason. Refused now: Advanced 3D solids from a text or shape whose effects or masks change its
outline (a look that only paints the letters keeps it: `lookKeepsAlpha`), 3D models, panoramas and environment pictures the host cannot read, shadow maps that do not fit one texture,
effects and transitions without
a shader, offline or unreadable media of an effect, roto objects without a matte for the frame, a track that is its own
matte, nesting deeper than the limit, blending of variable-frame-rate media whose timestamps are not known, 3D runs whose
pictures do not fit one texture, and any picture the `BakePlanner` refuses. The caller decides between another renderer
and an error; it never drops the feature.

## Checks

- `packages/frame-program/test`: what the planner promises (regions, folding, repeats, refusals, transport).
- `packages/compositions/test/frame-program-gl.test.ts`: the golden scenes drawn from their programs in WebGL2.
- `packages/compositions/test/frame-program-three-d.test.ts`: Advanced 3D scenes against the WebGL2 renderer of
  compositions, in one browser. Only silhouettes differ (42 to 56 dB; solids with bright edges 39 dB).
- `cargo test --release -p jasper-render` in `native/render`: the native executor on known frames of both versions.
- `node --experimental-transform-types packages/frame-program/scripts/catalogue-programs.ts > programs.jsonl`: every
  effect and transition at its defaults and with each option and flag changed alone. `jasper-render compile` reads it.
- `node --experimental-transform-types packages/frame-program/scripts/plan-project.ts <project.jasper> <sequence>`: time
  per frame, passes and shaded pixels of a real project, with placeholders for text.
