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
- **JavaScript fallback for the whole mix**: no binary, `JASPER_AUDIO=off`, effects on a strip, expressions or roving
  keyframes on a lane, measurements under 10 s, or any failure of the process.
- **Several ranges joined** (`audio/pieces.ts`, `parts` of the job) render natively with the same join fades. A clip cut
  by the start of a range plays its effects and time stretch from its own start, as in the whole sequence; the
  JavaScript mixer starts them at the range.
- **JavaScript stem for one clip**: generated sounds, effects without an `AudioKernel` (`audio-fx/core/effect.ts`) or
  with keyframes (a `mute` that comes and goes is native: `onlyGain`), and effects on more than 64 M samples. The clip
  is rendered alone, once, and its file is kept.
- **Bounded memory.** The mix is computed in blocks of about 65 536 samples; at most 500 MB of computed blocks are kept and
  the others are computed again. Decoded audio is in files the process reads by position.
- **Exact blocks.** The limiter runs blocks side by side from a guessed state and repeats a block whose real start
  state differs, until every block starts from the state the one before it ended in: the output equals one run.
- **AAC in pieces.** AAC-LC in stereo or mono at up to 48 kHz is encoded in pieces of 188 frames (4 s) side by side, each
  with 24 frames of lead-in and 8 of overlap. Two pieces join only at a frame where both encodes chose the same window
  sequence and shape; else they are encoded again as one. Every decoded block outside a join is bit-identical to its
  piece's own decode, and the error in the join block is not larger than in its neighbours (`joins_are_exact`). Other
  codecs, 5.1 and resampled deliveries go through one ffmpeg.
- **Encoder.** ffmpeg's `twoloop` coder stays. `-aac_coder fast` would encode several times faster, but its noise lies
  higher over the masking threshold: on 90 s excerpts of a real mix the mean noise-to-mask ratio is 14.1 dB against
  4.5 dB at 256 kb/s and 13.5 against 11.4 at 192 kb/s (3.7 against 4.9 only at 320 kb/s, with a larger file).
- **No synthesised noise (PNS) from 192 kb/s.** AAC exports of 192 kb/s per pair of channels and more are encoded with
  `-aac_pns 0`. With PNS a decoder replaces noisy bands by its own random numbers, which depend on everything decoded
  before: a check in pieces measured −1.24 dBTP where ffmpeg found −0.8 in the whole file, and one stream decoded from
  eight starts gave peaks from −1.56 to −1.01 dBTP. Without it every start decodes to the same samples. Three 10–40 s
  excerpts at 192 and 320 kb/s (ffmpeg 7.1.5): the size stays within 1 %, the signal-to-noise ratio at 4–16 kHz rises by
  0.2 to 4.5 dB, and below 4 kHz it moves by −1.3 to +0.4 dB. The level of 60 pairs of tones is off by at most 0.14 dB at
  192 kb/s (0.07 with PNS) and 0.01 from 256 on; at 128 by 0.6 dB (0.13 with PNS). So lower rates keep PNS and go
  through one ffmpeg, encoded and measured whole; another decoder's peaks can still differ there.
- **Cancelling.** A session is not killed: its stdin ends, it stops within one block or encoded piece, writes what it
  finished and ends. It is killed when it is still there after 5 s.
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

- **An edit that moves the rest keeps it.** Names say what a block plays relative to itself, not where it lies
  (`plan.rs`). For the blocks to hold the same clips again after a move, the grid starts anew at *anchors*: clip starts
  picked by a hash of what they play, at least 131 072 samples apart. The limiter's state is kept in the order of its
  delay lines, energies and peaks per part of 100 ms and 10 ms that a video frame is a multiple of.
- **AAC frames move with the sound.** A cut that is no multiple of 1024 samples would put the rest in other frames. The
  stream begins with up to 1023 samples more of silence, cut by the edit list, in the phase most of the programme had
  before (`phase_of`; the last 8 phases of each anchor are remembered). A cut in the middle leaves two parts in
  different phases, and the smaller one is encoded again: the worst case is half of the encoding.
