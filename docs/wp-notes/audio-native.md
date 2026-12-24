# Audio decoding, mixing and delivery speed (audio-native)

## Shared source decoding

`apps/engine/src/audio/source-pcm.ts` decodes a source stream once per 30 s chunk at the mix rate; every clip cut from
it reads those chunks (`ClipDecoders`, used by `renderPass1` and `renderStems`).

- **Head of a clip.** The mixer used to start one decoder per clip at the cut itself. MP3 and AAC frames overlap the
  frame before, so the first 25–50 ms after such a start were silence or wrong samples (measured on the two real
  projects: 28–47 ms, only clips from MP3 and from 44.1 kHz AAC). A chunk is decoded from 1 s before its first sample
  and cut by sample count, and `clipDecodeArgs` (clips with their own decoder) reads from a whole second at least 1 s
  before the span. Test: `apps/engine/test/audio-clip-head.test.ts`.
- **Which clips share.** Rate 1, forwards, not re-interpreted, 1 / 2 / 6 channels, from containers whose timestamps are
  exact to the sample (mov/mp4, wav, w64, mp3, flac, ogg, aiff, caf). The others keep their own ffmpeg.
- **Joins of chunks.** A chunk carries 256 samples of the next; where two decodes of one instant differ (AAC with
  perceptual noise substitution draws random noise) the reader cross-fades over them. Decodes that agree join exactly.
- **Late audio.** A stream that starts after its file keeps the delay (`first_pts=0`). Before, a clip from the file's
  start dropped it and played that much early.

## One sound render at a time

Sound Check and listen jobs each render the whole mix (several stems). They run one at a time
(`SERIAL_JOB_GROUPS`, `jobs/types.ts`), and the same request of the same document revision joins the job that is queued
or running (`soundJobKey`, `routes/sound-design.ts`). A check of a proposal is never joined: the proposal can change
while the document's revision does not.

## The native engine

`native/audio` is `jasper-audio`, a separate process built by `pnpm audio:build` (optional; packaged in
`resources/bin`). `renderMixdown` starts `jasper-audio session` for a render, hands it the mix as plain numbers
(`audio/native/job.ts` → `job.rs`) and asks for the mix, delivery passes, WAVs and encodes, one JSON line each
(`session.ts`, `main.rs`). `solveDelivery` stays the one place that decides gains and ceilings; the process is its
`engine`. `MixdownResult.engine` and the export's log name the engine that rendered and what it did not do itself.

- **Same sound.** Doubles for arithmetic and floats for storage as in the JavaScript mixer, no fused multiply-add.
  `apps/engine/test/audio-native.test.ts` compares both engines sample by sample (< 2e-7) and through the delivery.
- **JavaScript fallback for the whole mix**: no binary, `JASPER_AUDIO=off`, several ranges joined, effects on a strip,
  expressions or roving keyframes on a lane, measurements under 10 s, or any failure of the process.
- **JavaScript stem for one clip**: generated sounds, effects without an `AudioKernel` (`audio-fx/core/effect.ts`) or
  with keyframes (a `mute` that comes and goes is native: `onlyGain`), and effects on more than 64 M samples. The clip
  is rendered alone, once, and its file is kept.
- **Bounded memory.** The mix is computed in blocks of 65 536 samples; at most 500 MB of computed blocks are kept and
  the others are computed again. Decoded audio is in files the process reads by position.
- **Exact blocks.** The limiter runs blocks side by side from a guessed state and repeats a block whose real start
  state differs, until every block starts from the state the one before it ended in: the output equals one run.
- **AAC in pieces.** AAC-LC in stereo or mono at up to 48 kHz is encoded in pieces of 188 frames (4 s) side by side, each
  with 24 frames of lead-in and 8 of overlap. Two pieces join only at a frame where both encodes chose the same window
  sequence and shape; else they are encoded again as one. Every decoded block outside a join is bit-identical to its
  piece's own decode, and the error in the join block is not larger than in its neighbours (`joins_are_exact`). Other
  codecs, 5.1 and resampled deliveries go through one ffmpeg.
