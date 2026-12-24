// The native engine behind `renderMixdown` (mixdown.ts): starts a session for a render, has the clips it cannot play
// rendered by the JavaScript mixer first, and is the delivery's engine. No binary, a mix it cannot do or a failure: the
// JavaScript engine renders, and `NativeUse` says why.
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { frameToSample } from '@jasper/project';
import type { MixPass1Request } from '../../sound-design/measure-core.ts';
import { audioEncodeArgs } from '../../tools/encoders.ts';
import { hasSoxr } from '../decode.ts';
import {
	DELIVERY_LIMITS,
	type DeliveryCodec,
	type DeliveryEngine,
	type DeliveryParams,
	deliveryContainerOf,
	isLossyCodec,
	type Pass1,
	verifyEncodeArgs,
} from '../deliver.ts';
import type { MixdownOptions, MixPass1 } from '../mixdown.ts';
import { type ClipStem, NativeUnsupported, nativeJob, stemSnapshot } from './job.ts';
import { NativeAudioSession } from './session.ts';

/** Which engine rendered a mix: the clips the JavaScript mixer rendered for the native one, or why it did it all. */
export type NativeUse =
	| { native: true; clips: { clipId: string; reason: string }[] }
	| { native: false; reason: string };

/** One line about it for a job's log. */
export function describeEngine(use: NativeUse): string {
	if (!use.native) return `audio: mixed by the JavaScript engine (${use.reason})`;
	const why = new Map<string, number>();
	for (const c of use.clips) why.set(c.reason, (why.get(c.reason) ?? 0) + 1);
	const clips = [...why].map(([reason, n]) => `${n} × ${reason}`).join(', ');
	return `audio: mixed by jasper-audio${clips ? `, with clips from the JavaScript engine: ${clips}` : ''}`;
}

/** Clips the JavaScript mixer renders at a time, each with one source decoder. */
const STEMS_AT_ONCE = 3;

/** Shorter measurements are done before a process would have started. */
const MIN_ANALYSIS_SECONDS = 10;

export type NativeMix = {
	pass1: MixPass1;
	engine: DeliveryEngine;
	/** Writes the mix as a float32 WAV. */
	write(path: string): Promise<void>;
	/** The limiter's gain reduction in a delivery pass, per 10 ms hop (dB). */
	reduction(p: DeliveryParams): Promise<Float32Array>;
	use: NativeUse;
	close(): void;
};

/** The render's start and length in samples. */
function rangeOf(o: MixdownOptions): { sr: number; start: number; length: number } {
	const sr = o.snapshot.audioMix?.sampleRate ?? 48_000;
	const fps = o.snapshot.settings.fps;
	const start = frameToSample(o.range.start, fps, sr);
	return { sr, start, length: o.length ?? frameToSample(o.range.end, fps, sr) - start };
}

/** Why this render does not try the native engine, or null. */
function unsuited(o: MixdownOptions): string | null {
	if (!o.ff.bins.audio) return 'jasper-audio is not installed';
	if (o.pieces && o.pieces.length > 1) return 'several ranges joined';
	const { sr, length } = rangeOf(o);
	if (length <= 0) return 'an empty range';
	if (o.measureOnly && !o.normalize && length < MIN_ANALYSIS_SECONDS * sr) return 'a short measurement';
	return null;
}

/** The JavaScript mixer's render of one clip: a file of interleaved float32 samples after a header. */
export type MixClip = (req: MixPass1Request) => Promise<Pass1>;

export async function startNativeMix(o: MixdownOptions, mixClip: MixClip): Promise<NativeMix | NativeUse> {
	const no = unsuited(o);
	const audio = o.ff.bins.audio;
	if (no || !audio) return { native: false, reason: no ?? '' };
	const { start, length } = rangeOf(o);
	const soxr = await hasSoxr(o.ff);
	const inputs = o.clipLevels === 'source' || o.tap === 'track-inputs';
	let job: Awaited<ReturnType<typeof nativeJob>>;
	try {
		job = await nativeJob({
			ff: o.ff,
			cacheDir: audio.cacheDir,
			snapshot: o.snapshot,
			media: o.media,
			startSample: start,
			length,
			soxr,
			outputLayout: o.outputLayout,
			mixdown: o.mixdown,
			onlyTracks: o.onlyTracks,
			onlyClips: o.onlyClips,
			tap: inputs ? 'track-inputs' : 'master',
		});
	} catch (e) {
		if (e instanceof NativeUnsupported) return { native: false, reason: e.message };
		throw e;
	}
	await renderClips(o, job.stems, mixClip);
	const session = new NativeAudioSession(audio.binary, job.job, { signal: o.signal, onSpawn: o.onSpawn });
	try {
		o.onProgress?.(0.05, 'Mixing audio');
		const t0 = performance.now();
		const m = await session.mix();
		const sampleRate = o.snapshot.audioMix!.sampleRate;
		return {
			pass1: {
				path: null,
				sampleRate,
				channels: job.channels,
				samples: length,
				loudness: m.loudness,
				mixMs: performance.now() - t0,
				contentHash: `native-${m.id}`,
				truePeakAt: m.truePeakAt,
			},
			engine: deliveryEngine(o, session, sampleRate, job.channels, soxr),
			write: async (path) => {
				await session.wav(null, path);
			},
			reduction: (p) => session.reduction(p, Math.ceil(length / Math.max(1, Math.round(sampleRate / 100)))),
			use: { native: true, clips: job.stems.map((s) => ({ clipId: s.clip.clipId, reason: s.reason })) },
			close: () => session.close(),
		};
	} catch (e) {
		session.close();
		throw e;
	}
}

