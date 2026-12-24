# Encoded-segment cache of exports

`apps/engine/src/export/segment-cache.ts` (cuts, keys, files), `range-renderer.ts` (what draws the chunks),
`ExportService.renderCached` (choice, join). An export after an edit renders the chunks the edit touched and copies the
rest; a cancelled or failed export keeps the chunks it finished.

## How it works

1. **Cuts.** `exportChunks` cuts the whole sequence, whatever range is exported, at boundaries between render segments
   (`previewSegments`). A boundary is a cut when the hash of the clips on both sides is the lowest within the shortest
   chunk length around it, so a cut depends only on its neighbourhood: an insert, trim or ripple leaves the cuts further
   on where their clips are. Longer stretches are cut again (default 2–10 s). Where a Remotion span of a routed export
   starts or ends there is always a cut.
2. **Keys.** SHA-256 of: the render hash of each segment shown and the part of it shown; media key, fingerprint, size and
   time of the files drawn; SHA-256 of the font files of the fonts used and of what templates load; picture settings of
   the output and the encoder; sequence settings; the renderer's identity (the engine's code, FFmpeg, and for hybrid
   exports the compositions bundle, browser and GL). Not in the key: the position in the sequence, the export's length,
   its sound.
3. **Rendering.** `RangeRenderer.renderRanges(ctx, planned, ranges, done)` draws the missing chunks, each into a file of
   its own that starts with a key frame. It is the native composite (`runNative` in piece mode: neighbouring
   missing chunks share the segment scheduler, memory budget and GPU fallback of any export) or the GPU renderer
   ([gpu-render.md](gpu-render.md)). Its `id` keeps the chunks of each apart.
4. **Files.** `<appdir>/cache/export-segments/<key>/{picture.mp4|mov, meta.json}`, written in a `.partial-` directory,
   fsynced, renamed. A chunk is kept only when its packets are exactly its frames on a constant grid, its media files did
   not change meanwhile and nothing degraded it. One with a wrong size or unreadable metadata counts as missing.
5. **Join.** Stream copy, with timestamps set again on the export's own grid (exact at 29.97 fps with B-frames) and the
   export's own sound. Chunks whose codec parameter sets differ are not joined: the export renders as one.

The cache service owns the clean-up (kind `export-segments`: 14 days, 10 GB, least recently used first). An export pins
the chunks it copies. `JASPER_EXPORT_SEGMENT_CACHE=0` turns the cache off; `<min>-<max>` sets the lengths in seconds and
applies to exports of any length (default: only those of 10 s or more). A fixed `JASPER_EXPORT_SEGMENTS` turns it off.
The job result says `reusedFrames`; the job log says how many chunks were copied.

## Measured

User's PC (24 threads, RTX 3080 Ti), 1080p60 project with 1 458 render segments, frames 9000-10800 (30 s) of an `auto`
hybrid export with sound, layer bakes warm; one run, load average 22-32 from other work:

| Export | Whole job | Frames copied |
|---|---:|---:|
| continuing an interrupted one | 16.3 s | 1 556 of 1 800 |
| unchanged project | 5.4 s and 5.2 s (the sound mix is 4.3-4.5 s of it) | 1 800 |
| one text clip turned off | 9.9 s | 1 606 |

The interrupted export was stopped after 172 s at 88 % (load 33-49), so there is no complete uncached time to compare
with. Chunk keys: 0.84 s for a new document, 0.03 s for a known one.

## Limits

- Not cached (they render as before): GIF, alpha, non-square pixels, another frame rate than the sequence's, several
  joined ranges, smart render, Use Previews, whole-Remotion exports.
- All faces of a font family used in the sequence are in the keys of the chunks with that font: adding a weight renders
  them again.
- The plan's `pipeline.segments` describes the export without the cache.
- Rate control restarts at each chunk, as it does at the joins of parallel segments.

## Tests

`apps/engine/test/segment-cache.test.ts` (cuts as properties, keys, damaged files), `export-segment-cache.test.ts` (real
exports: nothing encoded for an unchanged project, only the edited chunks after an edit, a failed export's chunks reused, SSIM against a whole render at
every frame, times at 29.97 fps, ProRes frames identical to a whole render), `cache.test.ts` (size limit).
