# Idle work: renders made before anybody asks

`apps/engine/src/idle/service.ts` (`core.idle`) is the engine's only scheduler of speculative renders. **Sources** say what
an open project still needs; the scheduler runs one job at a time in the queue's background lane.

```ts
core.idle.register({ name, plan(project, signal) }): () => void
core.idle.changed(projectId)          // what a source needs changed outside the document: ask again
core.idle.pause(reason): () => void   // counted; the returned function releases it
```

`plan` gets the validated document on disk (shared, never changed in place), its revision, and the sequence and frame the
editor shows once the playhead moved. It answers `IdleTask`s: `key` (identity of the result), `order` (smaller first: 0-99
captured compositions, which other work reads; 100 and up everything else) and `job`. It leaves out what is on disk.

| Event | Effect |
|---|---|
| a lease is granted, a project with a lease is saved, `changed` | sources are asked again after 3 s of quiet; a running job goes on if its key is still wanted |
| `playhead.changed` (playing or scrubbing, at most 10 per second) | the running job is cancelled; work starts again after 3 s without one |
| a job of the interactive or user lane is queued | the running job is cancelled; work starts again when none is left |
| the lease ends, the project is deleted | its work is dropped |

A cancelled task comes back: its result must keep what was finished (the frame store does). A task that failed, or that the
user cancelled in the Jobs panel, is not started again until `changed` or the project is opened again. Idle jobs are
`transient`: they are not in the journal, and one that was taken back leaves no entry in the Jobs list.

Switches: Preferences ▸ Media Cache ▸ Render in advance (`idleRendering` in the cache settings), `JASPER_IDLE_RENDER=0`.

## Sources

- `mg-bundles/idle.ts` (compositions): the masters an export of the sequence on screen would render, nearest to the
  playhead first, with 2 CPU slots. The capture browsers and encoders run at nice 19, in browsers of their own (a process
  cannot get its priority back). Compositions inside nested sequences are not made in advance. Without a playhead event
  the engine does not know the sequence on screen and nothing is made.
- `export/ahead.ts` (export chunks): the pieces of the project's last export that its edits changed; of a project never
  exported, all of the sequence on screen with the settings the Export dialog opens with (`firstExportSettings`)
  ([gpu-render.md](gpu-render.md)); only with the GPU renderer.
- `export/sound-ahead.ts` and `sound-design/ahead.ts` (the next export's sound, the next Sound Check:
  [audio-native.md](audio-native.md) "Made in advance"): orders 50 and 60; for the sequence on screen, or the first one.

The document is read from disk: edits count once they are saved.