function deliveryEngine(
	o: MixdownOptions,
	session: NativeAudioSession,
	mixRate: number,
	channels: number,
	soxr: boolean,
): DeliveryEngine {
	// (hops at the correction's own level and over are listed)
	const overDb = (o.normalize?.truePeakDb ?? 0) - DELIVERY_LIMITS.correctionMarginDb;
	return {
		pass: (p) => session.pass(p),
		write: (p, path) => session.wav(p, path),
		async encode(params, codec, file) {
			if (inPieces(codec, mixRate, channels)) {
				const args = audioEncodeArgs(codec.codec, codec.bitrateKbps, codec.channels, codec.bits);
				return session.aac(params, args, file, overDb, mixRate);
			}
			const wav = `${file}.wav`;
			await session.wav(params, wav);
			try {
				await o.ff.run(['-y', ...verifyEncodeArgs({ input: wav, output: file, codec, mixRate, soxr })], {
					...(o.signal ? { signal: o.signal } : {}),
					...(o.onSpawn ? { onSpawn: o.onSpawn } : {}),
				});
			} finally {
				await rm(wav, { force: true });
			}
			const n = String(codec.channels);
			const rate = String(codec.sampleRate);
			const args = ['-i', file, '-map', '0:a:0', '-f', 'f32le', '-ac', n, '-ar', rate, 'pipe:1'];
			const { restrict } = await o.ff.forTool();
			return session.decoded(restrict(args), codec.channels, codec.sampleRate, overDb);
		},
	};
}

/** Whether the engine encodes this codec itself, in pieces side by side (aac.rs). */
function inPieces(c: DeliveryCodec, mixRate: number, channels: number): boolean {
	const plain = c.sampleRate === mixRate && c.channels === channels;
	const m4a = isLossyCodec(c.codec) && deliveryContainerOf(c.codec).ext === 'm4a';
	return c.codec === 'aac' && m4a && plain && channels <= 2 && mixRate <= 48_000;
}

/** The footer of a decoded file (`files.rs`): its magic and its number of samples. */
const FOOTER_BYTES = 16;
export function pcmFooter(frames: number): Buffer {
	const b = Buffer.alloc(FOOTER_BYTES);
	b.write('JPCM1', 0, 'ascii');
	b.writeBigUInt64LE(BigInt(frames), 8);
	return b;
}

/** Whether `path` is a whole decoded file; one that is counts as used now (the cache removes the oldest first). */
export async function pcmReady(path: string): Promise<boolean> {
	try {
		const f = await open(path, 'r');
		try {
			const { size } = await f.stat();
			const b = Buffer.alloc(FOOTER_BYTES);
			await f.read(b, 0, FOOTER_BYTES, Math.max(0, size - FOOTER_BYTES));
			if (b.toString('latin1', 0, 5) !== 'JPCM1') return false;
			await f.utimes(new Date(), new Date());
			return true;
		} finally {
			await f.close();
		}
	} catch {
		return false;
	}
}

/** Renders the clips the engine cannot play into the files its job names. */
export async function renderClips(
	o: Pick<MixdownOptions, 'snapshot' | 'media' | 'scratchDir'>,
	clips: readonly ClipStem[],
	mixClip: MixClip,
): Promise<void> {
	const left = [...clips];
	const next = async () => {
		for (let s = left.shift(); s; s = left.shift()) await renderClip(o, s, mixClip);
	};
	await Promise.all(Array.from({ length: Math.min(STEMS_AT_ONCE, left.length) }, next));
}

/** Renders one clip alone with the JavaScript mixer into the file the job reads, unless it is there from before. */
async function renderClip(
	o: Pick<MixdownOptions, 'snapshot' | 'media' | 'scratchDir'>,
	s: ClipStem,
	mixClip: MixClip,
): Promise<void> {
	if (await pcmReady(s.path)) return;
	const snapshot = stemSnapshot(o.snapshot, s);
	const source = o.media(s.clip.mediaId);
	const from = s.clip.start - (s.clip.headHandle ?? 0);
	const dir = join(o.scratchDir, `clip-${s.path.split(/[\\/]/).at(-2)}`);
	await mkdir(dir, { recursive: true });
	try {
		const alone = await mixClip({
			snapshot,
			media: source ? { [s.clip.mediaId]: source } : {},
			range: { start: from, end: s.clip.start + s.clip.duration + (s.clip.tailHandle ?? 0) },
			length: s.frames,
			normalize: null,
			tap: 'track-inputs' as const,
			scratchDir: dir,
		});
		await mkdir(dirname(s.path), { recursive: true });
		const tmp = `${s.path}.${process.pid}-${Date.now()}.partial`;
		await pipeline(createReadStream(alone.path, { start: alone.headerBytes }), createWriteStream(tmp));
		const { size } = await stat(tmp);
		if (size !== s.frames * s.channels * 4) throw new Error('a clip rendered to another length');
		const f = await open(tmp, 'a');
		await f.write(pcmFooter(s.frames));
		await f.close();
		await rename(tmp, s.path);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
