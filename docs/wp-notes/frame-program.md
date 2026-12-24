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
| Pictures made elsewhere: text, captions, shapes, HTML, motion graphics | `planner/bakes.ts`; the caller's `BakePlanner` says where the ink is and what the content key is |

`packages/compositions` re-exports the planners it used to own.

## What keeps a frame cheap

- **Moves add up.** Motion, Transform, S_Shake (without motion blur, wrap or colour split), flips and fades collect in one
  affine map and an opacity. The picture is sampled once, when a shader needs it or when it reaches the frame. When the
  canvas would cut something off that is still in view, the picture is drawn there first.
- **Passes draw their region.** The region starts at the ink of the source and grows by the `reach` of each effect; it is
  cut to what later passes and the frame can show.
- **Hidden layers are skipped** under an opaque one that covers the frame.
- **Effects of a reduced preview** (`scale` below 1) run at the size a layer is shown when all of them are local. At full
  size they never do: measured on real frames, edges came out up to 8 % softer (gradient energy), so the 17 % fewer
  pixels were not worth it.

## Differences from the browser renderer

- Resampling is the GLSL's own, not Skia's. The golden scenes that rotate or shrink pictures compare with the wider
  tolerances listed in `packages/compositions/test/frame-program-gl.test.ts`.
- Effect canvases grow by whole pixels. The old fractional offset resampled a layer before its glow; `fx-glows` was
  re-blessed for it, in both renderers.
- The display transform of the Program monitor is not part of the picture.

## Refused

`frame.unsupported` names the clip, the feature and the reason. Refused now: Advanced 3D, effects and transitions without
a shader, offline or unreadable media of an effect, roto objects without a matte for the frame, a track that is its own
matte, nesting deeper than the limit, blending of variable-frame-rate media whose timestamps are not known, 3D runs whose
pictures do not fit one texture, and any picture the `BakePlanner` refuses. The caller decides between another renderer
and an error; it never drops the feature.

## Checks

- `packages/frame-program/test`: what the planner promises (regions, folding, repeats, refusals, transport).
- `packages/compositions/test/frame-program-gl.test.ts`: the golden scenes drawn from their programs in WebGL2.
- `node --experimental-transform-types packages/frame-program/scripts/catalogue-programs.ts > programs.jsonl`: every
  effect and transition at its defaults and with each option and flag changed alone. `jasper-render compile` reads it.
- `node --experimental-transform-types packages/frame-program/scripts/plan-project.ts <project.jasper> <sequence>`: time
  per frame, passes and shaded pixels of a real project, with placeholders for text.
