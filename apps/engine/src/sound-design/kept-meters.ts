// What Sound Check measured of a signal, kept on disk under a name made of everything the signal is made from (wp-note
// audio-native "Sound Check"): a check after an edit measures only what the edit changed. The files lie with the decoded
// audio (cache kind `audio-pcm`, a folder per name), which bounds them. Kept only for the native engine's signals.
import { createHash } from 'node:crypto';
import { readFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { stampOf } from '../audio/source-pcm.ts';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { atomicWriteFile } from '../tools/fs.ts';
import type { StemMeterRequest, StemMeters } from './stem-meters.ts';

/** Raised when a measurement of the same signal comes out differently. */
const VERSION = 1;
const SUM_BYTES = 32;

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();

function fileOf(ff: Ffmpeg, req: StemMeterRequest): string | null {
	const audio = ff.bins.audio;
	const { source, background: _, ...what } = req;
	let of: unknown;
	if (source.kind === 'file') {
		if (!source.content) return null;
		of = source.content;
	} else {
		const { snapshot, clipIds, layout } = source;
		const mine = clipIds && new Set(clipIds);
		const clips = snapshot.audioClips.filter((c) => !mine || mine.has(c.clipId));
		const files = [...new Set(clips.map((c) => c.mediaId))].map((id) => {
			const m = source.media[id];
			return [id, m, m && stampOf(m.path)];
		});
		const { fps, sampleRate } = snapshot.settings;
		of = { clips, mix: snapshot.audioMix, fps, sampleRate, files, layout };
	}
	if (!audio?.binary) return null;
	const key = createHash('sha1').update(JSON.stringify([VERSION, what, of]));
	return join(audio.cacheDir, key.digest('hex'), 'meters');
}

export async function readKeptMeters(ff: Ffmpeg, req: StemMeterRequest): Promise<StemMeters | null> {
	const file = fileOf(ff, req);
	if (!file) return null;
	try {
		const b = await readFile(file);
		const data = b.subarray(SUM_BYTES);
		if (!sha256(data).equals(b.subarray(0, SUM_BYTES))) return null;
		// (used now: the cache removes the oldest first)
		await utimes(file, new Date(), new Date()).catch(() => undefined);
		return { ...(deserialize(data) as StemMeters), decoders: 0 };
	} catch {
		return null;
	}
}

/** Best effort: a full disk costs the next check its time, not this one its result. */
export async function keepMeters(ff: Ffmpeg, req: StemMeterRequest, m: StemMeters): Promise<void> {
	const file = fileOf(ff, req);
	if (!file) return;
	const data = serialize(m);
	await atomicWriteFile(file, Buffer.concat([sha256(data), data])).catch(() => undefined);
}
