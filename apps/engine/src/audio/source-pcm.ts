// Decoded audio of source files, shared by every clip cut from them. A source stream is decoded in chunks of
// CHUNK_SECONDS at the mix rate, on one grid that starts at the media's time 0, so
//  - clips cut from one recording decode it once, however many they are;
//  - a clip's first samples are the ones a decode of the whole file gives. A decoder started at the cut itself has no
//    previous frame to overlap with (MP3, AAC) and gives 25–50 ms of silence or wrong samples: every chunk is decoded
//    from PRE_ROLL_SECONDS before its first sample, which are then cut by sample count.
// Each chunk also carries CHUNK_GUARD samples of the next one: where two decodes of the same instant differ (codecs
// that synthesise noise, AAC PNS), readers cross-fade over the guard instead of stepping.
//
// The grid only fits clips that play a file as it is (rate 1, forwards, not re-interpreted) from containers whose
// timestamps are exact to the sample; the others keep one decoder per clip (`clipDecodeArgs`).
//
// Chunks are kept on disk (pcm-files.ts, a folder per source named by its content), so a source is decoded once for
// every later export, check and analysis; `fillPcm` does it when a file is imported.
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname } from 'node:path';
import type { AudioStream, ClipReader, Rational, RenderAudioClip } from '@jasper/project';
import { FLICKS_PER_SECOND, flicksPerFrame, frameToSample } from '@jasper/project';
import { fingerprintFile } from '../media/fingerprint.ts';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { freeDiskBytes } from '../tools/fs.ts';
import { ToolError } from '../tools/process.ts';
import { hasSoxr, needsSampleExactDecode, resamplerArgs } from './decode.ts';
import { PCM_CACHE_BYTES, pcmBytes, pcmPath, pcmReady, readPcm, writePcm } from './pcm-files.ts';

/** Samples of a chunk = this × the rate. */
export const CHUNK_SECONDS = 30;
/** Samples of the next chunk stored at the end of each one. */
export const CHUNK_GUARD = 256;
const PRE_ROLL_SECONDS = 1;
/** The rate files are decoded at when they are imported: the Mix rate of new sequences. */
const FILL_RATE = 48_000;
/** Decoded audio kept in memory by one process. */
const MEMORY_BYTES = 256 * 1024 * 1024;
/** A chunk's decoder that takes longer than this is stuck (it decodes about 31 s of audio). */
const CHUNK_TIMEOUT_MS = 120_000;
/** Decoders of chunks at once. */
const DECODERS = Math.max(2, Math.min(6, Math.floor(cpus().length / 2)));

/** Containers (ffprobe `format_name` members) whose audio timestamps are exact to the sample. */
const EXACT_CONTAINERS = new Set(['mov', 'mp4', 'm4a', 'wav', 'w64', 'mp3', 'flac', 'ogg', 'aiff', 'caf']);

/** One stream of a file, decoded at a rate. */
export type PcmSource = {
	path: string;
	/** Size and modification time of the file: a changed file is another source. */
	stamp: string;
	/** Stream index in the file. */
	stream: number;
	/** Interleaved channels: 1, 2 or 6. */
	channels: number;
	sampleRate: number;
	soxr: boolean;
};

/** The samples of a clip in its source's grid. */
export type PcmSpan = {
	source: PcmSource;
	/** Source sample of the span's first one; negative = silence before the media starts. */
	from: number;
	length: number;
	/** Source channel of each output channel; -1 = muted. */
	map: number[];
};

/** Changes when the samples of a chunk would (`chunkArgs`, the file format of audio/native). */
const CHUNK_VERSION = 1;
const fingerprints = new Map<string, Promise<string>>();

/** Name of a decoded source by its content, stream and rate (40 hex digits): the folder of its chunks on disk. */
export async function sourceKey(s: PcmSource): Promise<string> {
	const id = `${s.path}|${s.stamp}`;
	let p = fingerprints.get(id);
	if (!p) {
		if (fingerprints.size > 5000) fingerprints.clear();
		p = fingerprintFile(s.path).then((f) => f.fingerprint);
		fingerprints.set(id, p);
		p.catch(() => fingerprints.delete(id));
	}
	return createHash('sha1')
		.update(JSON.stringify([CHUNK_VERSION, await p, s.stamp, s.stream, s.channels, s.sampleRate, s.soxr]))
		.digest('hex');
}

