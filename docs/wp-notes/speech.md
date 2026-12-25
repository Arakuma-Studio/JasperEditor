# wp speech: local speech-to-text (Parakeet, Whisper), VAD word bounds, speaker labels

Workstream `speech` of the parity program. Transcripts are made on the user's computer with NVIDIA Parakeet (the default,
§15) or OpenAI Whisper (§§1–14) on ONNX Runtime, with word timestamps, language detection or a chosen language, translation to English and speaker labels.
They are written into the existing `TranscriptSchema` (one transcript per media, reused by every clip of it), so the
captions workstream's Text panel, text-based editing and Create Captions work on them unchanged. Ported from
FilmCraft `crates/speech` and OpenAI Whisper (records: `licenses/ported/speech.md`,
`licenses/ported/speech-openai-whisper.md`, `licenses/ported/parakeet-onnx-asr.md`).

## 1. Runtime decision

| Option | Verdict |
|---|---|
| **Whisper ONNX on `onnxruntime-node`** (chosen) | Already shipped for the processing models (D-24) and staged by desktop packaging on Linux, macOS and Windows; no extra native build. The onnx-community `whisper-*_timestamped` exports have an encoder, a merged decoder with key/value cache **and the cross-attention weights as outputs**, which word timing by DTW needs. Everything around the network (mel, decoding rules, beam search, alignment, VAD, speakers) is our TypeScript, so behaviour is identical on every OS and testable without a model. |
| whisper.cpp binary | MIT and fast, but a native binary per OS/arch to build, sign and ship (we cannot build macOS/Windows here), a second model format (GGML), and its DTW word timing is less complete than OpenAI's heuristics. |
| transformers.js | Pulls its own onnxruntime build (a second native runtime next to ours), a large dependency, and its pipeline hides the decoding loop (no voice-aware seek, no word-bound repair, no control of chunk stitching). |

Heavy work runs in a child process (`jasper-speech`, D-07), started like `jasper-proc`: the TypeScript source through
tsx in a checkout, `dist/jasper-speech.mjs` (esbuild, `onnxruntime-node` external) next to the engine bundle in
builds and the desktop app (`apps/engine/scripts/build.mjs`, `apps/desktop/scripts/package.mjs`).
The worker imports the model only through `@jasper/project/cleanup-worker`, never the package root: through tsx a start
then takes about 2 s instead of about 7 s (measured, `node --import tsx/esm src/speech/worker/cli.ts probe`, 5 runs each
on the 8-core test host), and the root grows with every feature. `apps/engine/test/title-looks.test.ts` guards it.

Worker protocol (`worker/cli.ts`): `jasper-speech <spec.json> <out.json>` (a transcription, `SpeechJobSpec` →
`SpeechJobOutput`), `jasper-speech score <spec.json> <out.json>` (spec 17 teacher-forced scoring, `ScoreJobSpec` →
`ScoreJobOutput`, §12) and `jasper-speech probe <request.json> <out.json>` (§11.1). Events on stdout as NDJSON:
`{"type":"progress","fraction","stage"}`, `{"type":"device","encoder","decoder","attempt"}`,
`{"type":"error","message","code?"}`. Exit codes: 0 done, 2 bad arguments, 3 failed, 4 refused (the input cannot be
processed as given — a `SPEECH_*` code, never retried on another device), 130 cancelled (SIGTERM/SIGINT; `score`
exits within 1 s even mid-ONNX-run).

## 2. Models (processing-model catalogue, `speech`)

`apps/engine/src/processing/models.json` gained a `speech` list (the same catalogue file, `JASPER_MODEL_CATALOG` in
tests). Spec 16 added `whisper-large-v3-turbo` (fp32, external data) and `whisper-large-v3-turbo-fp16` (§11); the
default follows the recommendation for the computer (§11.4). The original six models: `whisper-tiny`, `whisper-tiny.en`, `whisper-base`, `whisper-base.en`, `whisper-small`,
`whisper-small.en` — 147 MB, 147 MB, 280 MB, 280 MB, 926 MB, 926 MB. Each has five files (config, generation config
with the alignment heads, tokenizer, encoder, merged decoder), every one pinned to a Hugging Face revision of
`onnx-community/whisper-*_timestamped` and checked against its SHA-256. Licence: MIT (OpenAI Whisper code and weights;
the Hugging Face release is labelled Apache-2.0), shown before every download and in Help ▸ About ▸ Licenses.

- Store: `<appdir>/models/speech/<id>/` (`apps/engine/src/speech/models.ts`): `.partial` download while hashing,
  rename on a matching SHA-256 (a mismatch deletes the part file and fails `SPEECH_MODEL_CHECKSUM`), `install.json`
  records what was verified (size + mtime) so loading does not re-hash a gigabyte; a changed file is re-hashed.
- Install runs as the processing catalogue's `model-download` job (`POST /api/speech/models/:id/install`, also
  `POST /api/processing/models/:id/install`), with byte progress per file in the Jobs panel; `DELETE
  /api/speech/models/:id` removes one (refused while it downloads).
- Capability `features.speech` {status, reason, runtime, modelsInstalled, defaultModel} → the web `transcription`
  flag that gates the commands.

## 3. Recognition (`apps/engine/src/speech/`)

1. **Audio**: ffmpeg decodes the chosen audio stream to mono 16 kHz float (the media's content time from 0, like
   every other decoder of the engine), or the sequence mix (below).
2. **Front end** (`core/mel.ts`, FilmCraft port): Whisper's log-mel spectrogram, with a mixed-radix FFT (tested equal
   to a direct DFT).
3. **Windows and stitching** (`worker/whisper.ts`): 30 s windows from `seek`. The next window starts where the last
   complete segment ends — with word timing, at the end of the last word, moved forward through voiced 10 ms frames up
   to the segment's end timestamp (our *voice-aware seek*: DTW ends words early, and the plain OpenAI rule re-decoded
   the tail of the last word as a hallucinated word, e.g. "minutes. **bits,** A pair…"). The unfinished tail of a window
   is therefore decoded again in the next one (overlap), and words never repeat or leave gaps (stitching clamps each
   word between the previous word and the window end).
4. **Decoding** (`core/decode.ts`, OpenAI `decoding.py`): suppress blank/non-speech/special tokens, timestamp rules
   (first token a timestamp ≤ 1 s, pairs, monotonic, timestamps win when their total probability beats every text
   token), **greedy decoding by default** since spec 16 (Accuracy *Standard*; *Best* = beam search with 5 beams,
   batched, one decoder call per step), conditioning on
   the previous text (`<|startofprev|>`), **temperature fallback** 0 → 0.2 … 1.0 (compression ratio > 2.4 or mean
   log-probability < −1; no-speech > 0.6 skips the window); when every temperature fails, the most likely non-looping
   result is kept (OpenAI keeps the temperature-1.0 sample, which turned German → English translation into noise in
   our test), plus FilmCraft's repetition guard.
5. **Language**: detected on the first window over the language tokens (probability reported), or given. English-only
   models (vocabulary < 51865) take a bare `<|startoftranscript|>` prompt; they refuse translation or other
   languages at submit time (`INVALID_SPEC`).
6. **Word timestamps** (`core/align.ts`): the window's text runs again with `<|notimestamps|>`; the cross-attention of
   the model's alignment heads (`generation_config.json`) is renormalised over the window's frames, standardised,
   median-filtered (7) and aligned by DTW (FilmCraft/OpenAI). OpenAI's `add_word_timestamps` heuristics follow: word
   split (per character group for zh/ja/th/lo/my/yue), punctuation merging, median-duration capping at sentence ends,
   first-word-after-a-pause capping, segment-boundary corrections. Confidence = mean token probability.
7. **Word bounds against the audio** (`core/vad.ts`):
   - *splitAtPauses* (ours): a word containing ≥ 200 ms of silence keeps the side with more voice and hands the other
     to its neighbour; a word lying entirely in silence moves onto the nearest voiced run no word covers.
   - *extendWordsIntoSpeech* (ours): bounds grow ≤ 250 ms into voiced frames bordering a pause, never into a
     neighbour (attention ends the last word before a pause early and starts the first after it late).
   - *tightenWords* (FilmCraft port): bounds move inward past frames below the threshold 30 % of the way from the
     noise floor (10th percentile of frames above −100 dBFS) to the speech level (95th), at least 6 dB above the
     floor; a word keeps ≥ 60 ms.
8. **Speakers** (`core/diarize.ts`, FilmCraft port): chunks at 250 ms pauses (0.7–4 s), MFCC 1–19 mean and standard
   deviation over voiced frames, scaled by the file's spread, average-linkage clustering (RMS distance, threshold 0.4,
   at most `maxSpeakers` = 6), small clusters folded into the nearest — plus an **exact speaker-count hint** and folding
   of clusters with < 1.5 s of voiced speech (single readers were split into 2–3 speakers by a stressed word).
   Speakers become keys `S1`, `S2`… named "Speaker 1"… (renamable with the captions workstream's
   `transcript.renameSpeaker`).

## 4. Jobs, results, commands

- `POST /api/media/:key/transcribe` and `POST /api/speech/transcribe-sequence` (`?wait=1` waits) submit
  `transcription` jobs (Jobs panel group "Media analysis", progress and stage from the worker, cancellation kills the
  child process). Result (`TranscriptionResult`): words in **flicks** (media time, or sequence time for a mix),
  confidence, speaker key, language and its probability, task, model, duration, segments, timings.
- **Sequence mix**: the export planner and the audio-mix workstream's offline mixer (`renderMixdown`, mono) render the
  sequence (or its In/Out); the result carries `mixFingerprint` of the document that was sent. The client distributes
  the words to the media of the clips they are heard through (`distributeSequenceWords`: audio tracks top first, first
  enabled non-reversed clip covering the word's midpoint — the captions workstream's `sequenceWords` rule — mapped
  through offset and speed) with the media ranges the sequence plays (`coverage`); words heard through no clip are
  dropped and counted. A result whose fingerprint no longer matches (the sequence was edited meanwhile) is refused
  with "transcribe it again", never misplaced.
