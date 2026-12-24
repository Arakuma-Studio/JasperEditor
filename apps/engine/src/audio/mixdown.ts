// Audio mixdown of an export or analysis (audio-mix): runs the offline mixer (`@jasper/project` OfflineMixer) over
// the export range with ffmpeg clip decoders, measures BS.1770-4 loudness of the result while writing it, and — for
// loudness normalisation — applies `target − measured` and a look-ahead true-peak limiter at the ceiling in a second
// pass (two-pass normalisation on the final mix, S04:RN-032), converging on the target and checking a lossy
// deliverable after encoding (`deliver.ts`). Output: a float32 WAV (WAVE_FORMAT_EXTENSIBLE) that every export path
// muxes as the deliverable's audio.

import { createHash, randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { endianness } from 'node:os';
import { join } from 'node:path';
import {
	defaultChannelWeights,
	type Layout,
	LoudnessMeter,
	type LoudnessSummary,
	type Mixdown,
} from '@jasper/audio-dsp';
import { installAudioFxProcessors } from '@jasper/audio-fx';
import {
	type AudioStream,
	fadeCurve,
	frameToSample,
	JOIN_FADE_MS,
	OfflineMixer,
	type RenderAudioClip,
	type RenderSnapshot,
} from '@jasper/project';
import type { MixPass1Request } from '../sound-design/measure-core.ts';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { ClipDecoders } from './clip-decoders.ts';
import { hasSoxr } from './decode.ts';
import {
	type DeliveryCodec,
	type DeliveryOutcome,
	type DeliveryParams,
	type DeliveryPassRequest,
	type DeliveryRunner,
	measureDeliveryPass,
	type Pass1,
	runDeliveryPass,
	solveDelivery,
} from './deliver.ts';
import { type MixClip, type NativeMix, type NativeUse, startNativeMix } from './native/mix.ts';
import { installRubberBand } from './rubberband.ts';

// audio-fx: the audio effect processors (clip effects and track / submix / Mix inserts) for the offline mixer.
installAudioFxProcessors();
// the Pitch Shifter's optional Rubber Band engine (a separate GPL module; missing = Signalsmith + plan warning)
installRubberBand();

/**
 * An online clip source. `container` (ffprobe `format_name`) makes streams the browser cannot decode decode
 * sample-exactly, on the timeline of the playback audio previews play (`needsSampleExactDecode`); absent = seek.
 */
export type MixSource = { path: string; streams: readonly AudioStream[]; container?: string };

export type MixdownOptions = {
	ff: Ffmpeg;
	snapshot: RenderSnapshot;
	/** mediaId → online local file (null / missing = offline: silent). */
	media(mediaId: string): MixSource | null;
	/** Sequence frames to render. */
	range: { start: number; end: number };
	/**
	 * Multi-range exports (export/ranges.ts): sequence ranges joined in this order, each mixed from its own snapshot
	 * (as a range export of it starts) and joined with JOIN_FADE_MS equal-power fades (`joinFadeGain`). Replaces
	 * `range`; `snapshot` still gives the Mix's rate.
	 */
	pieces?: readonly MixPiece[];
	/** Exact output length in samples (export duration); default the range length. */
	length?: number;
	outputLayout?: Layout;
	mixdown?: Mixdown;
	/** Two-pass loudness normalisation of the final mix. */
	normalize?: { targetLufs: number; truePeakDb: number } | null;
	/**
	 * The deliverable's audio encoding (exports): with normalisation, a lossy codec gets the limiter headroom of its bit
	 * rate and the encoded audio is decoded and checked against the true-peak target (`deliver.ts`).
	 */
	deliver?: DeliveryCodec | null;
	/** Encodes of the decoded check run at once (`deliver.ts`; the job's CPU slots, default 3). */
	parallel?: number;
	/** With `deliver`: the caller only needs the encoded audio; when the result has `encoded` it may have no `path`. */
	encodedOnly?: boolean;
	scratchDir: string;
	signal?: AbortSignal;
	onSpawn?(child: import('node:child_process').ChildProcess): void;
	onProgress?(fraction: number, stage: string): void;
	/** Analysis scopes: only these tracks / clips play; `source` skips clip gain, volume, fades and pan. */
	onlyTracks?: ReadonlySet<string>;
	onlyClips?: ReadonlySet<string>;
	clipLevels?: 'mix' | 'source';
	/** `track-inputs`: the sum of the track inputs (clips as they reach their tracks), no strips or Mix. */
	tap?: 'master' | 'track-inputs';
	/** Ignore the Mix's loudness normalisation (analysis of the mix itself). */
	withoutLoudness?: boolean;
	/**
	 * Don't keep the file (analysis): measure only. With `normalize` the delivery is still solved (the converged gain,
	 * ceiling and passes in `normalized`, nothing written: the stored loudness analysis the preview plays with).
	 */
	measureOnly?: boolean;
	/** Every rendered block (before normalisation), e.g. for activity envelopes. */
	onBlock?(planar: Float32Array[], frames: number): void;
	/**
	 * Opt-in with `onlyClips` (analysis renders of a few clips): strips none of them reaches are not processed
	 * (`OfflineMixer` `audibleClips`; the output is the same).
	 */
	skipSilentStrips?: boolean;
	/**
	 * Measure the loudness of the result (default true). `false` (measure-only renders whose caller does not read
	 * `loudness`): no meter runs and `loudness` is a silent summary.
	 */
	meter?: boolean;
	/**
	 * Renders pass 1 with the JavaScript engine when the native one does not do this mix (default `renderPass1` on this
	 * thread; exports use a worker thread).
	 */
	pass1?(): Promise<MixPass1>;
	/** Renders one clip with the JavaScript engine for the native one (default: on this thread). */
	mixClip?(req: MixPass1Request): Promise<MixPass1>;
	/** With `normalize`: also report the limiter's gain reduction (`normalized.reductionDb`). */
	reduction?: boolean;
	/** Where the delivery's passes and decoded checks run (deliver.ts `DeliveryRunner`); absent = this thread. */
	runner?: DeliveryRunner;
};

/** One range of a joined mix (`MixdownOptions.pieces`). */
export type MixPiece = { snapshot: RenderSnapshot; range: { start: number; end: number } };

/**
 * Gain of sample `k` of a `length`-sample piece of a joined mix: the equal-power join fade Clean Up gives both sides
 * of a hard cut (JOIN_FADE_MS, `fadeCurve('equal-power')`), in over the first `fade` samples after a join (`fadeIn`)
 * and out over the last `fade` before one (`fadeOut`), so the joined waveform has no step. 1 elsewhere.
 */
export function joinFadeGain(
	k: number,
	length: number,
	fade: number,
	fadeIn: boolean,
	fadeOut: boolean,
): number {
	const f = Math.min(fade, Math.floor(length / 2));
	if (f <= 0) return 1;
	let g = 1;
	if (fadeIn && k < f) g *= fadeCurve('equal-power', k / f);
	if (fadeOut && k >= length - f) g *= fadeCurve('equal-power', (length - k) / f);
	return g;
}

/** The mixer's output over the range before normalisation (`renderPass1`): plain data, so a worker can return it. */
export type MixPass1 = {
	/** The float32 WAV (null: a measure-only render without normalisation keeps no file). */
	path: string | null;
	sampleRate: number;
	channels: number;
	samples: number;
	loudness: LoudnessSummary;
	/** Wall time of the mix (the mixer, the meter, the file), ms. */
	mixMs: number;
	/** SHA-256 of the samples of a normalised mix (the delivery cache key, deliver.ts). */
	contentHash: string | null;
	/** Output sample of the mix's worst true peak (`peakTracker`); null without a meter or for silence. */
	truePeakAt: number | null;
};

/** The delivered audio encoded with the deliverable's codec, to be muxed by stream copy, and its loudness decoded. */
export type EncodedMix = { file: string; codec: DeliveryCodec; loudness: LoudnessSummary };

export type MixdownResult = {
	/** The engine that rendered it, and why not (only) the native one. */
	engine: NativeUse;
	/** The WAV file (absent with `measureOnly`, and with `encodedOnly` where `encoded` replaces it). */
	path: string | null;
	/** `deliver`: the delivered audio as encoded and checked (absent: the mux encodes the WAV). */
	encoded?: EncodedMix;
	sampleRate: number;
	channels: number;
	samples: number;
	/** Loudness of the delivered audio (after normalisation). */
	loudness: LoudnessSummary;
	/** Wall time of the mix itself (pass 1: the mixer, the meter, the file), ms. */
	mixMs?: number;
	/**
	 * Output sample of the worst true peak of a mix delivered as mixed (not normalised; `peakTracker`): where an over
	 * full scale clips (export warning AUDIO_MIX_OVER). Absent with normalisation or when not known.
	 */
	truePeakAt?: number | null;
	/**
	 * Loudness before normalisation, the gain applied (after convergence), the delivery target and how the delivery
	 * came to it (limiter ceiling, passes, the decoded check of a lossy codec: `deliver.ts`).
	 */
	normalized?: {
		before: LoudnessSummary;
		gainDb: number;
		truePeakDb: number;
		targetLufs: number;
		delivery: DeliveryOutcome;
		codec?: DeliveryCodec;
		/** `MixdownOptions.reduction`: the limiter's gain reduction per 10 ms hop (dB, 0 = none). */
		reductionDb?: Float32Array;
	};
};

/** Layout of a channel count. */
export function layoutOf(n: number): Layout {
	return n === 1 ? 'mono' : n === 6 ? '5.1' : 'stereo';
}

/** RIFF/WAVE header for float32 PCM (extensible, channel mask for 1/2/6 channels). */
export function wavHeaderF32(channels: number, sampleRate: number, frames: number): Buffer {
	const dataLen = frames * channels * 4;
	const b = Buffer.alloc(68);
	b.write('RIFF', 0, 'ascii');
	b.writeUInt32LE(Math.min(0xffffffff, 60 + dataLen), 4);
	b.write('WAVE', 8, 'ascii');
	b.write('fmt ', 12, 'ascii');
	b.writeUInt32LE(40, 16);
	b.writeUInt16LE(0xfffe, 20); // WAVE_FORMAT_EXTENSIBLE
	b.writeUInt16LE(channels, 22);
	b.writeUInt32LE(sampleRate, 24);
	b.writeUInt32LE(sampleRate * channels * 4, 28);
	b.writeUInt16LE(channels * 4, 32);
	b.writeUInt16LE(32, 34);
	b.writeUInt16LE(22, 36);
	b.writeUInt16LE(32, 38);
	const mask = channels === 1 ? 0x4 : channels === 2 ? 0x3 : channels === 6 ? 0x3f : 0;
	b.writeUInt32LE(mask, 40);
	// KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {00000003-0000-0010-8000-00aa00389b71}
	Buffer.from('0300000000001000800000aa00389b71', 'hex').copy(b, 44);
	b.write('data', 60, 'ascii');
	b.writeUInt32LE(Math.min(0xffffffff, dataLen), 64);
	return b;
}
export const WAV_F32_HEADER_BYTES = 68;

const LITTLE_ENDIAN = endianness() === 'LE';

function interleave(planar: Float32Array[], n: number): Buffer {
	const ch = planar.length;
	if (LITTLE_ENDIAN) {
		// a typed view in the WAV's byte order (little-endian hosts): the same bytes as writeFloatLE, several times faster
		const f = new Float32Array(n * ch);
		for (let c = 0; c < ch; c++) {
			const p = planar[c]!;
			for (let i = 0; i < n; i++) f[i * ch + c] = p[i]!;
		}
		return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
	}
	const buf = Buffer.alloc(n * ch * 4);
	for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) buf.writeFloatLE(planar[c]![i]!, (i * ch + c) * 4);
	return buf;
}

