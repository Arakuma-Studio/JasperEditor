# Native trackers

`jasper-track` (`native/track`, Rust) runs the planar, point and mask trackers, the Warp Stabilizer analysis, the 3D
Camera Tracker, the measures of Scene Edit Detection and the saliency of Auto Reframe: one process per job.

| Part | Where |
|---|---|
| Process, job and results | `native/track/src/main.rs`, `apps/engine/src/tracking/native.ts` |
| Planar, point, mask | `planar.rs`, `point.rs`, `mask.rs` ← `apps/engine/src/tracking/service.ts` |
| Warp analysis | `warp.rs` ← `apps/engine/src/gaps/warp-analysis.ts` |
| Camera | `camera/` ← `apps/engine/src/camtrack/service.ts` |
| Scene measures | `scenes.rs` ← `apps/engine/src/time/scene-frames.ts` (which frames become cuts stays in `@jasper/project`) |
| Subjects | `subject.rs` ← `apps/engine/src/gaps/reframe.ts` (faces stay in the engine) |

Build: `pnpm track:build` (needs cargo). `JASPER_TRACK` names another binary; `off`, no binary or one of another protocol
runs the JavaScript / OpenCV.js trackers. The engine writes FFmpeg's command lines; the process only starts them.

## Rules

- **The same algorithm as the JavaScript tracker**, whose methods keep their names (`klt-homography@2`, `mask-klt@1`…).
  Change both, or the results stored in projects stop being comparable.
- **The same bits on any number of threads and on any x86-64**: work is split into blocks of a fixed size whose sums are
  added in order, no fused multiply-add, AVX2 and baseline compiled from one body (`simd.rs`), random sequences seeded per
  frame.
- Speculative work (focal lengths of the golden-section search, RANSAC rounds) may run ahead; it is consumed in order.
- A frame's sections last tens of microseconds, so they run on `team.rs`, whose threads spin before they sleep. Rayon
  prepares and finishes frames. No rayon work inside a `OnceLock`: a stolen task that enters it again waits for itself.

## Against the JavaScript trackers

`apps/engine/test/tracking-native.test.ts` holds them together on the fixtures: 0.02 px for planar, mask and warp (measured
≤ 0.002), scene scores equal, subjects within 1e-6. The camera solve ends at a slightly different minimum: on the
fixture 0.253 px mean error against 0.251, focal length 557.9 against 558.4 px (truth 560).

The oracles of the tracker tests are the accuracy contract. On footage where the outline holds no plane or texture, the two
follow each other for some tens to hundreds of frames, then drift apart: rounding decides which corners enter a fit, and
neither result is right. They lose the same frames.

Point patches above 31 tracking px stay on OpenCV.js.

## Speed

`node --import tsx scripts/perf/tracking.ts [--media clip --frames n]`, with `JASPER_TRACK=off` for the JavaScript path;
`--out` and `--compare` for the difference. Following a feature is a chain from frame to frame, so a tracker ends at the time
of the decoder plus that chain. The GPU and the hardware decoder were not used: FFmpeg's software decode is already what
the point tracker, the warp analysis, scenes and reframe wait for.