- **`transcript.attach`** (new, `packages/project/src/commands/handlers/speech.ts`; label "Generate Transcript"): sets
  the media's transcript in one undoable step. `mode: replace` (default) keeps the transcript id (references stay
  valid) and drops older duplicates nobody references; `merge` replaces only the words inside `coverage` (re-running a
  mix keeps the words of parts the sequence does not play) and unions the coverage; `keep` does nothing when one
  exists. `transcriptAttachPlan` (pure, `packages/project/src/speech`) builds the commands for web and MCP alike.
- **Schema** (all optional, no version bump): `Transcript.model`, `task`, `sourceLanguage` (translations store
  `language: 'en'`), `createdAt`, `coverage` (sorted disjoint flick ranges; absent = the whole media). INV-012 checks
  coverage; `repairDocument` sorts/merges it.

## 5. UI

- **Generate Transcript…** (Premiere's Text ▸ Transcript ▸ *Transcribe* / "Create transcription"): Text panel ▸
  Transcript (toolbar button and the empty state), Sequence ▸ Captions ▸ Generate Transcript…, Clip ▸ Generate
  Transcript… (selected clips' media), the timeline clip context menu, the Project panel context menu (Generate
  Transcript… / Generate Transcript Again…). UI commands `transcript.generate`, `transcript.generateForClips`,
  `transcript.generateForMedia`, `speech.preferences` (agent-exposed, gated by the `transcription` capability; no
  default shortcuts, as in Premiere).
- **Dialog**: Model (size, "download" when missing — the panel then shows the size, description, licence, source,
  pinned revision and an *Accept Licence and Download* button with progress), Language (Detect automatically + 99),
  Translate to English, Speaker labels ("No, don't separate speakers" / "Yes, separate speakers", Number of speakers
  Automatic/2–10), for sequences Audio analysis (Clip media / Sequence mix, "Transcribe only from In to Out"), and
  replace / re-transcribe. Options are remembered.
- **Watcher** (`apps/web/src/speech/jobs.ts`): follows the jobs at module level, commits one "Generate Transcript"
  transaction per job, toasts the summary (words, language, speakers) or the failure with Retry; the Text panel shows
  "Transcribing … %" lines for the sequence's media.
- **Edit ▸ Preferences ▸ Transcription**: the models (size, languages, default, licence, source, revision; Download
  after a confirmation that repeats size and licence; Delete) and *Transcribe on import* (model, language): media with
  sound added by the user are transcribed in the background when the model is downloaded (not on undo/redo or agent
  edits).

## 6. MCP (`apps/mcp/src/tools/speech.ts`)

`list_speech_models`, `install_speech_model`, `remove_speech_model`, `transcribe` (mediaId / clipId / sequenceId with
mode media|mix, inOutOnly, language, translate, speakerLabels, speakerCount, beamSize, replace, glossary (§12);
wait + commit, or
`wait: false` → `jobIds` commit later), `get_transcript` (a media's transcript in media time, or a sequence's as heard
through its clips with frames and timecode). Guide text `SPEECH_GUIDE`; README tool list.

## 7. Verified behaviour (measured here, 12-core shared Linux box, CPU only)

The measurements below are historical workstream results; current automated coverage is listed separately.

Fixture `fixtures/speech/lj-composite.flac` (public domain, LJ Speech; 12 sentences, 156 words, 71.6 s = 3 windows) with
measured sentence onsets/offsets; a 293 s / 644-word set of 40 LJ Speech sentences built by the same script for the
comparison (not committed). Commands: `apps/engine/test/speech-model.e2e.test.ts` (Vitest) and the evaluation scripts
described there; boundary error = |first word start − sentence onset| and |last word end − offset| over all sentences.

| Model | Ours: WER 71 s / 293 s | FilmCraft: WER 71 s / 293 s | Ours: boundary error mean / max (71 s) | FilmCraft: mean / max |
|---|---|---|---|---|
| tiny | 5.8 % / 4.1 % | 6.4 % / 4.9 % | 18 ms / 40 ms | 438 ms / 1400 ms |
| base | 3.8 % / 4.1 % | 3.2 % / 4.3 % | 33 ms / 260 ms (293 s: 28 ms / 260 ms) | 111 ms / 1210 ms (293 s: 135 ms / 1490 ms) |
| tiny.en | 1.9 % | — (no English-only models) | 18 ms / 40 ms | — |
| base.en | 3.2 % | — | 65 ms / 310 ms | — |
| small.en | 3.2 % | — | 38 ms / 240 ms | — |

Over both sets (800 words) tiny makes 36 errors vs FilmCraft's 42 and base 33 vs 33; words outside the speech
(±150 ms): 0 for ours, 9 (tiny) / 2 (base) of 158 for FilmCraft. FilmCraft was built from `/tmp/refrepos/filmcraft`
(`--features whisper`, its `transcribe` example) with its pinned safetensors models. Speed (loaded machine): tiny.en
72 s in ~6–11 s, base 17 s, small.en 40 s.

Also checked by hand: German LibriVox reading (Multilingual LibriSpeech) — language `de` detected (p 0.98), German
text correct but for rare words, translation to English sensible; a 103 s dialogue of LJ Speech (female) and
LibriSpeech speaker 6930 (male) alternating 10 turns — 2 speakers, every word of every turn labelled correctly; a
single German reader — 1 speaker.

Current automated coverage:

- `apps/engine/test/speech-core.test.ts` (19): Slaney filterbank values and tone location; the 400-point Whisper
  FFT against a direct DFT; VAD threshold rules, extension, pause repair, orphan words and endOfVoice; synthetic
  speaker separation and speaker-count hint; alignment on a synthetic attention map; OpenAI word timing and
  punctuation merging; tokenizer bytes and special tokens; timestamp rules; segment parsing; seeded sampling;
  repetition guard and compression ratio.
- `apps/engine/test/speech.test.ts` (7): catalogue listing, multi-file install via `model-download`, checksum
  failure without leftovers, delete, refusals (409 not installed, 404 unknown, 422 English-only + translate), a model
  that cannot load fails the job with the worker's message, licences, capability.
- `apps/engine/test/speech-model.e2e.test.ts` (5, **real models**; runs when the models are in
  `JASPER_SPEECH_MODELS_DIR` or `target/speech-models`, or with `SPEECH_E2E=1`, which downloads them): media
  transcription WER ≤ 4 % (tiny.en, historically measured 1.9 %), boundary mean ≤ 60 ms / max ≤ 250 ms
  (historically measured 18 / 40 ms), no word outside the speech; language detection + single speaker with tiny;
  a trimmed, offset sequence mix returns words in sequence time (WER ≤ 8 %, onset error < 150 ms against the
  measured source times shifted by the clip placement); cancellation reaches the cancelled job state. WER is
  scored against the separately authored fixture transcript by `apps/engine/test/speech-wer.ts`.
- `packages/project/test/speech.test.ts` (6) owns transcript storage and sequence-to-media distribution:
  `transcript.attach` create/replace(id kept)/merge/keep/refusals and undo; mix words mapped through clip offset
  and 2× speed, dropped words outside clips, played-media coverage and `sequenceWords` readback; merge property
  test (fast-check); coverage invariant and repair.
- `apps/web/test/speech.test.tsx` (6): dialog request (language, translate, speakers), licence + in-dialog download,
  English-only options, watcher commit + undo, mix-result attachment and refusal after an edit, transcribe on import.
- `apps/mcp/test/speech.test.ts` (4): transcribe media / sequence (skip transcribed) / wait:false + jobIds / mix,
  transcript commit and readback, sequence-to-media attachment with dropped words, refusals with hints.
- `e2e/captions.spec.ts` (Playwright, built app) covers the transcript editing workflow with an imported transcript:
  seek, search, Mark In/Out, Remove Fillers and Create Captions, with persisted caption text and timing checks.
  The suite writes `test-results/e2e-captions/final.png`; real speech inference is owned by the engine model suite.

## 8. Compared with FilmCraft — equal or better

| Area | FilmCraft | JasperEditor |
|---|---|---|
| Runtime | candle (Rust), safetensors | ONNX Runtime (already shipped), same algorithms in TypeScript |
| Models | tiny, base, small (multilingual) | + tiny.en, base.en, small.en; download as a job with progress, delete, licence shown in dialog and preferences |
| Decoding | greedy, repetition guard | beam search 5, temperature fallback with best-result keeping, previous-text conditioning, repetition guard |
| Word timing | DTW + VAD tightening | DTW + OpenAI duration heuristics + voice-aware seek + pause repair + growth into voice + VAD tightening: 18–33 ms mean boundary error vs 111–438 ms |
| Accuracy | see §7 | tiny better on both sets; base equal over 800 words |
| Speakers | MFCC clustering, max speakers | same + exact count hint + minimum speaking time |
| Translation | no | translate to English |
| Long audio / progress | synchronous command, no progress | background job, progress, cancellation, retry |
| Sequence | derived transcript only | derived (captions workstream) + transcription of the sequence mix mapped back to media |
| Auto-transcribe on import | no | yes (preference) |

## 9. Adobe fidelity (research, not measurement)

helpx.adobe.com refuses automated fetching here (HTTP 403, as the captions workstream found). Sources used: University
of Texas wiki "Adobe Premiere Pro – How to Auto Transcribe and Caption" (cloud.wikis.utexas.edu): Window ▸ Text ▸
Transcribe; options language, "Yes, Separate Speakers", "Mix" for the audio; Joseph Nilo, "Premiere Pro transcription:
the ultimate guide" (josephnilo.com): Text panel ▸ Transcript tab, source transcripts vs sequence transcripts,
automatic transcription and language in the transcription preferences; Adobe community threads
"transcribe clip speaker labelling selection is required to enable transcription" and "how can i transcribe only a
selected clip…" (community.adobe.com): speaker-labelling choice in the dialog, transcribing clips vs sequences;
Streaming Media "Tutorial: Speech to Text in Adobe Premiere Pro": Create transcription options (Audio analysis Mix /
Audio on track, Transcribe only from In to Out, merge with an existing transcript).

Matched: dialog fields and labels ("Yes, separate speakers" / "No, don't separate speakers", "Transcribe only from
In to Out", Audio analysis), Text panel entry point, clip (source) transcripts reused by sequences, auto-transcribe
preference, speakers named "Speaker 1…", Premiere has no default shortcuts for transcription.
Differences (decided):
- Audio analysis offers *Clip media* (a transcript per media — what Premiere's source transcripts are) and *Sequence
  mix*; Premiere's "Audio on track N" is not offered: clip-media mode transcribes each track's clips individually,
  which covers its purpose without a mix per track.
- Premiere downloads language packs; Whisper models are multilingual, so the choice is a model (size/speed) instead.
- Re-running a mix *merges* inside the played ranges (Premiere: "merge the output with the existing transcript").
- Where Premiere's behaviour is undocumented (minimum speaker duration, fallback), the most plausible behaviour was
  chosen and is described above.

## 10. Limits

- GPU paths were verified on one Linux NVIDIA machine (RTX 4060 Ti: CUDA and WebGPU, §11.8); the build VM has no
  GPU, so its runs use a fake ONNX Runtime binding for the GPU paths. macOS/Windows use the same `onnxruntime-node`
  package and code but were not run here.
- Windows: DirectML is not used (licence, §11.2); the DirectX shader compiler DLLs are left out of the desktop
  package, so WebGPU's D3D12 backend must compile with the system's FXC — untested on Windows (the probe falls
  back to the CPU when WebGPU cannot start).
- fp16 models run on the CPU too, 2–4× slower (research); they are recommended only for CUDA with ≥ 6 GB.
- The chunk cache only serves chunks on the same 10 ms grid (§16): an edit that moves the sound by a third of a step
  decodes everything after it again. The mix of a sequence is always rendered again.
- Diarization is classical (no model): overlapping speech, similar voices or music beds confuse it; speakers who say
  less than 1.5 s in total merge into a neighbour. With speaker labels on, the samples are kept in a scratch file and
  read back for the MFCCs (4 bytes per sample: ≈ 230 MB per hour of audio) — recognition itself is memory-bounded.
- A sequence-mix transcript covers only what the sequence plays (coverage) and drops words heard through nested
  sequences or non-audio clips (counted in the result); its word bounds use the energy VAD (no per-mix voice analysis).
- Word timing of translations aligns English words to foreign speech (as OpenAI); it is approximate.
- The known-phrase filter only removes phrases over frames the voice analysis (or, without it, the energy VAD)
  calls non-speech; an outro over music is kept when no voice analysis exists.

## 11. Spec 16: speech on the GPU, model catalogue, robustness

Spec: [docs/specs/16-speech-gpu-models.md](../specs/16-speech-gpu-models.md). Research behind it: the private
whisper evaluation (53 configurations; the numbers of spec 16 §0). This section records what was built and measured.

### 11.1 Execution providers (SG-001…SG-005, SG-008)

- **One probe** (`apps/engine/src/tools/ort.ts` `probeOrtProviders`): a session of the tiny test model
  (`processing/proc/tiny-onnx.ts`) is created with exactly one provider and run once; failures become the reason. It
  runs in the worker (`jasper-speech probe`), killed after 60 s, so a GPU driver crash or hang never touches the
  engine — the engine process no longer loads ONNX Runtime at all (the processing capabilities used to). The upscaler
  (jasper-proc `--version`, capabilities and local jobs) reads the same probe (SG-008); a downloaded CUDA provider is
  used by local upscales too.
- **Order** (`speech/providers.ts`): macOS WebGPU → CPU; Linux x64 CUDA → WebGPU → CPU; Windows WebGPU → CPU. Core ML
  is listed as unavailable ("recompiles at every load", research: 410–844 s; re-evaluate on ORT upgrades), DirectML
  as unavailable (licence, §11.2).
- **Cache**: `<appdir>/engine/speech.json` (zod-validated, atomic writes) keyed by ORT version, platform, arch, CUDA
  provider state and the NVIDIA setting; probed at the first speech use (model list, transcription), again on
  *Check the GPUs again* / `POST /api/speech/probe` (which also clears the decoder calibrations).
- **Per session** (`planDevices`): encoder on the best GPU provider; decoder on the CPU, except — greedy only — a
  GPU decoder (WebGPU where it runs, also beside a CUDA encoder: only there the cache stays on the GPU and chunks share
  the passes, §16) that the calibration of that model measured ≥ 10 % faster per token. The calibration runs on the first
  window of the first greedy job of a model on a GPU (24 steps of each decoder, median of the last 20; ≈ 0.2–1 s) and
  is stored. Extension of the spec (decision): WebGPU decoders are calibrated as well (the spec names CUDA only);
  research measured them slower on the M4 Max (turbo 10.6 vs 7.5 ms/token), so there the calibration keeps the CPU.
- **Device-resident decoding (SG-004)**: a WebGPU decoder keeps its key/value cache on the GPU
  (`preferredOutputLocation: 'gpu-buffer'`); because onnxruntime-node 1.30.0 keeps such outputs bound, cached steps
  run on a second session and uncached passes (language detection, alignment) on the CPU decoder; replaced cache
  tensors are disposed. Beam search refuses a device-resident decoder (rows are gathered on the CPU).
- **Cached steps without the encoder output**: the merged decoder's cache branch ignores `encoder_hidden_states`, so
  cached steps pass a [B, 1, d_model] placeholder instead of the 1500-frame output. Measured on the build VM (turbo,
  LJ fixture, greedy, 8 threads, not under the bench lock): identical words and times for tiny and turbo, decoder time
  3.31 s vs 3.67 s for 189 runs; on a GPU decoder it saves a 7.7 MB host→device copy per step.
- **Fallbacks (SG-003)**: a session that cannot be created on the GPU is created on the CPU (`stage: session`, with the
  reason); a GPU error during recognition runs the job once more on the CPU inside the worker, and a worker that dies
  on the GPU (signal, crash) is run again on the CPU by the engine (`stage: job`); when the CPU run fails too, the job
  fails with the original error. Processor *GPU* without a usable GPU runs on the CPU with `stage: unavailable` and the
  probe's reasons. A CUDA library failure (ONNX Runtime's "CUDNN / CUBLAS / CUFFT / CURAND / CUDA failure N: …"
  status) runs the job once more on the GPU before the CPU: run 5 of the hidden-retake test (RTX 3080 Ti, another
  job on the GPU) hit `CUDNN failure` mid-job and fell back to the CPU, 249 s instead of ≈ 5 s. *Assumption*: such
  failures under contention are transient (not measured; the retry costs one model load, ≈ 3.5 s for turbo). When
  another program takes the graphics memory before or during a transcription, the run ends (`SPEECH_GPU_FULL`) and the
  engine plans it again, up to three times, in a new process and with what is free then; it goes on after the last 64
  chunks that were kept (§16). With too little for the model, or after the third time, it runs on the CPU and the result's `hint` says what to do. Every
  failed GPU attempt is written in full (stack, ≤ 8000 characters) to the worker's stderr, which the job log keeps;
  the fallback reason (`shortReason`, `tools/ort.ts`, ≤ 300 characters) drops ONNX Runtime's source locations and the
  C++ signature it prints before a CUDA status, and keeps the status when it shortens (run 5's reason was 300
  characters of `std::conditional_t<…> onnxruntime::CudaCall(…)` without it). Test: `speech-gpu.test.ts` "a cuDNN
  failure runs once more on the GPU…" (fails before: the second attempt ran on the CPU). The result's `device` (`label`, providers, threads, fallbacks) shows in the Jobs panel ("Ran on: …
  (fell back: …)"), the job log and MCP.
- **Threads (SG-005)**: performance cores (macOS `hw.perflevel0.physicalcpu`, Linux hybrid `cpu_core/cpus`, else the
  logical CPUs), at most 8; the job asks for that many CPU slots.

### 11.2 Packaging and licences (SG-006, SG-007)

- **CUDA on Linux x64**: *Enable NVIDIA GPU* is on by default. While it is, `speech/gpu-setup.ts` downloads in the
  background, once the NVIDIA runtime below is complete, first the CUDA provider and then the half-precision weights of
  the installed models (Parakeet 1.5 GB, Whisper turbo 1.6 GB). It looks 20 s after the engine starts, when a
  transcription starts and when the setting is turned on; a failed download is tried again after 30 minutes, a cancelled
  one at the next start. Turning the setting off or removing the provider stops it. The provider is
  `Microsoft.ML.OnnxRuntime.Gpu.Linux` 1.30.0 from NuGet (MIT;
  236,037,232 bytes, sha256 `77ca2368…a3d6`, the version onnxruntime-node's own install script pins) with the
  resumable downloader, extracts `libonnxruntime_providers_cuda.so` and `libonnxruntime_providers_shared.so` (and the
  package's LICENSE / ThirdPartyNotices) next to a copy of the installed onnxruntime-node package in
  `<appdir>/runtimes/onnxruntime-cuda/1.30.0/` (ONNX Runtime loads providers from its own library's directory), writes
  `install.json` atomically and deletes the package. Workers then load ONNX Runtime from there (`JASPER_ORT_DIR`) with
  `LD_LIBRARY_PATH` set to the directories where the NVIDIA libraries were found. Nothing is bundled or committed; pnpm
  settings are unchanged. Help ▸ About ▸ Licenses lists the provider when installed.
- **NVIDIA runtime detection** (`speech/cuda.ts`): `libcuda.so.1`, `libcudart.so.13`, `libcublas.so.13`,
  `libcublasLt.so.13`, `libcurand.so.10` (the provider's `readelf -d` NEEDED list) and `libcudnn.so.9` (loaded at run
  time), searched in `LD_LIBRARY_PATH`, `ldconfig -p`, `/usr/local/cuda*/…`, `/usr/lib/x86_64-linux-gnu`, `/usr/lib64`,
  WSL; driver ≥ 580 and the GPU from `nvidia-smi`. Missing pieces are listed with install guidance (Preferences, the
  probe reason). Not shipped: proprietary NVIDIA licences (AGENTS §2.5).
- **DirectML (SG-007)**: `DirectML.dll` in onnxruntime-node is the Microsoft.AI.DirectML redistributable under the
  "Microsoft Software License Terms — DirectML" (proprietary; redistribution only inside applications, no
  modification; source: nuget.org Microsoft.AI.DirectML 1.15.4 licence page) — outside the licence allowlist, so
  Windows uses WebGPU → CPU and the desktop package leaves `DirectML.dll` out. `dxcompiler.dll` (DirectX Shader
  Compiler, University of Illinois/NCSA) and `dxil.dll` (its validator; licence not established from the sources we
  could read) are left out too (`apps/desktop/scripts/package.mjs`, AGENTS §3.6). Assumption (unverified, no Windows
  machine): Dawn falls back to FXC without them. Nothing new is shipped, so `THIRD_PARTY_NOTICES.md` gains no entry.

### 11.3 Decoding and hallucination guards (SG-010…SG-012, spec 14 TC-003/TC-004)

- Default greedy with temperature fallback (OpenAI thresholds: compression 2.4, log-probability −1, no-speech 0.6);
  *Best (slower)* = beam 5 (Preferences, the dialog, `accuracy` in the API and MCP; `beamSize` still overrides).
- Guards, in order: a window with fewer than 3 voiced 10 ms frames is not decoded (`guard.skippedWindows`); the
  previous text is not carried over ≥ 2 s of silence before a window's first voice; runs of ≥ 4 identical text
  tokens are removed; OpenAI's `hallucination_silence_threshold` (2 s) heuristic drops anomalous segments surrounded by
  silence and resumes at them (port record `licenses/ported/speech-openai-whisper.md`); `splitAtPauses` snaps a word
  found in silence onto voice only when it is closer than a pause (200 ms) — it never moves a word across a silence
  (the measured failure: "Gracias por ver el vídeo" moved onto speech) — and the others are dropped; words with
  < 20 % speech/breath frames are dropped; known phrases (Spanish "Subtítulos realizados por la comunidad de
  Amara.org", "Gracias por ver el video/vídeo", "Gracias.", English "Thanks for watching!"…, `core/hallucination.ts`)
  are removed when they form a sentence of their own over < 50 % speech frames. The result lists what was removed.
- Dense speech (reported on a 57-minute Spanish talking head with large-v3-turbo and on `cut_v5.wav`, a
  loudness-normalised mixdown of its cut; not reproduced here — no turbo model or audio on this host). (1) OpenAI's
  silence-threshold rule judges "silence" by word times only and counts a window edge as silence, and its anomaly
  score counts every word under 0.133 s: fast Spanish with several short function words in a segment's first 8
  words scores as an anomaly, and the rule cut 166 spoken words (whole script sentences) on the mixdown. A segment is
  now cut only when less than half of its frames are voiced (`SILENCE_MAX_VOICED`, energy VAD — threshold 30 % of the
  way from the file's measured noise floor to its speech level), and a voiced lead-in is never skipped. (2) ≈ 150
  script words in 15 min ("que", "y", "a", "cosas", "objetos") were missing with 0.1–0.5 s gaps between their
  neighbours — gaps over voiced audio mean the word was decoded and then dropped after alignment (a word never decoded
  leaves its neighbours stretched over its voice, which tightening keeps). Two drop paths in `refineWords` matched:
  a short word timed onto the dip between two abutting words has no voiced frame and no free voice to move to
  (`splitAtPauses` orphan) or < 20 % voiced frames, and the last word before a pause, ended by the alignment at the
  next word's start, is mostly pause. Now a word with voice within 200 ms on both sides (`amidVoice`) is never dropped
  as lying in silence (it stays where the alignment put it), and the 20 % share is measured without the word's silent
  edges (as `tightenWords` trims them, ≥ 60 ms kept). Words dropped in silence are listed in `guard.removed` as runs
  (reason `silence`; the MCP transcribe report adds `removedWords` per reason). Tests (scripted decoder, synthetic
  mixdown at ≈ −17 / −50 dBFS): `apps/engine/test/speech-dense-speech.test.ts` (both fail before: no word of the
  fast sentence survived; "y", "a" and the word before the pause were dropped). Assumption: these are the paths behind
  the report; words turbo never decodes are not recovered by them (Fix Transcript's gap rule inserts them from the
  script, script-correction.md). (3) The reporter's rerun at 1da79efd8 left 21 words dropped as `silence` on the
  mixdown, over voice at −17 … −25 dBFS that its voice analysis called 0–7 % speech (file floor −30.5 dBFS inside the
  dense speech, threshold −24.5): the presence mask had no voice within 200 ms of them. Voice analysis version 2 calls
  voiced syllables under the threshold speech (transcript-cleanup.md "Quiet speech"); test: the last case of
  `speech-dense-speech.test.ts` (the guard over a written and re-read analysis of a dense mixdown; fails on version 1:
  8 quiet words removed). Not re-run on the reporter's file.
- Speech after long (digital) silence (SG-011 regression, reported on a 57-minute Spanish file with large-v3-turbo:
  ≈ 45 s of clear speech right after stretches of −120 dB digital silence came back without words, and decoding those
  ranges alone recovered them). Root cause, as far as it could be established without that file: digital silence
  has the log-mel floor (`max − 8`) that the zero padding of Whisper's 30 s training clips has, so Whisper can take
  the speech after it for audio past the end — a window starting with it returns nothing, a decode ends at it
  (single timestamp ending), and the seek then jumped the whole window, voice included. Assumption (not measured on
  turbo or the reporter's file): this is the mechanism behind the report. Fixes: (1) a window never starts with ≥ 2 s
  of silence (energy VAD) — it moves to 0.5 s before its first voice; (2) after a window, decoding never resumes past
  voice that follows ≥ 2 s of silence after the window's last word (or its start when it gave no words) — it resumes
  0.5 s before that voice (`worker/whisper.ts`); (3) safety net (`core/gaps.ts`, `worker/run.ts`): after the main
  pass, every span between two words holding ≥ 2 s of voiced frames (voice-analysis speech class when it exists,
  else the energy VAD; voice closer than 2 s joins one span; 0.5 s of context each side, never over a word) is
  decoded again on its own and its words are merged in time order (sorted, non-overlapping, integer samples) before
  word-bound refinement and the silence guards. Bounded: at most 32 spans and 10 min of audio per job, in time
  order; spans over the budget are counted, not decoded. Reported as `guard.recovered {spans, words, skipped,
  ranges[{start, end, words}]}` in the worker output, the job result and the MCP transcribe report (absent when no
  span qualified). Regression tests: `apps/engine/test/speech-silence-gaps.test.ts` (scripted decoder that reads
  digital silence as the end of the audio). Measured with tiny.en / tiny (build VM, 2 threads, one-off script over
  the LJ fixture with digital silence inserted at pauses, `runSpeechJob` before vs after): unchanged on the plain
  fixture (WER 1.92 % / 8.33 %) and on the 30 s gap for tiny.en (3.21 %); tiny 30 s gap 10.90 → 7.05 %; eleven
  3–20 s silences tiny.en 10.26 → 6.41 %, tiny 10.90 → 8.97 %; 25 s of leading silence tiny 10.26 → 7.69 %. The
  safety net found no wordless span in these runs (the main-pass fixes left none); it is exercised only by the fake
  decoder, and the large-v3-turbo behaviour of the report was not reproduced here (no turbo model on the build VM).
  Limits: speech the energy VAD calls silence is not retried; voiced non-speech (music, noise) without a voice
  analysis is retried within the budget and costs decode time; recovered words still pass the silence guards.
- Hidden takes (fix "hidden retakes", reported on a 57-minute Spanish talking-head file with large-v3-turbo: a phrase
  the speaker said twice back to back — a restart or retake — was written once with its word times stretched over both
  takes, with `conditionOnPreviousText` on or off and on the exported cut too; Clean Up kept 21 of them in one cut and
  captions ran ahead of the audio. Re-transcribing each suspicious window alone — 3 s before the stretched word to
  1.5 s after, verbatim, no previous text — wrote every take with correct times; reporter's measurement, not ours).
  **Re-decode pass** (`core/gaps.ts` "Hidden takes", `worker/run.ts redecodeSuspects`; default on, `redecode: false`
  in the transcription options / job spec turns it off; part of the dedupe key). After the wordless-span pass, on the
  raw Whisper words: traces are (a) stretched words — longer than 1 s, or at least 0.6 s and three times what their
  syllables take at the speaker's median pace measured over the transcript (`stretchedWord`, transcript-cleanup.md
  "Round 12"; the per-word decode of `recoverReplaced` keeps the 1 s rule), with ≥ 50 % of their 10 ms frames voiced
  ("continuous speech": the voice-analysis speech class, else the energy VAD; a word stretched over a pause is not,
  refinement trims it) and (b) short wordless voice — ≥ 0.35 s of voiced frames no word covers within ±50 ms (voice
  closer than 100 ms joins; the same scan as the 2 s safety net, `wordlessVoicedSpans` with another shape) and (c)
  garbled words — letters of another writing system than the transcript's language (`foreignScriptWord`,
  `@jasper/project/cleanup-worker`; Spanish / English only, other languages never match) and (d) a restart inside one
  word — in the energy VAD's 10 ms frame levels a fragment broken off at full voice, a dip ≥ 15 dB under the word's
  median for ≥ 20 ms and a new onset, then time for the whole word at the speaker's pace (`wordDip`, shared with Clean
  Up; transcript-cleanup.md "Round 13": "extra… ¡extremadamente!" written as one word as long as the speaker's clean
  one; measured ≈ 0.26 % of clean read-Spanish words trip it) — **off by default since round 15**
  (`RESTART_DIP_DEFAULT`; the job's `RunOptions.restartDip` turns it on): on the reporter's real source with
  large-v3-turbo it missed the reported word (its fragment fades 12 dB under the word's median before the dip) and its
  9 trips were stop closures and pauses ("descansa,", "distinto.", "exportarlo,"…; transcript-cleanup.md "Round 15").
  Window =
  3 s before to 1.5 s after the trace, each edge moved out to the middle of a pause of ≥ 100 ms within 1 s, then to the
  bounds of a word it cuts; overlapping windows merge while ≤ 30 s. Each window is decoded alone (`span`), verbatim,
  `conditionOnPreviousText: false`. Acceptance (`redecodeAccepted`): original words the re-decode does not say again
  in place stay, merged in time order — "in place" is a one-to-one, in-order alignment of the same word or a variant
  (`sameWord`, transcript-cleanup.md) over it or within 0.25 s of its middle; a word stays unless it is stretched
  itself (> 1 s) or the words written over it spell it differently (also joined: "Playstore" / "Play Store"). The
  result replaces the window's words only when it holds MORE words with letters/digits and ≥ 20 % voiced frames than
  the original holds words and misses ≤ 20 % of the original words, never three in a row; an equal or smaller result
  never replaces anything, so the pass never drops words. Garbage in the original — garbled words and the words
  between two of them with ≤ 2 words between (`garbageWords`) — is no word: it need not be said again, never stays,
  and counts neither in the original's words (the "MORE" total) nor in the misses; a window without garbled words is
  judged as before. Round 7 (reporter's turbo run, default mode): the first pass wrote "Hoy voy a ser mi propio
  janeter[8.89-9.43] tengo sólo treinta días Pen[10.77-11.03] 와[11.03-12.03] blah[13.19-14.15] blah금u[14.15-14.53]
  Unity" over "Hoy voy a ser mi propio Unity, tengo solo 30 días. Espérate, | Hoy voy a ser mi propio Unity" (chunked
  mode wrote it right); no window covered 7.7–15 s (windows 0–5.95, 18.11–27.05, 37.19–44.5): no word was stretched
  over voice and no voice was left without words. Test: "a word in another writing system marks a garbled take"
  (fails before: no window, the garbage stays; with the trace but without the garbage rule the window is taken with
  the garbage kept). Not run on the real model or audio. A rejected window over several of the whole file's VAD
  chunks is decoded once more over those chunks exactly as `chunking: "vad"` decodes them (energy VAD, both passes
  and the merge below, the job's options, no previous text; ≤ 10 min of audio per job, both passes counted,
  `REDECODE_CHUNKED_MAX_FRAMES`) and judged by the same rule; its range then reports `chunked` (true when those words
  replaced the window's, `after` counts the words placed). Reporter's large-v3-turbo runs, fragment E: the first run
  rejected the 17 s window around "miles" 3.89 s / "millones" 2.58 s (26 → 33 words) while `chunking: "vad"` wrote
  all three takes there; why the plain re-decode failed is not known (the job result does not keep a rejected
  re-decode's words). The second run's fallback — then chunks planned inside the window on the voice analysis and
  decoded verbatim — wrote 31 words where the whole-file chunking wrote 80, skipped "decenas de miles de millones de
  dólares." (29.79–31.15, speech at −12 to −25 dBFS) and was accepted because a plain subsequence match took the same
  phrase said later in the window for it; the in-place alignment and the merge prevent both. Why the in-window
  chunks wrote so few words is not measured here (no model or audio on this host); its plan differed from the
  whole-file chunking in the mask (voice analysis vs energy), the chunk edges (the window's edges, mid-sentence) and
  the verbatim prompt, so the fallback now uses the whole-file plan and options. A window that is one chunk anyway
  (≤ 10 s) is not decoded again. No word has zero length (`placeWord`, `core/align.ts`, at every decode and in
  `replaceWindowWords`): a word timed inside the word before it takes the second half of that word's time (run 3,
  fragment E: "decenas hacer... de" with "hacer..." at 37.23–37.23). An original word the re-decode wrote nothing over
  stays even next to a stretched one it replaced (run 3, fragment E: "de" at 42.03–42.48 where the chunked fallback
  wrote no words for the take at 38.14–42.48); Clean Up removes it with the retake around it. Inside the windows a
  re-decode replaced, voice without words (≥ 2 s) and words still stretched over voice are decoded again alone with
  0.5 s of context (`recoverReplaced`, ≤ 32 decodes per job; reported with the safety net's `guard.recovered`): run 4's
  window at 29.79–47.03 kept 53 words where chunked mode wrote 83 and left the take at 38.14–42.15 without words.
  Test: `speech-hidden-takes.test.ts` "voice a replaced window leaves without words is decoded alone". Words still
  stretched over voice inside a window whose re-decode was rejected are decoded alone the same way (run 5, fragment
  H: "rápida" stretched over 2.2 s of speech in both modes — its window was one VAD chunk, so the chunked fallback did
  not run); such a decode is reported in `guard.recovered` only when it placed words. Test: "a stretched word a
  rejected one-chunk window leaves is decoded alone" (fails before: the stretched word stays). Not measured on the
  real model: whether turbo writes H's repeat when the word is decoded alone.
  At an edge that found no pause the original words within 0.5 s of it stay
  (`replaceRegion`; measured: a window cut inside "and a foraging" made tiny.en write "far …"). Replacement keeps the
  words sorted, non-overlapping and integer (`replaceWindowWords`), and swaps the window's segments. Bounded: ≤ 96
  windows and 10 min of audio per job, in time order (the rest counted as `skipped`). Reported as `guard.redecoded
  {windows, replaced, wordsAdded, skipped, ranges[{start, end, before, after, replaced}]}` (worker output, job result;
  the MCP transcribe report lists only replaced ranges, ≤ 30); replaced ranges are stored as `Transcript.redecoded`
  (`{createdAt, ranges}`, bound to the recognition; project-files.md) so Clean Up labels takes there `hidden-retake` (transcript-cleanup.md) and captions warn on
  stretched words (captions.md). **VAD chunking** (`chunking: "vad"`, opt-in; `core/chunks.ts`): chunks split at
  pauses ≥ 100 ms of the energy VAD, joined to 3–10 s (a chunk under 3 s takes the next voice up to 30 s; a ≥ 2 s
  silence always ends one), each decoded alone without the previous text; a second pass with one boundary per
  first-pass chunk at its interior pause nearest its middle; merge: around each first-pass boundary inside a shifted
  chunk (±1.5 s, halfway to the neighbouring boundaries) the shifted pass's words win when it has at least as many
  there (its words at that point are whole), else the first pass's; chunks of one pass never overlap, so nothing is
  written twice. Reported as `guard.chunked {chunks, shiftedChunks, zones, replaced}`; the re-decode pass runs after it.
  Tests (scripted decoder that writes the long-window reading with one take stretched, and both takes for a window
  ≤ 10 s; `apps/engine/test/speech-hidden-takes.test.ts`, each fails without its pass / merge; "a window whose
  re-decode is rejected…" fails without the chunked fallback). **Measured** (16-core
  shared Linux host, load ≈ 2, 4 threads, one-off script over the LJ fixture, `runSpeechJob`): plain fixture WER with
  the re-decode off / on — tiny.en 1.92 / 1.92 %, tiny 8.33 / 8.33 % (2 windows decoded, none replaced; ≈ +2–11 %
  time); with a spliced restart (the first 1.6 s of utterance 2 said again 0.15 s before it) tiny.en reproduces the
  report — "all prisoners passed their(8.12–10.26 s) time…", one take, "their" stretched 2.1 s — and the re-decode
  writes both takes with their times ("All prisoners pass their time. All prisoners pass their time in absolute…",
  second take at 8.86 s); tiny wrote both takes in the main pass already (re-decode replaced nothing). VAD chunking:
  both models wrote both takes, but plain-fixture WER tiny.en 1.92 → 6.41 % (short contexts: "pass" for "passed",
  "tablespoon full", "rat" for "wretch"), tiny 8.33 → 8.33 %, ≈ 2–2.3× the time — hence opt-in. Not measured here:
  large-v3-turbo (not on this host) and the reporter's file; the 1 s / 0.35 s / 3 s / 1.5 s values come from the
  report (assumption: they hold for other speakers and languages). Limits: a take the re-decode also writes once stays
  hidden; acceptance needs strictly more words, so a re-decode that fixes timing without adding a word changes nothing
  (captions still warn); a re-decoded word timed across a guarded edge differently from the original may be written
  twice there; the web Transcribe dialog has no chunking control yet (docs/gaps.md). Garbled words are found only
  as non-Latin letters in a Spanish / English transcript: Latin nonsense ("janeter", "Pen") is not detectable
  lexically, so such words stay next to the re-decode's words unless they lie between two garbled ones; a real word
  between two garbled ones is dropped with them.
- Verbatim prompts (TC-003): `verbatim` puts the language's filler prompt (Spanish `Eh... em, bueno, o sea, este...
  mmm, ¿vale? Ah, eh, pues...`, English `Um, uh, so, like, you know... hmm, okay? Ah, er, well...` — the English one is
  our assumption) and `initialPrompt` at the start of the running text, OpenAI semantics: it conditions the first
  window and the following ones through the previous text until a prompt reset. Encoding is byte-level BPE from the
  model's `tokenizer.json` (`core/tokenizer.ts encode`, round-trip tested on the real tokenizer). Observed: carrying
  the prompt into every window (our first version) derailed tiny.en into "Oh, oh, oh…" loops, hence OpenAI's
  semantics. `conditionOnPreviousText: false` is the OpenAI option. Never a word of punctuation only (every decode,
  `worker/whisper.ts`): the prompt's "..." makes verbatim decodes write " ..." as a word and "...y" before the next
  word (reporter's large-v3-turbo re-decodes: "motor ...[13.86-14.04] ...y[14.04-14.08] correr"); OpenAI's
  `merge_punctuations` joins only single marks, so a word of punctuation marks (OpenAI's prepend / append sets,
  ellipses, ¿ ¡ « ») joins the word before it (opening marks the word after) and a leading ellipsis goes to the word
  before without doubling what it already ends with — "motor...", "y" (the first version wrote "motor......"); its
  time is dropped. "%", "€", "&" are said, so they stay words. Test:
  `speech-hidden-takes.test.ts` "a re-decode writes no word of punctuation only".
- Segment scores (TC-003): `avgLogprob`, `noSpeechProb`, `compressionRatio` (and `temperature`) per segment in the
  result; stored as `Transcript.segments` (media-time flicks, project-files.md v10 table), merged inside a mix's coverage.
- Word bounds against speech frames (TC-004): bounds snap (split at pauses, grow ≤ 250 ms into voice, tighten) to the
  energy VAD; when the media's voice analysis (`voice-analysis` job, spec 14 TC-001) exists by the end of
  recognition — the engine starts it next to the transcription — its speech/breath frames decide which words lie in
  silence and which known phrases are over non-speech (`guard.frames: "voice-analysis"`). Decision from a
  measurement (LJ fixture, tiny.en, build VM): snapping to the voice analysis' speech class moved the end of
  "unchecked." 0.28 s early (boundary error max 280 ms vs 40 ms with the energy VAD) and split the single reader into
  2 speakers; with energy snapping and voice-analysis presence: max 40 ms, 1 speaker, WER unchanged.

### 11.4 Catalogue, recommendation, downloads (SG-020…SG-023)

- `whisper-large-v3-turbo`: `onnx-community/whisper-large-v3-turbo_timestamped` @ `b3f77bf9a8c4d5ea3415827033d1ffea7955fd9a`,
  six files (3.24 GB incl. `encoder_model.onnx_data` 2.55 GB), MIT upstream (the card has no licence field);
  `whisper-large-v3-turbo-fp16`: the fp16 encoder/decoder of the same revision (1.62 GB), `gpuOnly`. Per-file sha256
  from the research manifest (LFS ids) and, for the JSON files, hashed from the downloaded files of that revision.
  No medium, no int8/q8 exports (research: broken or slower). fp16 tensors are converted at the session boundary
  (`worker/sessions.ts`).
- Validation (SG-023): `validateSpeechCatalog` (zod, strict) refuses entries with bad ids, hashes, sizes, file names
  (no paths), duplicate files or ids, or without config/encoder/decoder; the others load; refusals show in the
  capability reason (Preferences) — fuzzed with fast-check.
- Recommendation (SG-021, `recommendModel`): a usable GPU → turbo (fp16 only with CUDA and ≥ 6 GB VRAM — deviation:
  the spec also lists WebGPU, but with WebGPU the decoder stays on the CPU where fp16 is 2–4× slower); CPU only with
  ≥ 16 GB (≥ 15.5 GiB reported) and ≥ 8 cores → turbo fp32; else small. The engine default follows it.
- Default not installed (reported: the default became `whisper-large-v3-turbo-fp16` while only the fp32 turbo was
  downloaded, and every `transcribe` without a model failed): a request that names no model runs on the best
  installed model that fits (`SpeechModelStore.fallbackFor`: the same model in another precision first — same
  revision, size and languages, fp32 before fp16 — then the largest installed, GPU-only models last; English-only
  models only for `language: "en"` without translation), and the result carries `modelFallback {requested, reason}`
  (the MCP transcribe report too). A request that names an uninstalled model is refused as before
  (`SPEECH_MODEL_NOT_INSTALLED`, HTTP 409; MCP `E_NO_SPEECH_MODEL` with the `install_speech_model` hint). The web
  dialogs always name their model, so they are unchanged. Test: `apps/engine/test/speech-model-fallback.test.ts`
  (fails before: 409).
- Downloads (SG-022, `tools/download.ts`, shared by the speech, vision and Describe-it stores and the CUDA provider):
  `.partial` files resumed with HTTP Range after a transient error (network, 408/425/429/5xx) with exponential
  backoff (1 s, 2 s, … 5 retries), a server that ignores Range restarts the file (the only restart), the sha256 covers
  the whole file, cancellation keeps the partial file for the next attempt, a checksum mismatch deletes it,
  `install.json` written atomically. A retry measures the partial file only after its last write has landed (Node 20
  fails the transfer while that write is pending, and the bytes ended up in the file twice). Tested against a server that
  drops connections mid-body.

### 11.5 Streaming and JS hot spots (SG-013, SG-014)

- Audio streams from ffmpeg into the log-mel front end (`LogMelStream`, equal to the batch spectrogram — property
  test), the 10 ms levels and, with speaker labels, a scratch file. The raw spectrogram stays in memory up to 64 MB
  (≈ 21 min of 128-band frames) and then moves to a scratch file; windows are read back 1.5 MB at a time. No whole-file
  sample array or spectrogram is held for recognition.
- Hot spots: the timestamp rule compares log Σ exp over timestamps with the best text logit (no full log-softmax per
  step); the chosen token's log-probability from one log-sum-exp; beam top-k in one pass (`topK`); the FFT with
  precomputed per-level twiddles and no allocation per frame/call; `fill` instead of loops in the filters; identity
  beam gathers not copied. Each is tested equal to the previous implementation (property tests).

### 11.6 UI and MCP (SG-030…SG-032)

- Preferences ▸ Transcription: Processor (Automatic / CPU / GPU, with the GPU reasons), Accuracy (Standard / Best),
  *Check the GPUs again*, the providers with reasons, NVIDIA GPU (CUDA) on Linux (Enable NVIDIA GPU: licence +
  size confirmation, download progress, provider and runtime status, guidance, Remove — the engine asks the user to
  approve removals requested by agents), and per model "Runs on: <device> · N threads", "≈ x min per 10 min of audio
  (estimated)" / "(measured, last run)" and *Recommended for this computer*.
- Generate Transcript dialog: Accuracy, *Keep filler words (verbatim)*, the Runs-on/speed line.
- Jobs panel: "Ran on: … (fell back: …)" for transcriptions.
- MCP: `list_speech_models` (recommended, runsOn, speed), `transcribe {device, accuracy, verbatim, initialPrompt,
  conditionOnPreviousText}` (results carry device, accuracy, guard), `engine_status` (`speech`: providers, chosen,
  threads, recommended model, CUDA state). English + Spanish strings.

### 11.7 Measurements (SG-041)


Research numbers (before this work, spec 16 §0 — M4 Max, build VM, RTX 3060): turbo is the most accurate (Spanish
voice-over WER 3.4 % vs small 6.8 %), RTF 0.256 on the M4 Max CPU, 0.215 with the WebGPU encoder, 0.155 on the RTX
3060 with CUDA + greedy. Post-implementation reruns, all **measured** on the build VM (16 shared EPYC-Rome vCPU,
30 GB, Node 24.22.1, onnxruntime-node 1.30.0, CPU only — no GPU), the LJ fixture (71.6 s, English, language given),
8 threads, with the VM bench lock held; the VM was shared with other agents' test suites, so the load average is
given per run. Rerunnable: the private harness (`research/whisper/harness/bench.ts`, copied with paths to the two
checkouts) and `pnpm exec vitest run apps/engine/test/speech-model.e2e.test.ts` with
`JASPER_SPEECH_MODELS_DIR` / `JASPER_SPEECH_TURBO_DIR`.

| Run (load average) | Config | RTF before (85e1bc76) | RTF after | JS ms per decoder run before → after |
|---|---|---|---|---|
| round 1 (2.0 → 7.3) | tiny greedy | 0.046 | 0.045 | 6.96 → 5.87 |
| | tiny beam 5 | 0.096 | 0.090 | 19.27 → 13.11 |
| | turbo greedy | 0.238 | 0.241 | 8.26 → 6.66 |
| | turbo beam 5 | 0.317 | 0.328 | 25.58 → 17.09 |
| round 2 (11.6 → 12.1) | tiny greedy / beam 5 | 0.051 / 0.122 | 0.043 / 0.105 | 7.50 → 5.86 / 21.98 → 13.24 |
| | turbo greedy / beam 5 | 0.280 / 0.349 | 0.251 / 0.344 | 9.38 → 6.94 / 28.16 → 17.13 |

"JS per decoder run" = recognition time minus ONNX Runtime run time, divided by the decoder runs: it also contains
the log-mel front end, alignment (DTW), word timing and refinement, which do not scale with tokens. The per-token hot
spots alone (`micro.mts`: the same random 51,866-token logits through the old and the new functions, single thread,
interleaved, load ≈ 20): greedy step 1.39–1.59 → 0.52 ms (**2.7–3.0×**), beam-5 step (5 rows: filters,
normalisation, top-6) 8.36–8.38 → 3.06–3.36 ms (**2.5–2.7×**), log-mel of 30 s + 30 s padding (128 bands)
430–467 → 294–312 ms (1.45×) — SG-013's ≥ 2× per token is met for the per-token work; end to end the JS share falls
by 1.2–1.5×, and recognition time is dominated by ONNX Runtime (turbo's encoder: 12 s of 17 s). Greedy is now the
default: turbo 0.24 vs 0.32 RTF for beam 5 on this machine.

| Check (engine job, `speech-model.e2e.test.ts`) | Result |
|---|---|
| tiny.en greedy | WER 1.92 %, boundary error mean 18 ms / max 40 ms, no word outside the speech (historical beam 5: 1.9 %, 18 / 40 ms) |
| tiny (auto) + speaker labels | en p 0.999, WER 8.33 %, 1 speaker |
| sequence mix (trimmed, offset) | WER 6.15 % |
| silence gap (30 s of digital silence inserted at a pause) | 0 words in the gap; WER 5.56 % before it, 2.50 % after it |
| tiny.en without previous text | WER 1.92 % |
| turbo greedy / beam 5 / verbatim | WER 1.92 % / 1.92 % / 2.56 %; RTF 0.307 / 0.374 / 1.01 (4 threads, job slots; the verbatim prompt triggered temperature fallbacks on this English fixture) |

Memory (SG-014), one hour (LJ fixture × 50 = 59.7 min WAV), tiny greedy, 8 threads, `/usr/bin/time -v` of the
worker: before 1.81 GB peak RSS, 3 min 56 s; after **1.25 GB**, 2 min 40 s (the 71.6 s clip alone peaks at ≈ 1.1 GB
— model and runtime); 7,900 vs 7,882 words (the guard dropped 18 words lying in silence between the repeated clips).

CUDA delivery on the build VM (Linux x64, no NVIDIA driver; `SPEECH_CUDA_PACKAGE=… vitest run
apps/engine/test/speech-cuda.e2e.test.ts`): the pinned 236 MB package downloaded through a server that dropped the
first transfer at 20 MB, resumed with a Range request, verified, extracted and installed in 6.4 s (local server);
the worker loaded ONNX Runtime 1.30.0 from the app-directory copy; CUDA was reported unavailable ("Failed to load
shared library") with the missing NVIDIA libraries listed.

#### 11.8 Real NVIDIA hardware (SG-040/041, measured 2026-10-26)

Machine: vast.ai container (Ubuntu 24.04.5, host kernel 6.8), **RTX 4060 Ti 16 GB**, driver 580.173.02, 36 vCPU
Xeon E5-2696 v3 @ 2.3 GHz, 62 GB; dedicated to this run (load average 0.4–4.3). Code: `feat/wf-speech` = integration
`feat/workflow` 947d33f4 + the commits of this verification; Node 24.11.1, onnxruntime-node 1.30.0, the CUDA provider
downloaded by the engine (NuGet 1.30.0, sha256 pinned). The host had the CUDA **12.8** toolkit and cuDNN 9.8 for
CUDA 12 only. Fixture: the LJ composite (71.6 s, English); 8 threads. Rerunnable:
`SPEECH_GPU_E2E=1 JASPER_SPEECH_MODELS_DIR=<dir> vitest run apps/engine/test/speech-gpu.e2e.test.ts` (and
`speech-cuda.e2e.test.ts` with `SPEECH_CUDA_PACKAGE`).

| Check | Result |
|---|---|
| NVIDIA runtime detection with only CUDA 12.8 | missing `libcudart.so.13`, `libcublas.so.13`, `libcublasLt.so.13` (driver, GPU, VRAM, cuDNN 9, cuRAND 10 found); the probe reports CUDA unavailable with that reason. The guidance named nonexistent package names and did not say why CUDA 12 is not enough — fixed (`cudaGuidance`, regression test): it now says the CUDA 13 runtime can sit next to CUDA 12 and names NVIDIA's apt packages and pip wheels |
| CUDA 13 runtime added (pip `nvidia-cuda-runtime` 13.4.92, `nvidia-cublas` 13.8.1.7, `LD_LIBRARY_PATH`) | runtime ok; cuDNN 9.8 built for CUDA 12 loaded with it (assumption confirmed only for these models) |
| Enable NVIDIA GPU (engine route) | provider downloaded from NuGet, verified, installed in 14 s; resume after a dropped transfer verified with the real package (`speech-cuda.e2e`) |
| Provider probe | CUDA available (RTX 4060 Ti), WebGPU available (Dawn on Vulkan), CPU; chosen encoder CUDA |
| tiny.en, encoder on CUDA | calibration 7.78 (CPU) vs 7.0–7.15 ms/token (CUDA): < 10 % faster → decoder stays on the CPU; RTF 0.056 vs 0.051 on the CPU (tiny is too small for the GPU to help); WER 1.92 %; **text identical to the CPU run** |
| large-v3-turbo, CUDA + greedy | calibration 31.9 (CPU) vs 15.5 ms/token (CUDA) → decoder on CUDA; RTF **0.076** (0.094 for the first job, which calibrates) vs **0.354** on the CPU = 4.7× faster; WER 1.92 %; **text identical to the CPU run**; model load 3.7 s |
| large-v3-turbo, beam 5 ("Best") | encoder CUDA, decoder CPU (beam search): RTF 0.209, WER 1.92 % |
| large-v3-turbo-fp16, CUDA | decoder calibrated 151.7 (CPU, fp16) vs 15.1 ms/token → CUDA; RTF 0.134, WER 1.92 % (fp32 is faster on this GPU) |
| WebGPU (NVIDIA GPU support off) | encoder WebGPU; tiny.en: calibration 7.49 vs 19.7 ms/token → CPU decoder, RTF 0.049; turbo: 31.3 vs **9.9 ms/token → device-resident WebGPU decoder** (SG-004 two-session path), RTF **0.079**; both **identical to the CPU text**; turbo beam 5 on WebGPU encoder 0.22 |
| GPU error mid-job (historical injected-fault run) | job reran on the CPU, WER 1.92 %. The production fault hook and duplicate E2E were removed in the test audit; `speech-gpu.test.ts` still drives the real worker retry with a failing ONNX session, and `speech-service.test.ts` covers a killed worker and service retry. |
| Speech suites on the box (CPU real-model e2e included) | 108 tests pass; the e2e "unconditioned job" asserted a CPU device and failed where `auto` picks the GPU — fixed by asking for the CPU |

Observations: the WebGPU-resident decoder beat both the CPU and the CUDA decoder for turbo here (9.9 vs 15.5 ms/token:
CUDA copies the key/value cache every step, research §0); with CUDA available the engine still prefers CUDA for the
encoder (probe order) — per-machine, the calibration only chooses the decoder. Not run on real hardware: Windows
(WebGPU via D3D12, the DirectML exclusion), macOS (WebGPU on Metal; research measured it), AMD/Intel GPUs, a desktop
package; the CUDA provider with a distribution-installed CUDA 13 (here pip wheels via `LD_LIBRARY_PATH`).

## 12. Spec 17: scoring readings and glossary prompts

Spec: [docs/specs/17-script-correction.md](../specs/17-script-correction.md) SC-032…037, SC-040, SC-074, SC-075,
SC-092; details, tests and measurements in [script-correction.md](script-correction.md) ("Speech scoring and glossary
prompts").

- **Scoring** (`worker/score.ts`, `WhisperModel.encodeRange` / `scoreReadings`): `jasper-speech score` decodes the
  media once, loads the model once, encodes each distinct window (≤ 30 s, zero-padded like a transcription window)
  once and runs one uncached, batched decoder pass per reading `[sot, lang, transcribe, notimestamps] + Σ encode(' ' +
  word) + [eot]` (no prompt): LL = Σ full-vocabulary log-softmax of every text token and eot, per-word tokens /
  log-probabilities / mean probability, and forced word times from the same pass's cross-attention (the alignment
  heads, z-score, median filter and DTW of §3 step 6), refined by `refineWords` keeping every word. Engine:
  `SpeechService.score(req, signal, opts)` (engine-internal; request in media flicks; JobErrors). Device plan,
  session fallbacks and the GPU → CPU retry are shared with transcription (`withDeviceFallback` in `worker/run.ts`).
- **Glossary prompts** (`core/glossary.ts`): `TranscribeOptions.glossary` (≤ 40 terms ≤ 64 characters, part of the
  dedupe key) is carried into every window's prompt after the part of the verbatim / custom initial prompt still in
  the running text, within the 223-token cap (the initial prompt itself keeps OpenAI's semantics of §11.3); when a
  carried term occurs ≥ 3 times within 10 s, the window is decoded again without the glossary and the unprompted text
  is kept when it differs; `guard.glossary {terms, tokens, events, replaced}` in the result and MCP.
- Measured on the build VM (turbo, CPU, LJ fixture, packed windows): scoring 19.0 s per speech minute without the
  once-per-job model load (27.1 s with it), transcription without previous text 35.4 s per speech minute.

## 13. Merge edges never keep a word twice

`replaceWindowWords` (`core/gaps.ts`; used by the VAD-chunk merge zones, the hidden-take re-decode and the
wordless-span pass): an outside word next to the replaced window is dropped when the incoming edge word
already says it — the same word overlapping it in time, or a symbol / punctuation within 0.25 s that the incoming word
holds at that end. The reporter's transcript read "El 99% % de las", "el otro 1% % %" and "Una tortura. tortura.": one
pass wrote "99 %", the other "99%", and the "%" (its midpoint just past the window) stayed beside the glued word,
clamped to the time left. Test: `apps/engine/test/speech-hidden-takes.test.ts` "a replaced window never keeps a neighbour its edge word already
says" (fails before: `El 99% % de`).

## 14. Kept spans: chunked transcription of what a sequence keeps

`apps/engine/src/speech/kept-spans.ts` (engine-internal, reusable by any job: Rebuild from script uses it; the
restarts-across-clip-boundaries work can call it with its own job context). `transcribeKeptSpans(speech, {mediaKey,
streamIndex?, spans, language?, model?, accuracy (default best), device?, padSeconds (default 0.2), duration?}, signal,
opts)`:

- the spans (media flicks, e.g. `keptSpans` of `@jasper/project/script-fix`) are padded by `padSeconds` either side,
  clamped to the media and merged where the padding overlaps (`paddedRanges`);
- ONE worker run (`SpeechService.transcribeSpans`): the media decoded once, the model loaded once, each range
  transcribed the `chunking: "vad"` way within it (VAD chunks decoded alone, a second pass with shifted boundaries,
  merged — `transcribeSpans` in `worker/run.ts`, spec field `spans` in samples); the language is detected on the first
  range with voice and kept for the others; no safety passes (wordless spans, hidden takes: the VAD chunks already write
  restarts); the usual word-bound refinement; GPU → CPU fallback as transcription; cancellation through the signal;
- the words come back per requested span by the sequence transcript's rule (midpoint, or a word whose start the span's
  start cuts off, `heardInSpans`) and clamped into it, so words heard only in the padding (a removed take next to the
  cut) are never returned.

Test: `apps/engine/test/speech-hidden-takes.test.ts` "kept spans (Rebuild from script)…" (fake decoder: only the kept
take's words, chunked, no re-decode pass). Not measured with a real model here (no Whisper on this host): the speed is
the `chunking: "vad"` figure of §11.3 over the kept audio only.

## 15. Parakeet: the default model

NVIDIA Parakeet TDT 0.6B v3 (CC BY 4.0), int8 ONNX by Ilya Stupakov, pinned in the catalogue (`engine: "parakeet"`,
660 MB). It is a transducer: one encoder pass over the audio and a small step per token, where Whisper decodes 30 s
windows with a language model. It runs in the same worker on the same ONNX Runtime (`worker/parakeet.ts`).

**What it does not do.** 25 European languages; no translation, prompt, glossary, verbatim mode or accuracy setting;
no reading scores (Fix Transcript). ONNX Runtime's GPU providers do not run its int8 products: a GPU needs its
half-precision weights (§16); the CPU keeps the int8 ones.

**Choice** (`SpeechService.checkModel`, `modelRefusal`). It is the recommended model on every computer. A request that
names no model and asks for something it cannot do runs on an installed Whisper model, the recommended one first, and
the result says why (`modelFallback`); with none installed the refusal names the one to download. A request that names
Parakeet is refused instead. The Transcribe dialog leaves the default Parakeet unnamed, so speech in an unknown language
can still go to Whisper. It remembers a model only when the user picks another than the default; models remembered by
earlier builds are dropped once, because those builds also stored an untouched default.

**Audio.** VAD chunks (`core/chunks.ts`), one pass, each decoded alone; a chunk over 30 s is split at its quietest frame.
The samples are read back from a scratch file (≈ 230 MB per hour of audio).
Then the wordless-voice net of §11.3. The hidden-take pass is Whisper's: a transducer writes a repeated phrase each time.

**Word times.** A token's frame and duration (80 ms grid), refined against the audio like Whisper's. The first word after
a pause comes ≈ 0.2 s early (median 0.20 s over 35 Spanish chunks, 0.24 s over 12 English sentences), so short ones lay
in the silence and the guard dropped them (7 in 5 min); `settleInVoice` moves them onto the voice within 0.5 s.

**Guard.** The energy mask only, never the voice analysis: that took quiet asides Whisper hears too, and Parakeet
often finishes before the analysis, so the text depended on which came first. In the app, 2 min of speech: 226 → 230
words clean, 158 → 198 under loud music. Music alone (2 min) and modulated noise (1 min) give 0 words.

**Language.** The model does not report it. `core/language.ts` reads it from function words. A mean word confidence
below 0.7 over ≥ 5 words means a language it does not know: Japanese, Mandarin, Cantonese, Korean and Hindi clips gave
0.45–0.61; German, English, French and Spanish gave 0.88–0.99, music louder than the voice included. A Vietnamese clip
gave no words, which reads as "no speech". A recording partly in an unknown language is judged as a whole.

**CPUs without VNNI.** The int8 products overflow there in ONNX Runtime's default kernels and the text is garbage: on an
emulated Haswell (qemu) a 24 s clip came out as three words, confidence 0.53. `session.x64quantprecision` selects the
exact kernels: the same words as here but one, confidence 0.95 (0.95 with VNNI). Not timed on such a CPU.

**Measured** (Ryzen 7 7700, 8 threads, CPU, shared host at load ≈ 4):

| | Parakeet | Whisper large-v3-turbo |
|---|---|---|
| Private Spanish recording, first 5 min | 3.0–3.4 s + 2.8 s load | 153 s, 5.6 GB |
| The whole recording (55 min) | 42 s with load, 1.4 GB | not run |
| Word errors on 158 scripted words (retakes inflate both) | 24.1 % (38) | 24.7 % (39) |
| LJ fixture (71.6 s) | WER 1.28 %, word bounds 19 ms mean, 40 ms max | §11 |

On that recording Whisper wrote an outro nobody said, twice; Parakeet wrote none. Both misspell product names: Fix
Transcript corrects them from the script or the glossary, and needs a Whisper model.

**`origin`.** Its transcripts keep `origin: "whisper-local"` (local recognition) and name the model in `model`: a new
enum value would need a schema bump and make the projects read-only in older builds.

**Not run:** macOS, Windows, ARM, a real CPU without VNNI, and the 21 other languages.

Tests: `speech-parakeet.test.ts` (worker, fake runtime), `speech-parakeet-choice.test.ts` (choice of model),
`speech-model.e2e.test.ts` (real weights when installed).

## 16. Speed on a GPU

Measured on a Ryzen 5900X with an RTX 3080 Ti (12 GB) that other work shared, private Spanish recordings, whole worker
process (start, model load, voice detection, words). "Before" is `f0c426ebf`.

| | Before | Now | Words that differ |
|---|---|---|---|
| Parakeet, 722 s of a sequence mix | 56.0 s (int8, CPU, 8 threads) | **6.6 s** cold, 2.5–2.7 s warm (CUDA) | 1.50 %, starts 3 ms apart on average, 380 ms at most |
| Whisper turbo, a 2 454 s recording, the same options, whole job in the engine | 822 s (logged) | **94 s** (fp16) | 0.86 % (32 of 3 711), starts 3 ms apart on average, 20 words over 80 ms, 1.6 s at most |
| Parakeet, 300 s, WebGPU encoder | 15.1 s | 7.4 s | not compared |
| Whisper turbo, 300 s, glossary and safety passes, WebGPU only | 106.1 s | 48.3 s (fp32) | none, 20 ms at most |
| The same, CUDA encoder and WebGPU decoder, fp16 | 106.1 s | **24.7–27.0 s** | 0.63 % (4 of 632), starts 4 ms apart on average, 6 words over 80 ms |

- **CUDA and its visibility.** A new app directory starts without the CUDA provider (236 MB), which is downloaded by itself
  (§11.2); until it is there jobs run on WebGPU or the CPU. The result's `device.hint` names the missing step (install
  the NVIDIA runtime, download the half-precision weights, close programs), in the job log, the Jobs panel and Preferences.
- **Half precision** (`halfOf` in the catalogue): the GPU weights are a download of their own. A job uses
  them when they are installed and the GPU runs the decoder too (Parakeet: whenever a GPU runs the encoder).
- **Together** (`worker/together.ts`): up to 8 Whisper chunks share the decoder passes; Parakeet joins pieces of similar
  length in an encoder pass and up to 128 in a joint step.
- **Memory** (`gpuNeedMb`): encoder + 3 × decoder + 2.2 GB + 210 MB per chunk, fitted to measured peaks (turbo fp16
  4.5 / 5.3 / 6.0 GB with 1 / 4 / 8 chunks, fp32 7.0 GB with 4, Parakeet 3.6 GB). The batch is what fits in the free
  memory with 1 GB left for the desktop; none fits → CPU. With 1.8 GB more to spare WebGPU keeps its buffers
  (`JASPER_WEBGPU_KEEP_BUFFERS`): 24.7–27.0 s against 30.3 s. A batch that still finds too little runs again in halves.
- **Warm process.** The worker waits 60 s with its model loaded and serves the next job of the same environment; another
  environment, the end of the wait or the engine's stop ends it. Its graphics memory stays taken meanwhile.
- **Kept results.** The same audio, model and options give the kept transcript (`cached` in the result). Otherwise
  decoded chunks are read from `cache/speech/chunks.tsv` (`worker/span-cache.ts`): the key is the chunk's audio features,
  the voice mask around it, the weights and the options, never a time, so an edit decodes only the chunks it changed.
  With 1.5 s cut out, recognition alone: Parakeet, 722 s: 4.3 → 1.2 s (16 of 82 pieces decoded); Whisper turbo, 300 s,
  cut in a pause: 20.9 → 0.3 s (none decoded). Same words as decoding everything, one start of 2 534 off by 100 ms.
  The model is loaded even when no chunk needs it (4–6 s without a warm worker).
- **Not solved:** exports and other renders can fill the card for minutes; a transcription then ends on the CPU after
  its retries, several times slower, instead of waiting for them. The mix of a sequence (50–230 s for 815 s of sound on
  the busy computer) now takes most of such a job.
- **Tried, no gain:** the encoder of turbo in batches (97 ms a window either way), the Parakeet front end with more
  threads, in batches or on CUDA; WebGPU's `simple` buffer mode runs out of memory.