const BLOCK = 48_000;

/** The `loudness` of a render without a meter (`meter: false`). */
const SILENT_SUMMARY: LoudnessSummary = new LoudnessMeter(48_000, 1).summary();

/** Samples at the end of a block searched with the next one (the true-peak oversampler's delay is a few samples). */
const PEAK_TAIL = 64;

/**
 * Where a streamed mix's worst true peak is: the loudest sample of the block in which the meter's true peak rose, the
 * end of the block before included (the oversampler can carry a peak into the next block). An inter-sample peak lies
 * between two samples, so this places the worst over to within a sample or two; it measures nothing itself.
 */
function peakTracker(meter: { truePeak(): number }) {
	let max = 0;
	let at = -1;
	let tail = { value: 0, at: -1 };
	const loudest = (view: readonly Float32Array[], from: number, n: number, offset: number) => {
		let value = 0;
		let where = -1;
		for (const c of view)
			for (let i = from; i < n; i++) {
				const v = Math.abs(c[i]!);
				if (v > value) {
					value = v;
					where = offset + i;
				}
			}
		return { value, at: where };
	};
	return {
		/** After `meter.process` of `n` samples of `view` that start at output sample `offset`. */
		process(view: readonly Float32Array[], n: number, offset: number): void {
			const tp = meter.truePeak();
			if (Number.isFinite(tp) && tp > max) {
				max = tp;
				const own = loudest(view, 0, n, offset);
				at = own.value >= tail.value ? own.at : tail.at;
			}
			tail = loudest(view, Math.max(0, n - PEAK_TAIL), n, offset);
		},
		/** After `meter.flush`: a peak the oversampler still held belongs to the last samples. */
		flush(): void {
			const tp = meter.truePeak();
			if (Number.isFinite(tp) && tp > max) {
				max = tp;
				at = tail.at;
			}
		},
		at(): number | null {
			return at >= 0 ? at : null;
		},
	};
}