/** Size and modification time of a file (null: unreadable). */
export function stampOf(path: string): string | null {
	try {
		const st = statSync(path);
		return `${st.size}-${st.mtimeMs}`;
	} catch {
		return null;
	}
}

/** A stream as a shared source, or null: channel counts and containers the grid does not fit, an unreadable file. */
export function pcmSource(
	media: { path: string; container?: string },
	stream: AudioStream,
	sampleRate: number,
	soxr: boolean,
): PcmSource | null {
	const channels = stream.channels;
	if (channels !== 1 && channels !== 2 && channels !== 6) return null;
	if (!media.container?.split(',').some((c) => EXACT_CONTAINERS.has(c))) return null;
	if (needsSampleExactDecode(media, stream)) return null;
	const stamp = stampOf(media.path);
	return stamp ? { path: media.path, stamp, stream: stream.index, channels, sampleRate, soxr } : null;
}

/**
 * Where a clip's span `[at.offset, at.offset + at.length)` lies in its source's grid, or null when the clip needs a
 * decoder of its own (speed, reversed, interpreted footage, containers without exact timestamps).
 */
export function pcmSpan(
	clip: RenderAudioClip,
	media: { path: string; container?: string },
	stream: AudioStream,
	fps: Rational,
	at: { offset: number; length: number; sampleRate: number },
	soxr: boolean,
): PcmSpan | null {
	if (clip.speed.reverse || Math.abs(clip.speed.rate - 1) > 1e-9 || clip.mediaTime) return null;
	const source = pcmSource(media, stream, at.sampleRate, soxr);
	if (!source) return null;
	const n = source.channels;
	const own = clip.channels.map;
	if (own.length > 0) {
		if (own.length !== 1 && own.length !== 2 && own.length !== 6) return null;
		if (own.some((c) => !Number.isInteger(c) || c < 0 || c >= n)) return null;
	}
	const mute = clip.channels.mute ?? [];
	const map = own.length > 0 ? own.map((c, i) => (mute.includes(i) ? -1 : c)) : [...Array(n).keys()];
	const sr = at.sampleRate;
	const first = frameToSample(clip.start - (clip.headHandle ?? 0), fps, sr) + at.offset;
	const local = first / ((sr * fps.den) / fps.num) - clip.start;
	const content = clip.sourceIn + local * flicksPerFrame(fps);
	return {
		source,
		from: Math.round((content / FLICKS_PER_SECOND) * sr),
		length: at.length,
		map,
	};
}

/** ffmpeg arguments that write chunk `k` of a source as interleaved f32le to `out`. */
export function chunkArgs(s: PcmSource, k: number, out = 'pipe:1'): string[] {
	const start = k * CHUNK_SECONDS;
	const seek = Math.max(0, start - PRE_ROLL_SECONDS);
	const skip = (start - seek) * s.sampleRate;
	const samples = CHUNK_SECONDS * s.sampleRate + CHUNK_GUARD;
	return [
		...(seek > 0 ? ['-ss', String(seek)] : []),
		'-t',
		String(start - seek + CHUNK_SECONDS + 0.25),
		'-i',
		s.path,
		'-map',
		`0:${s.stream}`,
		'-af',
		// (first_pts: a stream that starts after the file does keeps its delay)
		`aresample=${s.sampleRate}:${resamplerArgs(s.soxr)}:async=1:first_pts=0,atrim=start_sample=${skip}:end_sample=${skip + samples}`,
		'-f',
		'f32le',
		'-ac',
		String(s.channels),
		out,
	];
}

type Entry = {
	data: Promise<Float32Array>;
	/** The samples, once decoded. */
	ready: Float32Array | null;
	bytes: number;
	/** Readers waiting for it: the decoder stops when the last one gives up. */
	waiting: number;
	stop: AbortController;
};

