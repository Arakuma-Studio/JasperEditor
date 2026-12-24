# The preview engine

`packages/preview` draws the monitors' pictures with WebCodecs and WebGL2 in one worker, from the same frame programs as
the GPU export ([frame-program.md](frame-program.md), [gpu-render.md](gpu-render.md)). The Remotion Player stays under its
canvas: it is the clock, it plays the sound, and it draws what the engine refuses.

```
page                                                worker
usePreviewEngine ── snapshot delta, facts, view ──▶ Player: prepareRange → frame records
EngineFollower ──── play / pause / seek ──────────▶   DecodePool (WebCodecs) → FrameCache (YUV textures)
canvas (transferred) ◀── picture ─────────────────    Drawings, Pages, Stills (pictures from the engine)
refused stretches ◀──────────────────────────────     Executor (WebGL2) → Display (monitor transform)
```

| File | Does |
|---|---|
| `host.ts` | the page's end: canvas, worker, heartbeat; a lost worker is replaced, lost again within a minute it is `failed` and the Player draws everything |
| `delta.ts` | sends only the clips an edit made anew |
| `player.ts` | plans, wants, shows; reading of pixels; extra views |
| `clock.ts` | the frame due now, from the Player's uneven reports |
| `decode/pool.ts`, `frames.ts`, `upload.ts` | decoders per file and position; decoded frames by timestamp; planes to textures |
| `gl/*` | executor of the contract, YUV to RGB, display transform |
| `bake-plan.ts`, `pictures.ts`, `pages.ts` | texts, captions, shapes from `/api/raster`; captured web compositions from `/api/mg-bundles/pictures` |
| `refusals.ts` | which stretches the page draws, and why |

## What is shown when

- **Playing**: the frame of the Player's clock. Pictures are decoded and drawn ahead. One that is late is replaced by the
  scrubbing copy's, then by a finished older frame; after 45 late ones playback goes on with copies until it stops.
- **Moving playhead**: the copy, or a decoded picture within 1.5 s.
- **Standing**: the copy at once, then the exact picture of the original. `shown.exact` says which one is on screen.
- **An edit**: a new snapshot is prepared again; decoded frames, textures and compiled programs stay. A range plans one
  frame when it is asked for, so nothing else is planned again.
- **A drag**: `use-gesture-pictures.ts` builds the snapshot of the playhead's frame alone from the session's transient
  document, once per screen refresh, and `engine.setGesture` draws it as a range of its own. The Program monitor keeps the
  committed document meanwhile and only the transform handles follow. A gesture the engine cannot draw is reported
  (`gesture-refused`) and goes through the monitor's document as before.
- **The engine does not answer** (it restarts): requests of pictures and media are repeated until it does (`patient` in
  `shelf.ts`). What it answers with an error is a refusal.

A result drawn from stand-ins is never reused for a later frame (`RangeState.loose`): the paused frame would stay soft.

The Program monitor's engine starts with the route (`preview-engine/spare.ts`), while the project is still read.

Asking the native renderer for the paused frame (`POST /api/stills`) was tried and not adopted: 0.3 to 1.8 s a frame on a
loaded machine (7.6 s the first), slower than the exact picture the worker makes itself.

## Scrubbing copies

`apps/engine/src/derivatives/scrub.ts`: 540 lines, a keyframe every 8 pictures, H.264 of the graphics card, the file's own
timestamps, code values and orientation. Made for videos whose keyframes are more than 0.35 s apart, one at a time, after
5 s without input and not while playing. Cache kind `scrub` has its own budget (Preferences ▸ Media Cache). Monitor menu ▸
**Make Scrubbing Copies When Idle** turns them off. Without a hardware encoder none are made.

## What the browser still draws

A stretch the engine refuses is drawn by the Player with the reason in the monitor's corner (**Drawn by the browser**).
Everything else of the picture is not mounted in the Player (`RenderOptions.drawnElsewhere`); its sound is.

- Anime templates and motion graphics, and web compositions until each of their frames is captured
  ([idle-work.md](idle-work.md)).
- Clips `prepareRange` or the raster refuses, a text being edited in place, rendered preview files.
- Machines without WebGL2 or WebCodecs in a worker, and monitor menu ▸ **GPU Preview Engine** switched off.

## Other readers of the picture

Scopes, eyedropper and look thumbnails read pixels through `preview-engine/current.ts` (`readClip`, `sampleFrame`), which
falls back to the Player's layers where those draw. The trim and comparison monitors are **views** of the Program's
worker (`engine.view`): they share its decoded frames. The Source monitor has a worker of its own with a 256 MB cache.

## Known differences and limits

- A video the browser cannot decode (ProRes) is drawn from its proxy, 720 lines and 8 bits: a paused frame is softer than
  the export's.
- The export and the preview execute the same programs but not the same decoder or scaler of the graphics card: they are
  held to the parity limits of `scripts/perf/x100/compare.ts`, not to equal bytes.
- Tried for scrubbing over web compositions and not kept, as results with and without them overlapped: the newest
  requests first, the nearest captured picture meanwhile, and compiling the programs of later clips when idle.
- Every monitor pixel passes through the browser's GPU process: other work of the graphics card shows as late frames.