/**
 * Pass 1 of `renderMixdown`: the mixer over the range, metered (and hashed for normalisation), written as a float32
 * WAV when it is kept or normalised.
 */
export async function renderPass1(o: MixdownOptions): Promise<MixPass1> {
	const snap = o.snapshot;
	const mix = snap.audioMix;
	if (!mix) throw new Error('render snapshot without audioMix');
	const sr = mix.sampleRate;
	const fps = snap.settings.fps;
	const pieces: readonly MixPiece[] = o.pieces?.length ? o.pieces : [{ snapshot: snap, range: o.range }];
	// each piece's first output sample: its first frame in the joined file (the pieces' lengths added up)
	const bounds = [0];
	for (const p of pieces) bounds.push(bounds[bounds.length - 1]! + p.range.end - p.range.start);
	const outSample = bounds.map((f) => frameToSample(f, fps, sr));
	const total =
		o.length ??
		(pieces.length > 1
			? outSample[outSample.length - 1]!
			: frameToSample(o.range.end, fps, sr) - frameToSample(o.range.start, fps, sr));
	const joinFade = pieces.length > 1 ? Math.round((JOIN_FADE_MS / 1000) * sr) : 0;
	const soxr = await hasSoxr(o.ff);
	const plays = (clip: RenderAudioClip) =>
		(!o.onlyClips || o.onlyClips.has(clip.clipId)) && (!o.onlyTracks || o.onlyTracks.has(clip.trackId));
	const sourceLevels = o.clipLevels === 'source';
	let decoders: ClipDecoders | undefined;
	const mixerFor = (piece: MixPiece) => {
		let snapshot = sourceLevels ? withSourceLevels(piece.snapshot) : piece.snapshot;
		if (o.withoutLoudness && snapshot.audioMix?.loudness)
			snapshot = { ...snapshot, audioMix: { ...snapshot.audioMix, loudness: null } };
		decoders?.close();
		const own = new ClipDecoders({
			ff: o.ff,
			snapshot,
			media: o.media,
			soxr,
			signal: o.signal,
			onSpawn: o.onSpawn,
			plays,
		});
		decoders = own;
		return new OfflineMixer({
			snapshot,
			openClip: (clip, at) => (o.onlyClips && !o.onlyClips.has(clip.clipId) ? null : own.open(clip, at)),
			startSample: frameToSample(piece.range.start, fps, sr),
			...(o.outputLayout ? { outputLayout: o.outputLayout } : {}),
			...(o.mixdown ? { mixdown: o.mixdown } : {}),
			...(o.onlyTracks ? { onlyTracks: o.onlyTracks } : {}),
			...(sourceLevels || o.tap === 'track-inputs' ? { tap: 'track-inputs' as const } : {}),
			...(o.skipSilentStrips && o.onlyClips ? { audibleClips: o.onlyClips } : {}),
		});
	};
	let mixer = mixerFor(pieces[0]!);
	const channels = mixer.outputLayout === 'mono' ? 1 : mixer.outputLayout === '5.1' ? 6 : 2;
	const keep = !o.measureOnly;
	// a measure-only render with normalisation keeps its pass 1 while the delivery is solved
	const solveOnly = !keep && !!o.normalize;
	// the meter is needed for normalisation and for every kept file's report
	const meter =
		o.meter === false && !keep && !solveOnly
			? null
			: new LoudnessMeter(sr, channels, { weights: defaultChannelWeights(channels) });
	const peaks = meter ? peakTracker(meter) : null;
	// (a measure-only render may share its scratch directory: its pass 1 gets a name of its own)
	const pass1 = keep
		? join(o.scratchDir, o.normalize ? 'mix-pass1.wav' : 'mix.wav')
		: solveOnly
			? join(o.scratchDir, `mix-pass1-${randomUUID()}.wav`)
			: null;
	const fh = pass1 ? await open(pass1, 'w') : null;
	// the content of the mix (the solved delivery is remembered by it: deliver.ts DELIVERY_CACHE)
	const hash = o.normalize ? createHash('sha256') : null;
	const t0 = performance.now();
	try {
		if (fh) await fh.write(wavHeaderF32(channels, sr, total));
		const block = Array.from({ length: channels }, () => new Float32Array(BLOCK));
		let piece = 0;
		for (let done = 0; done < total; ) {
			if (o.signal?.aborted) throw new Error('aborted');
			// the last piece runs to `total` (an explicit length may differ from the frames' samples by rounding)
			const last = piece === pieces.length - 1;
			const pieceEnd = last ? total : Math.min(total, outSample[piece + 1]!);
			if (done >= pieceEnd && !last) {
				mixer.close();
				mixer = mixerFor(pieces[++piece]!);
				continue;
			}
			const n = Math.min(BLOCK, pieceEnd - done);
			const view = block.map((c) => c.subarray(0, n));
			await mixer.render(view, n);
			if (joinFade > 0) {
				const p0 = outSample[piece]!;
				const len = pieceEnd - p0;
				for (let i = 0; i < n; i++) {
					const g = joinFadeGain(done - p0 + i, len, joinFade, piece > 0, !last);
					if (g !== 1) for (const c of view) c[i] = c[i]! * g;
				}
			}
			meter?.process(view, 0, n);
			peaks?.process(view, n, done);
			o.onBlock?.(view, n);
			if (fh) {
				const bytes = interleave(view, n);
				hash?.update(bytes);
				await fh.write(bytes);
			}
			done += n;
			o.onProgress?.((done / total) * (o.normalize ? 0.6 : 1), 'Mixing audio');
		}
	} finally {
		mixer.close();
		decoders?.close();
		await fh?.close();
	}
	meter?.flush();
	peaks?.flush();
	return {
		path: pass1,
		sampleRate: sr,
		channels,
		samples: total,
		loudness: meter ? meter.summary() : SILENT_SUMMARY,
		mixMs: performance.now() - t0,
		contentHash: hash ? hash.digest('hex') : null,
		truePeakAt: peaks?.at() ?? null,
	};
}