- **Untrusted input.** The job is checked before anything runs (`Job::check`): sizes, indices, finite numbers, strip
  order. `hostile_jobs` mutates thousands of jobs; each is refused or renders.
- **Waveforms stay in ffmpeg and the worker.** 20 minutes of stereo AAC: ffmpeg alone 1.4 s, the whole waveform 2.0 s
  (best of three, shared 16-core host at load 16). A native reducer could save a part of the last 0.6 s, once per import.

## Decoded audio on disk

`<cache>/audio-pcm/<key>/<k>.f32` (`audio/pcm-files.ts`, `files.rs`): 30 s of interleaved float samples each, named by
the source's path, size, time, stream and rate, with a footer that tells a file cut short. Both engines read and write
them; without the binary the JavaScript mixer uses them too.

- Limit 8 GB (`PCM_CACHE_BYTES`, the kind's own default in the cache settings), least recently used first.
- An import fills them after the waveform (`fillPcm`): at most 1 GB per file, only with 10 GB of disk left, and not once
  the folder holds twice its limit. The first export then decodes nothing.
- A clip with effects is kept as rendered, named by what it plays and the numbers of its effects.

## What a render leaves for the next

A render that asks for it (`keep`) leaves `audio-pcm/<programme>/mix.pack` (`pack.rs`): loudness blocks, limiter states,
AAC pieces and decoded checks, each named by a hash of the samples or settings it comes from. Entries carry a checksum,
the most recently used stay, 128 MB at most. A render computes only what has no entry.

- **The gain stays after an edit.** The pack notes the gain, ceiling and correction the last delivery chose. A later one
  tries them first and keeps them when that pass is within ±0.1 LU of the aim and its encode passes the same checks;
  otherwise the search runs as if there were no note. Without this every edit would move the gain a little and nothing
  kept would fit. So the gain can differ by that tolerance from a render without a pack.
- **The encoded file alone** (`encodedOnly`): exports take the checked encode and no longer write the mix as a WAV.
- An edit that moves later clips (a ripple) moves the samples against the blocks, so everything after it is computed
  again. 5.1, other codecs and resampled deliveries keep no encoded pieces.

## Sound Check

`sound-design/check.ts` renders the mix it judges with `renderMixdown`, like the export, and measures each stem on a
measurement worker (`stem-meters.ts`: curves, clicks, presence, edges, profile and true peak in one read). With the
binary the stems come from one `jasper-audio` session per worker (`audio/native/stems.ts`), without it from the
JavaScript mixer. The report is the same either way. Stems of the same clips are measured once, clicks on a worker of
their own, and the cues are derived on the main thread while the workers measure. Trial fixes are checked against a
document verified once at the start (`verifyDocument`), not in full each time, and the samples around an edit are read
from the decoded files.

## Measured

A real 12-minute project (43 338 frames, stereo, 48 kHz) on a 24-thread PC with other work on it (load 25–33), sound
only, through `renderMixdown`. The JavaScript engine took about 81 s, and 137 s for the Sound Check.

| | −14 LUFS, AAC 256 kb/s | no loudness target, AAC |
|---|---|---|
| nothing decoded | 8.2 s (7.4 s at load 14–24, pieces of 8 s) | — |
| sources decoded, nothing kept | 7.0 s (5.3 s at load 14–24, pieces of 8 s) | 5.3 s |
| the same sound again | 0.28 s | 0.26 s |
| after the gain of one clip changed | 0.47–0.57 s | 0.39 s |

Encoding AAC is most of a first export (3.3 s at load 14–24, 4.9 s here, on every thread): the floor of any first export
with this encoder. `jasper-audio` held 813 MB at most. Sound Check: 4.9 s with the results of an export or an earlier
check, 7.2 s for the first in a process, 10–14 s with nothing kept.
