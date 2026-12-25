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
NVDEC and NVENC) and `gpuRefusal` is null. Refused by name: non-square pixels, a file larger than the sequence, another
aspect ratio or frame rate, encoders whose chunks do not join by copy, hardware encoders other than NVENC, 10-bit H.264,
and stills that are transparent or not Rec. 709. The plan then has the note `GPU_REFUSED` with the reason; when the
machine cannot (no card, no program, a program of another version), the job log says why. `engine: 'gpu'` refuses instead
of taking another path.

Colour: 10 bits, wide gamut and HDR (HEVC Main 10, ProRes) are drawn at 16 bits per component and converted by the same
table as on the other paths (`color/output.ts`). Transparent ProRes 4444 leaves the sequence's background out.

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
path. Cancelling ends the process's job, not the process. A full disk ends the export (`DISK_FULL`). `hello.protocol` must
be the engine's `PROTOCOL`: a program of another build is not used.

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

- Gaussian Blur has σ = Blurriness on every path. The compositions drew it twice on a clip, as CSS and as an SVG filter
  (σ × √2), unless it repeated the edge pixels, blurred one direction or came before a colour effect. Checked by
  `crop-order-parity.e2e.test.ts`, on the FFmpeg and GPU paths.
- ProRes 4444 clips with an effect keep their source colour. The FFmpeg path draws them darker as soon as any effect is
  on the clip: source `1a1a1e` became `131318` (measured on one project clip).
- Edges of keyed clips are those of the Program monitor. Stills drawn at c90006076 had softer ones: 3.9 % of the pixels
  over 3/255 from the compositions' picture, this path 0.02 % (three frames of the project, largest difference 11).
- NVENC gets the preset, constant quality and GOP FFmpeg would get.

- The renderer gives the same bytes for the same document, whatever was cached: the encoder starts again at each file.
  Checked on eight stretches of 50 s, each exported five or six times with no chunk cached (alone, twice again, two
  exports at once, 400-500 MB of textures; load 14-29): 452 chunks and 48 files compared, no difference.
- **Newly captured web compositions are not always the same.** Four whole exports with an empty frame store: 13 of 573
  chunks differ from the first export's, all inside compositions. Most by 1-2/255 on some hundred pixels of the entrance
  animation; in 2 of 33 captures one frame is visibly wrong (a word without its glow). Captures made alone or in pairs were equal
  (10 of 10). Exports that find the frames in the store repeat exactly.
- `prores_ks` keeps its rate search. A fixed quantiser (`-q:v 4`) is faster and smaller on smooth pictures (110 against
  169 Mb/s) but has no limit on noisy ones: 628-926 against 229-233 Mb/s (1080p30, 422 HQ, 24 synthetic frames).

## Measured

User's PC, 10 s ranges (600 frames 1080p60, H.264), each group of both paths in one hold of the machine-wide lock, one run
each, load average 4-14. Seconds from the request to the file, new path / FFmpeg path of the same code:

| Range | nothing cached | one subtitle changed | unchanged |
|---|---|---|---|
| cuts and subtitles | 5.8 / 18.3 | 5.4 / 12.2 | 1.9 / 1.4 |
| pictures | 11.7 / 58.5 | 3.6 / 7.8 | 1.4 / 1.7 |
| keyed clip | 8.9 / 88.0 | 3.4 / 20.2 | 1.4 / 1.8 |
| damage effect | 5.2 / 85.1 | 3.6 / 27.2 | 1.4 / 1.8 |
| adjustment layers | 4.9 / 113.1 | 3.8 / 31.5 | 1.4 / 1.8 |
| composition card | 10.9 / 55.3 | 3.1 / 11.0 | 1.4 / 1.5 |

A still: 0.9-2.0 / 3.3-6.6 the first time, 0.8-0.9 / 1.2-2.5 again. The whole project:
[export-segment-cache.md](export-segment-cache.md).

## Tests

`apps/engine/test/gpu-render.test.ts` runs real exports on software OpenGL (skipped without the two binaries): the picture,
tags and frame count of the FFmpeg path, a refused clip inside the file, a renderer killed in the middle, chunks drawn in
advance, a still with text. NVENC and NVDEC only run on a machine with an NVIDIA card.

Run by hand on the user's PC (3 000 frames, H.264): cancelled after 4 s (ended 0.3 s later, 389 frames kept for the next
export), the engine killed in the middle (the job is `INTERRUPTED` and its retry goes on from the kept chunks), a second
export with a changed text started during the first (each shows its own document), a changed byte in a cached chunk (drawn
again, the same file), no program and a program of another version (the other path). HEVC 8 and 10 bit, PQ, HLG, Display P3: tags and
mastering boxes with ffprobe, pictures against ProRes. Encoded quality against the uncompressed picture, 240 frames:
SSIM 0.9926 at 37.0 Mb/s, the FFmpeg path 0.9921 at 36.7 Mb/s.

Not run: a full disk under the whole engine (only in the renderer's own tests).