/** The JavaScript mixer as the renderer of single clips for the native engine (native/mix.ts). */
export function clipMixer(o: Pick<MixdownOptions, 'ff' | 'signal' | 'onSpawn' | 'mixClip'>): MixClip {
	return async (req) => {
		const media = (id: string) => (Object.hasOwn(req.media, id) ? req.media[id]! : null);
		const { ff, signal, onSpawn } = o;
		const mix = o.mixClip?.(req) ?? renderPass1({ ...req, ff, media, signal, onSpawn } as MixdownOptions);
		return { path: (await mix).path!, headerBytes: WAV_F32_HEADER_BYTES };
	};
}

/** Renders the mix of `snapshot` over `range` (see MixdownOptions). */
export async function renderMixdown(o: MixdownOptions): Promise<MixdownResult> {
	const native = await startNativeMix(o, clipMixer(o)).catch((e: unknown) => failed(o, e));
	if (!('engine' in native)) return deliver(o, await (o.pass1?.() ?? renderPass1(o)), native);
	let given = false;
	try {
		if (o.onBlock)
			await replay(o, native.write, native.pass1, (block, n) => {
				given = true;
				o.onBlock?.(block, n);
			});
		if (!o.measureOnly && !o.normalize) {
			const mixed = await deliver(o, native.pass1, native.use);
			const encoded = o.deliver && o.encodedOnly ? await native.encode(o.deliver, o.scratchDir) : null;
			if (encoded) return { ...mixed, encoded };
			const path = join(o.scratchDir, 'mix.wav');
			await native.write(path);
			return { ...mixed, path };
		}
		return await deliver(o, native.pass1, native.use, native);
	} catch (e) {
		const use = failed(o, e);
		if (given) throw e; // (the caller has had blocks of this render)
		return deliver(o, await (o.pass1?.() ?? renderPass1(o)), use);
	} finally {
		native.close();
	}
}