- So the encoded bytes can depend on earlier renders of the programme; the decoded sound differs by the codec's own
  noise. A second render of the same document gives the same bytes.
- Reuse needs a frame of whole samples: at 29.97 fps only moves by a multiple of 5 frames keep blocks. A
  delivery with corrections of single 10 ms stretches searches again after a move: they are noted by their place.
- **The gain stays after an edit.** The pack notes the gain, ceiling and correction the last delivery chose. A later one
  tries them first and keeps them when that pass is within ±0.1 LU of the aim and its encode passes the same checks;
  otherwise the search runs as if there were no note. Without this every edit would move the gain a little and nothing
  kept would fit. So the gain can differ by that tolerance from a render without a pack.
- **The encoded file alone** (`encodedOnly`): exports take the checked encode and no longer write the mix as a WAV.
- 5.1, other codecs and resampled deliveries keep no encoded pieces.

## Made in advance

While the editor is idle ([idle-work.md](idle-work.md)) two jobs run one after the other, at nice 19 on two threads:

- `export-sound` (`export/sound-ahead.ts`) renders and encodes the sound as the project's last export did (the export
  dialog's AAC 256 kb/s for a project never exported): sources, clip stems, blocks, encoded pieces and the solved gain
  are then there. Exports of ranges picked by frames are not remembered.
- `sound-check-ahead` (`sound-design/ahead.ts`) renders and measures what a Sound Check reads, for the encoding the
  panel would check for.

Both are named by the mix fingerprint, so an edit of the picture does not start them. Without the binary they are not
offered. The JavaScript stems of clips the engine cannot play run at normal priority on the measurement workers.

## Sound Check

`sound-design/check.ts` renders the mix it judges with `renderMixdown`, like the export, and measures each stem on a
measurement worker (`stem-meters.ts`: curves, clicks, presence, edges, profile and true peak in one read). With the
binary the stems come from one `jasper-audio` session per worker (`audio/native/stems.ts`), without it from the
JavaScript mixer. The report is the same either way. Stems of the same clips are measured once, clicks on a worker of
their own, and the cues are derived on the main thread while the workers measure. Trial fixes are checked against a
document verified once at the start (`verifyDocument`), not in full each time, and the samples around an edit are read
from the decoded files.

What a stem measures is kept in `audio-pcm/<name>/meters` (`kept-meters.ts`), named by its clips, the mix, the sources'
files and what was asked; so are the measurements of the delivered mix, whose WAV is then not written. An edit of a
music clip leaves the dialogue stem kept; the stem of the whole mix is measured after every edit of the sound.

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
with this encoder. `jasper-audio` held 813 MB at most.

The same project and PC with the measurement lock held (load 26–38 from other work), −14 LUFS, AAC 256 kb/s, one run each:

| Sound of an export | |
|---|---|
| nothing kept | 8.9 s |
| the same sound again, or prepared while idle | 0.29 s |
| the gain of one clip changed | 0.54 s |
| 17 frames cut out at 5 % | 0.70 s |
| 33 frames cut out at 50 % | 3.3 s |
| four ranges joined (48 % of the programme) after an export of it all | 4.3 s |

| Sound Check | |
|---|---|
| nothing kept | 15.8 s |
| after a gain edit, not prepared, new process | 5.8 s |
| after a gain edit, prepared (6.3 s on two threads) | 2.4 s |
| again, new process / same process | 3.0 s / 2.4 s |

With the engine running and the project opened (`JASPER_IDLE_RENDER=1`, nothing kept, load 12–42), the idle jobs took 55 s
and 66 s, and the first export's sound then 0.18 s and 0.17–0.23 s. The longest the engine took to answer meanwhile was
0.64 s: the export is planned on its main thread.

The mix differs from the reference render of the JavaScript engine in 17 of 69 340 800 samples, by −186 dBFS at most,
apart from the heads of four clips the old decoder got wrong. Those four against their files decoded from the start
(first 81 ms, before any fade): now −157 dBFS or less, before −16.5, −49, −139 and −141 dBFS.
