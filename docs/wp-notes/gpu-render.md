# Exports on the GPU renderer (path `gpu`)

`apps/engine/src/export/gpu-render/`. Frames are planned as frame programs ([frame-program.md](frame-program.md)) on
threads and drawn and encoded by one long-lived `jasper-render` process (`native/render`). Texts and shapes come from
`jasper-raster` ([raster.md](raster.md)), compositions from the frame store of the web capture
([web-capture.md](web-capture.md)).

| File | What it does |
|---|---|
| `eligible.ts` | what depends on the output alone: `gpuRefusal` (named reason or null), `gpuEncoder` |
| `plan.ts`, `plan-worker.ts`, `plan-pool.ts` | the messages of a piece, on a planning thread; what no program can draw, by name |
| `process.ts`, `protocol.ts` | the process: start, jobs, cancel, structured errors, start again after it died |
| `service.ts` | `GpuRenderService`: `state()`, `pieces()`, `encodeFile()`, `stills()` |
| `../ahead.ts` | chunks of the next export, drawn while the editor is idle |

## Choice

`planExport` takes the path for `engine: 'auto'` when the machine can (`state()`: both binaries, CUDA, NVIDIA OpenGL,
NVDEC and NVENC) and `gpuRefusal` is null. Refused by name: alpha, non-square pixels, 10-bit and HDR or converted colour,
a file larger than the sequence, another aspect ratio or frame rate, encoders whose chunks do not join by copy, hardware
encoders other than NVENC. `engine: 'gpu'` refuses instead of taking another path.

What single clips need is only known when their frames are planned. A piece that cannot be drawn (an unsupported effect,
interlaced footage, an image sequence, a layered picture, a fault of the renderer) is planned again without the GPU and
drawn on that path into the same file; the result carries the warning `GPU_REFUSED` with frames and reasons. For NVENC
exports such a piece is rendered to ProRes 4444 and encoded by `jasper-render`, so all pieces have the same parameter
sets. When every piece is refused, the export runs on the other path as a whole.

## An export

1. The export is cut into the chunks of the segment cache ([export-segment-cache.md](export-segment-cache.md)); those on
   disk are copied. Exports under 10 s are cut too but not kept.
2. Neighbouring missing chunks form runs of up to 30 s. One run is planned while two are drawn, so the GPU does not wait.
   Inside a run the decoders and the encoder go on; a new file with a key frame starts at each cut.
3. Each file is checked (frame count, constant rate, key frame), stored and joined with the sound by stream copy.

A device or process fault is tried once more; after that the run is split and only the faulty piece goes to the other
path. Cancelling ends the process's job, not the process.

## Rendering in advance

An export of the whole sequence or of its in/out range on this path is remembered per project
(`<appdir>/renders/.last/`). After an edit is saved and the editor is idle ([idle-work.md](idle-work.md)), the chunks
that such an export would miss are drawn at background priority, nearest to the playhead first. Preferences ▸ Media Cache
▸ Render in advance turns it off. The segment cache's limits (14 days, 10 GB) bound it. Pieces the GPU refuses are left to
the export.

## Switches

- `JASPER_GPU_RENDER`: `0` = never; `software` or `any` = any OpenGL device, without NVENC (tests).
- `JASPER_RENDER`, `JASPER_RASTER`: the programs. Build: `pnpm raster:build && pnpm render:build`.
- `JASPER_GPU_MEMORY_MB`: limit of textures per range worker (default 1536). With less than 7.5 GB free on the card at the start, one range is drawn at a time.
- `JASPER_GPU_PLAN_WORKER=off`: plan on the engine's thread.

## Differences from the other paths

- ProRes 4444 clips with an effect keep their source colour. The FFmpeg path draws them darker as soon as any effect is
  on the clip: source `1a1a1e` became `131318` (measured on one project clip).
- NVENC gets the preset, constant quality and GOP FFmpeg would get.

## Tests

`apps/engine/test/gpu-render.test.ts` runs real exports on software OpenGL (skipped without the two binaries): the picture,
tags and frame count of the FFmpeg path, a refused clip inside the file, a renderer killed in the middle, chunks drawn in
advance, a still with text. NVENC and NVDEC only run on a machine with an NVIDIA card.