/** A failure of the native engine: the JavaScript engine renders instead, unless the render was cancelled. */
function failed(o: MixdownOptions, e: unknown): NativeUse {
	if (o.signal?.aborted) throw e;
	return { native: false, reason: e instanceof Error ? e.message : String(e) };
}

/** Hands the blocks of a mix the native engine rendered to `onBlock`. */
async function replay(
	o: MixdownOptions,
	write: (path: string) => Promise<void>,
	{ channels, samples }: MixPass1,
	onBlock: NonNullable<MixdownOptions['onBlock']>,
): Promise<void> {
	const path = join(o.scratchDir, `mix-blocks-${randomUUID()}.wav`);
	try {
		await write(path);
		const src = await open(path, 'r');
		try {
			const raw = Buffer.alloc(BLOCK * channels * 4);
			const block = Array.from({ length: channels }, () => new Float32Array(BLOCK));
			for (let done = 0; done < samples; done += BLOCK) {
				if (o.signal?.aborted) throw new Error('aborted');
				const n = Math.min(BLOCK, samples - done);
				await src.read(raw, 0, n * channels * 4, WAV_F32_HEADER_BYTES + done * channels * 4);
				for (let c = 0; c < channels; c++)
					for (let i = 0; i < n; i++) block[c]![i] = raw.readFloatLE((i * channels + c) * 4);
				onBlock(
					block.map((c) => c.subarray(0, n)),
					n,
				);
			}
		} finally {
			await src.close();
		}
	} finally {
		await rm(path, { force: true });
	}
}