/** Decoded chunks in memory, least recently used first. */
const chunks = new Map<string, Entry>();
let held = 0;

let decoding = 0;
const queue: (() => void)[] = [];
async function slot<T>(run: () => Promise<T>): Promise<T> {
	if (decoding >= DECODERS) await new Promise<void>((r) => queue.push(r));
	else decoding++;
	try {
		return await run();
	} finally {
		const next = queue.shift();
		if (next) next();
		else decoding--;
	}
}

/** The file of a chunk, decoded into it when it is not there; null: decoded audio is not kept, or cannot be. */
async function chunkFile(ff: Ffmpeg, s: PcmSource, k: number, signal?: AbortSignal): Promise<string | null> {
	const dir = ff.bins.audio?.cacheDir;
	if (!dir) return null;
	try {
		const path = pcmPath(dir, await sourceKey(s), k);
		if (await pcmReady(path)) return path;
		const timeout = AbortSignal.timeout(CHUNK_TIMEOUT_MS);
		const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
		await writePcm(path, s.channels, null, (tmp) => ff.run(chunkArgs(s, k, tmp), { signal: stop }));
		return path;
	} catch {
		// (a full disk; a file that does not decode says so when it is decoded into memory)
		return null;
	}
}

/** Chunk `k` of a source, through its file. */
async function readChunk(ff: Ffmpeg, s: PcmSource, k: number, signal: AbortSignal): Promise<Float32Array> {
	if (signal.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');
	const file = await chunkFile(ff, s, k, signal);
	const kept = file && (await readPcm(file, s.channels));
	return kept || decodeChunk(ff, s, k, signal);
}

/** Decoded audio written when a file is imported, at most (about 45 minutes of stereo). */
const FILL_BYTES = 1024 ** 3;
/** Free disk space an import leaves alone. */
const FREE_BYTES = 10 * 1024 ** 3;

/** Decodes the audio of a file into its chunks ahead of the first export, as far as there is room for it. */
export async function fillPcm(
	ff: Ffmpeg,
	media: { path: string; container?: string },
	streams: readonly AudioStream[],
	seconds: number,
	signal: AbortSignal,
): Promise<void> {
	const dir = ff.bins.audio?.cacheDir;
	if (!dir || !(seconds > 0)) return;
	const free = await freeDiskBytes(dirname(dir));
	if (free !== null && free < FREE_BYTES) return;
	const count = Math.ceil(seconds / CHUNK_SECONDS);
	const soxr = await hasSoxr(ff);
	// (the cache removes what is over its limit a while after an import: many at once stop at twice the limit)
	let left = Math.min(FILL_BYTES, 2 * PCM_CACHE_BYTES - (await pcmBytes(dir)));
	for (const stream of streams) {
		const s = pcmSource(media, stream, FILL_RATE, soxr);
		if (!s) continue;
		left -= seconds * s.sampleRate * s.channels * 4;
		if (left < 0) return;
		for (let k = 0; k < count && !signal.aborted; k++) await chunkFile(ff, s, k, signal);
	}
}

/**
 * Samples `[from, from + n)` of a mono or stereo source as one channel, as ffmpeg folds it (`-ac 1`: 0.707 of each), or
 * fewer where the source ends; silence before it starts. For short looks at many places: only these samples are read.
 */
export async function readMono(
	ff: Ffmpeg,
	s: PcmSource,
	from: number,
	n: number,
	signal?: AbortSignal,
): Promise<Float32Array> {
	const out = new Float32Array(n);
	const per = CHUNK_SECONDS * s.sampleRate;
	let i = Math.min(n, Math.max(0, -from));
	while (i < n) {
		const k = Math.floor((from + i) / per);
		const at = from + i - k * per;
		const run = Math.min(n - i, per - at);
		const file = await chunkFile(ff, s, k, signal);
		const part =
			(file && (await readPcm(file, s.channels, at, run))) ||
			(await loadChunk(ff, s, k, signal)).subarray(at * s.channels, (at + run) * s.channels);
		if (s.channels === 1) out.set(part, i);
		else
			for (let j = 0; j + 1 < part.length; j += 2) out[i + j / 2] = (part[j]! + part[j + 1]!) * Math.SQRT1_2;
		i += Math.floor(part.length / s.channels);
		if (part.length < run * s.channels) break;
	}
	return out.subarray(0, i);
}

async function decodeChunk(ff: Ffmpeg, s: PcmSource, k: number, signal: AbortSignal): Promise<Float32Array> {
	if (signal.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');
	const child = ff.spawnRaw(chunkArgs(s, k), {
		signal: AbortSignal.any([signal, AbortSignal.timeout(CHUNK_TIMEOUT_MS)]),
	});
	const max = (CHUNK_SECONDS * s.sampleRate + CHUNK_GUARD) * s.channels * 4;
	const parts: Buffer[] = [];
	let have = 0;
	let stderr = '';
	child.stderr?.setEncoding('utf8').on('data', (c: string) => {
		stderr = (stderr + c).slice(-4000);
	});
	child.stdout?.on('data', (c: Buffer) => {
		if (have >= max) return;
		parts.push(c);
		have += c.length;
	});
	await new Promise<void>((resolve, reject) => {
		child.once('error', (e: NodeJS.ErrnoException) =>
			reject(
				new ToolError(
					e.code === 'ENOENT' ? 'BINARY_MISSING' : 'INTERNAL',
					`Cannot start audio decoder: ${e.message}`,
				),
			),
		);
		child.once('close', (code, sig) =>
			code === 0
				? resolve()
				: reject(
						new ToolError(
							'TOOL_FAILED',
							`Audio decoder exited ${code ?? sig}: ${stderr.trim().slice(-800)}`,
							{ exitCode: code, stderr },
						),
					),
		);
	});
	const bytes = Buffer.concat(parts, Math.min(have, max));
	const out = new Float32Array(Math.floor(bytes.length / (4 * s.channels)) * s.channels);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
	return out;
}

function chunkKey(s: PcmSource, k: number): string {
	return JSON.stringify([s.path, s.stamp, s.stream, s.channels, s.sampleRate, s.soxr, k]);
}

/** Chunk `k` of a source (interleaved), from memory or decoded. */
async function loadChunk(ff: Ffmpeg, s: PcmSource, k: number, signal?: AbortSignal): Promise<Float32Array> {
	const key = chunkKey(s, k);
	let e = chunks.get(key);
	if (e) {
		chunks.delete(key);
		chunks.set(key, e);
		if (e.ready) return e.ready;
	} else {
		const stop = new AbortController();
		const own: Entry = {
			data: slot(() => readChunk(ff, s, k, stop.signal)),
			ready: null,
			bytes: 0,
			waiting: 0,
			stop,
		};
		e = own;
		chunks.set(key, own);
		own.data.then(
			(d) => {
				own.ready = d;
				if (chunks.get(key) !== own) return;
				own.bytes = d.byteLength;
				held += d.byteLength;
				for (const [old, x] of chunks) {
					if (held <= MEMORY_BYTES) break;
					if (x === own || !x.ready) continue;
					chunks.delete(old);
					held -= x.bytes;
				}
			},
			() => {
				if (chunks.get(key) === own) chunks.delete(key);
			},
		);
	}
	const entry = e;
	entry.waiting++;
	let onAbort: (() => void) | undefined;
	try {
		if (!signal) return await entry.data;
		return await Promise.race([
			entry.data,
			new Promise<never>((_, reject) => {
				onAbort = () => reject(new ToolError('JOB_CANCELLED', 'Cancelled'));
				if (signal.aborted) onAbort();
				else signal.addEventListener('abort', onAbort, { once: true });
			}),
		]);
	} finally {
		if (onAbort) signal?.removeEventListener('abort', onAbort);
		entry.waiting--;
		if (entry.waiting === 0 && !entry.ready) {
			if (chunks.get(key) === entry) chunks.delete(key);
			entry.stop.abort();
		}
	}
}

/** Decodes the first chunk of a span ahead of its reader (a failure is reported by the read that needs the chunk). */
export function prefetchSpan(ff: Ffmpeg, span: PcmSpan, signal: AbortSignal): void {
	if (span.length <= 0 || span.from + span.length <= 0) return;
	const k = Math.floor(Math.max(0, span.from) / (CHUNK_SECONDS * span.source.sampleRate));
	loadChunk(ff, span.source, k, signal).catch(() => undefined);
}

/** Reads a span out of its source's chunks. */
export class PcmSpanReader implements ClipReader {
	private at = 0;
	private chunk: { k: number; data: Float32Array } | null = null;
	private ahead: AbortController | null = null;
	private closed = false;
	readonly channels: number;
	constructor(
		private readonly ff: Ffmpeg,
		private readonly span: PcmSpan,
		private readonly signal?: AbortSignal,
	) {
		this.channels = span.map.length;
	}

	async read(out: Float32Array[], frames: number): Promise<number> {
		if (this.closed) return 0;
		const { source, from, map } = this.span;
		const n = Math.min(frames, this.span.length - this.at);
		const per = CHUNK_SECONDS * source.sampleRate;
		let i = 0;
		while (i < n) {
			const p = from + this.at + i;
			if (p < 0) {
				const k = Math.min(n - i, -p);
				for (const c of out) c.fill(0, i, i + k);
				i += k;
				continue;
			}
			const k = Math.floor(p / per);
			const before = this.chunk?.k === k - 1 ? this.chunk.data : null;
			if (this.chunk?.k !== k) this.chunk = { k, data: await loadChunk(this.ff, source, k, this.signal) };
			if (this.closed) return 0;
			const inChunk = p - k * per;
			const run = Math.min(n - i, per - inChunk);
			copyChunk(this.chunk.data, source.channels, map, inChunk, out, i, run);
			// (a span that starts inside the guard has no previous chunk to leave)
			if (before && inChunk < CHUNK_GUARD)
				blendGuard(before, per, source.channels, map, inChunk, out, i, run);
			i += run;
			if (inChunk + run > per / 2) this.prefetch(k + 1, (k + 1) * per);
		}
		this.at += n;
		return Math.max(0, n);
	}

	private prefetch(k: number, start: number): void {
		if (this.ahead || start >= this.span.from + this.span.length) return;
		const ac = new AbortController();
		this.ahead = ac;
		const signal = this.signal ? AbortSignal.any([this.signal, ac.signal]) : ac.signal;
		// (a failure is reported by the read that needs the chunk)
		loadChunk(this.ff, this.span.source, k, signal).then(
			() => {
				if (this.ahead === ac) this.ahead = null;
			},
			() => {
				if (this.ahead === ac) this.ahead = null;
			},
		);
	}

	close(): void {
		this.closed = true;
		this.chunk = null;
		this.ahead?.abort();
	}
}

/** Copies `run` frames of a chunk from frame `at`, each output channel from its source channel; past the end: zeros. */
function copyChunk(
	data: Float32Array,
	channels: number,
	map: readonly number[],
	at: number,
	out: Float32Array[],
	to: number,
	run: number,
): void {
	const have = Math.max(0, Math.min(run, data.length / channels - at));
	map.forEach((from, c) => {
		const o = out[c]!;
		if (from < 0) {
			o.fill(0, to, to + run);
			return;
		}
		for (let i = 0, j = at * channels + from; i < have; i++, j += channels) o[to + i] = data[j]!;
		if (have < run) o.fill(0, to + have, to + run);
	});
}

/** The first samples of a chunk: from the previous chunk's guard into the chunk, linearly. */
function blendGuard(
	before: Float32Array,
	per: number,
	channels: number,
	map: readonly number[],
	at: number,
	out: Float32Array[],
	to: number,
	run: number,
): void {
	const end = Math.min(run, CHUNK_GUARD - at, before.length / channels - per - at);
	map.forEach((from, c) => {
		if (from < 0) return;
		const o = out[c]!;
		for (let i = 0; i < end; i++) {
			const a = before[(per + at + i) * channels + from]!;
			const b = o[to + i]!;
			if (a !== b) o[to + i] = a + (b - a) * ((at + i + 0.5) / CHUNK_GUARD);
		}
	});
}
