# Documents of render requests, single planning, event-loop work

`apps/engine/src/export/documents.ts`, `routes/documents.ts`, `ExportService.planOnce`, `EngineClient.callWithDocuments`.

## Problem

Every still and export carried the whole project (7.9 MB for a 15-minute edit with 1 152 subtitles). The engine parsed
it, wrote it to disk, read and parsed it again in the job and validated it, on its only event loop. Measured on the
user's PC (Ryzen, engine warm, CPU profile of 13 stills): validation ≈ 0.47 s and store / read / parse ≈ 0.2 s of a
median 1.6 s still. An export was planned by the dialog, by `start` and by the job.

## How it works now

- `PUT /api/documents` takes an envelope and answers `{ref}`, a hash of the bytes. `/api/exports`, `/api/exports/plan`,
  `/api/stills` and `/api/stills/sheet` accept `{ref, revision}` wherever they take an envelope; whole envelopes still
  work. A project revision is not used as the name: unsaved edits and two windows give one revision to two documents.
- `EngineClient` does this by itself for the editor and MCP: it remembers the ref by document object (documents are
  never changed in place) and sends the whole envelope when the upload fails or the engine answers 409 `DOCUMENT_GONE`.
  An MCP process reads the document anew for every tool call: it uploads again, but equal bytes get the same ref, and
  the engine neither parses, stores nor validates them again.
- The engine keeps the last 3 documents parsed and validated (10 minutes after the last use) and all named ones in
  `renders/.requests/documents/`. Job requests name their document too, so queued and retried jobs survive a restart. A
  file that no stored request names is removed one hour after its last use (sweep at engine start and every ten minutes
  while documents are uploaded).
- `loadedDocument(envelope)` validates once per document object. Loaded documents are shared: never change one in place.
- `planOnce` keeps the last 2 plans for ten minutes. A plan is reused only for the same document, revision, sequence and
  settings, while the engine's capabilities, every media record, file and font are unchanged. Use Previews, proxies and
  multi-range exports are always planned again.

## Event loop

- A project opened by headless agent queries is loaded once per file version (inode, size, time), not once per query.
- `ProjectStoreFs.list` reads only the project files written since the last list.
- The cache service hashes the sequences of a project only when there are render previews to match them with, and
  evaluates them only when there are motion-graphic renders; it lets other work run between projects.
- An export rendered in chunks builds the FFmpeg graph of a chunk when its turn comes, not all graphs up front.

Measured on the user's PC (load average 33-49 from other work, one run, the 7.9 MB project): the same warm still took
1.3 s by name and 3.4 s with the whole document; the longest event-loop stall was 130-274 ms by name and 1.07-1.19 s with
the document. The first still after an engine start still stalled the loop for 9.3 s; the compositions bundle is built
then in a source checkout, which was not confirmed as the cause.

Still on the event loop: validating a document the engine has not seen (once per edit), hashing a sequence's segments for
the chunk keys, and the graph of each chunk.

## Tests

`apps/engine/test/render-documents.test.ts`: names and identity, a restarted store, refusals, the sweep, one upload for
several stills, an engine that lost the document, one plan per export, a new plan after a media change.