/** The limiter's gain reduction in a delivery pass, per 10 ms hop of the output (dB). */
async function gainReduction(
	pass1: Pass1,
	sampleRate: number,
	channels: number,
	total: number,
	params: DeliveryParams,
	signal?: AbortSignal,
): Promise<Float32Array> {
	const hop = Math.max(1, Math.round(sampleRate / 100));
	const out = new Float32Array(Math.ceil(total / hop));
	let written = 0;
	await runDeliveryPass({
		pass1,
		sampleRate,
		channels,
		total,
		params,
		blockSize: hop,
		signal,
		sink: (_view, n, gr) => {
			const h = Math.min(out.length - 1, Math.floor(written / hop));
			if (h >= 0 && gr > out[h]!) out[h] = gr;
			written += n;
		},
	});
	return out;
}

/** Delivers a mix: as it is, or normalised (`solveDelivery`); `native` = the native engine holds the mix. */
async function deliver(
	o: MixdownOptions,
	p1: MixPass1,
	use: NativeUse,
	native?: NativeMix,
): Promise<MixdownResult> {
	const { path: pass1, sampleRate: sr, channels, samples: total, mixMs } = p1;
	const before = p1.loudness;
	const base = { engine: use, sampleRate: sr, channels, samples: total, mixMs };
	if (!o.normalize || (!pass1 && !native))
		return { ...base, path: pass1, loudness: before, truePeakAt: p1.truePeakAt ?? null };
	const norm = o.normalize;
	const out = o.measureOnly ? null : join(o.scratchDir, 'mix.wav');
	const p1file = { path: pass1 ?? '', headerBytes: WAV_F32_HEADER_BYTES };
	const runner = o.measureOnly ? undefined : o.runner;
	// one delivery pass written to `out` (the float32 WAV every export path muxes) with its loudness
	const write = (params: DeliveryParams, path = out ?? '') => {
		if (!runner)
			return writeDeliveryWav(p1file, path, sr, channels, total, params, {
				blockSize: BLOCK,
				signal: o.signal,
				onProgress: (f) => o.onProgress?.(0.6 + f * 0.3, 'Normalizing loudness'),
			});
		o.onProgress?.(0.6, 'Normalizing loudness');
		return runner.pass(
			{ pass1: p1file, sampleRate: sr, channels, total, params, out: path, truePeak: true },
			o.signal,
		);
	};
	let outcome: DeliveryOutcome;
	let reductionDb: Float32Array | null = null;
	try {
		// (`measureOnly`: the delivery as an export of this mix would solve it, measured, nothing written)
		outcome = await solveDelivery({
			ff: o.ff,
			pass1: p1file,
			sampleRate: sr,
			channels,
			total,
			before,
			targetLufs: norm.targetLufs,
			truePeakDb: norm.truePeakDb,
			codec: o.deliver ?? null,
			soxr: await hasSoxr(o.ff),
			scratchDir: o.scratchDir,
			...(out ? { write, outPath: out } : {}),
			...(native ? { engine: native.engine, encodedOnly: o.encodedOnly } : {}),
			contentHash: p1.contentHash ?? undefined,
			...(o.parallel && out ? { parallel: o.parallel } : {}),
			...(runner ? { runner } : {}),
			signal: o.signal,
			...(o.onSpawn ? { onSpawn: o.onSpawn } : {}),
			onProgress: (f, stage) => o.onProgress?.(out ? 0.9 + f * 0.1 : 0.6 + f * 0.4, stage),
		});
		if (o.reduction)
			reductionDb = await (native
				? native.reduction(outcome.params)
				: gainReduction(p1file, sr, channels, total, outcome.params, o.signal));
	} finally {
		if (pass1) await rm(pass1, { force: true });
	}
	const { encoded, decoded } = outcome;
	return {
		...base,
		path: outcome.written || !native ? out : null,
		...(encoded && decoded && o.deliver
			? { encoded: { file: encoded, codec: o.deliver, loudness: decoded } }
			: {}),
		loudness: outcome.pcm,
		normalized: {
			before,
			gainDb: outcome.params.gainDb,
			truePeakDb: norm.truePeakDb,
			targetLufs: norm.targetLufs,
			delivery: outcome,
			...(o.deliver ? { codec: o.deliver } : {}),
			...(reductionDb ? { reductionDb } : {}),
		},
	};
}

