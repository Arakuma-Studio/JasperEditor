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