/**
 * One delivery pass as plain data (deliver.ts `DeliveryRunner.pass`; the worker op): written to `out` like the
 * export's own passes (`writeDeliveryWav`), or measured like the delivery's measuring passes.
 */
export function runDeliveryPassRequest(
	req: DeliveryPassRequest,
	signal?: AbortSignal,
): Promise<LoudnessSummary> {
	if (req.out === null) return measureDeliveryPass(req, signal);
	return writeDeliveryWav(req.pass1, req.out, req.sampleRate, req.channels, req.total, req.params, {
		blockSize: BLOCK,
		signal,
	});
}

/** Writes one delivery pass of `pass1` to `out` as a float32 WAV and returns its loudness (`deliver.ts`). */
export async function writeDeliveryWav(
	pass1: Pass1,
	out: string,
	sr: number,
	channels: number,
	total: number,
	params: DeliveryParams,
	opts: { blockSize?: number; signal?: AbortSignal | undefined; onProgress?(fraction: number): void } = {},
): Promise<LoudnessSummary> {
	const meter = new LoudnessMeter(sr, channels, { weights: defaultChannelWeights(channels) });
	const dst = await open(out, 'w');
	try {
		await dst.write(wavHeaderF32(channels, sr, total));
		await runDeliveryPass({
			pass1,
			sampleRate: sr,
			channels,
			total,
			params,
			blockSize: opts.blockSize ?? BLOCK,
			signal: opts.signal,
			...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
			sink: async (view, m) => {
				meter.process(view, 0, m);
				await dst.write(interleave(view, m));
			},
		});
	} finally {
		await dst.close();
	}
	meter.flush();
	return meter.summary();
}

/** A snapshot whose clips play at their source level (no gain, volume, fades or pan): peak / source analysis. */
function withSourceLevels(s: RenderSnapshot): RenderSnapshot {
	const flat = { value: 0, keyframes: [] };
	return {
		...s,
		audioClips: s.audioClips.map((c) => {
			const { fades: _f, ...rest } = c;
			return { ...rest, gainDb: 0, volumeDb: flat, pan: flat };
		}),
	};
}
