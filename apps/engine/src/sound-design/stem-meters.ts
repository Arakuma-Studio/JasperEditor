// What Sound Check measures of one signal — a stem, or the delivered mix — in one read (wp-note audio-native "Sound
// Check"). Plain data in and out: every signal is rendered and measured on a measurement worker of its own.
import { open } from 'node:fs/promises';
import { type Layout, TruePeakDetector } from '@jasper/audio-dsp';
import {
	type ClickBurst,
	ClickDetector,
	CurveMeter,
	PresenceMeter,
	ProfileMeter,
	type ProfilePicture,
	type ProfileResult,
	type StemCurves,
} from '@jasper/audio-fx';
import { type RenderSnapshot, SOUND_CHECK_EDGE_THRESHOLDS } from '@jasper/project';
import type { MixSource } from '../audio/mixdown.ts';
import type { RenderEnv } from './measure-core.ts';
import { renderStems } from './stems.ts';

const BLOCK = 48_000;

export type StemMeterRequest = {
	sampleRate: number;
	channels: number;
	/** First sample (sequence time at the Mix rate) and number of samples. */
	start: number;
	samples: number;
	source:
		| {
				kind: 'stem';
				snapshot: RenderSnapshot;
				media: Record<string, MixSource>;
				/** null: every clip. */
				clipIds: string[] | null;
				layout: Layout;
		  }
		/** `content`: a name of its samples (its measurements are kept under it). */
		| { kind: 'file'; path: string; headerBytes: number; content?: string };
	/** The clicks too (`only`: and nothing else). */
	clicks?: boolean | 'only';
	presence?: boolean;
	/** The sum of the channels over these stretches. */
	captures?: { a: number; n: number }[];
	/** True peak (linear) per this many samples. */
	truePeakHop?: number;
	/** The delivered part `[from, to)`: its first and last samples, and its reference profile measurements. */
	delivered?: { from: number; to: number; profile: { maxSeconds: number; picture: ProfilePicture } | null };
	/** `MixdownOptions.background`. */
	background?: number | undefined;
};

export type StemMeters = {
	curves: StemCurves;
	clicks: ClickBurst[];
	presence: Float32Array | null;
	captures: Float32Array[];
	truePeak: Float32Array | null;
	edges: ReturnType<EdgeTap['result']>;
	profile: ProfileResult | null;
	decoders: number;
};

export async function measureStem(req: StemMeterRequest, env: RenderEnv): Promise<StemMeters> {
	const { sampleRate: sr, channels, start, samples } = req;
	const curves = new CurveMeter(sr, channels);
	const clicks = req.clicks ? new ClickDetector(sr, channels) : null;
	const presence = req.presence ? new PresenceMeter(sr, channels) : null;
	const captures = (req.captures ?? []).map((c) => ({ a: c.a, data: new Float32Array(c.n) }));
	const peakHop = req.truePeakHop ?? 0;
	const truePeak = peakHop > 0 ? new Float32Array(Math.ceil(samples / peakHop) + 1) : null;
	const detector = truePeak ? new TruePeakDetector(sr, channels) : null;
	const part = req.delivered ?? null;
	const edges = part ? new EdgeTap(sr, channels, part.to - part.from) : null;
	const profile = part?.profile ? new ProfileMeter(sr, channels, part.profile) : null;
	const push = (planar: Float32Array[], n: number, at: number) => {
		clicks?.push(planar, n);
		if (req.clicks === 'only') return;
		curves.push(planar, n);
		presence?.push(planar, n);
		for (const c of captures) {
			const a = Math.max(at, c.a);
			const b = Math.min(at + n, c.a + c.data.length);
			for (let i = a; i < b; i++) {
				let v = 0;
				for (const ch of planar) v += ch[i - at]!;
				c.data[i - c.a] = v;
			}
		}
		if (detector && truePeak)
			for (let i = 0; i < n; ) {
				const h = Math.floor((at + i - start) / peakHop);
				const end = Math.min(n, start + (h + 1) * peakHop - at);
				detector.process(planar, i, end - i);
				const p = detector.takePeak();
				if (h >= 0 && h < truePeak.length && p > truePeak[h]!) truePeak[h] = p;
				i = end;
			}
		if (part) {
			const a = Math.max(at, part.from);
			const b = Math.min(at + n, part.to);
			if (b <= a) return;
			const view = planar.map((c) => c.subarray(a - at, b - at));
			edges?.push(view, b - a);
			profile?.push(view, b - a);
		}
	};
	let decoders = 0;
	const { source } = req;
	if (source.kind === 'file') await readFile(source, req, push, env.signal);
	else {
		const r = await renderStems({
			ff: env.ff,
			snapshot: source.snapshot,
			media: (id) => (Object.hasOwn(source.media, id) ? source.media[id]! : null),
			startSample: start,
			samples,
			outputLayout: source.layout,
			stems: [{ name: 'stem', clipIds: source.clipIds && new Set(source.clipIds) }],
			...(env.signal ? { signal: env.signal } : {}),
			...(env.onSpawn ? { onSpawn: env.onSpawn } : {}),
			...(req.background ? { background: req.background } : {}),
			onProgress: (f) => env.onProgress?.(f, 'Rendering the mix and its stems'),
			onBlock: (_i, planar, n, at) => push(planar, n, at),
		});
		decoders = r.decoders;
	}
	return {
		curves: curves.finish(),
		clicks: clicks?.finish() ?? [],
		presence: presence?.finish() ?? null,
		captures: captures.map((c) => c.data),
		truePeak,
		edges: edges?.result() ?? null,
		profile: profile?.finish(part!.profile!.picture) ?? null,
		decoders,
	};
}

/** Reads a file of interleaved float32 samples. */
async function readFile(
	source: { path: string; headerBytes: number },
	{ channels, start, samples }: StemMeterRequest,
	push: (planar: Float32Array[], n: number, at: number) => void,
	signal: AbortSignal | undefined,
): Promise<void> {
	const f = await open(source.path, 'r');
	try {
		const raw = Buffer.alloc(BLOCK * channels * 4);
		const block = Array.from({ length: channels }, () => new Float32Array(BLOCK));
		for (let done = 0; done < samples; done += BLOCK) {
			if (signal?.aborted) throw new Error('aborted');
			const n = Math.min(BLOCK, samples - done);
			const at = source.headerBytes + done * channels * 4;
			const { bytesRead } = await f.read(raw, 0, n * channels * 4, at);
			raw.fill(0, bytesRead, n * channels * 4);
			const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
			for (let c = 0; c < channels; c++)
				for (let i = 0; i < n; i++) block[c]![i] = view.getFloat32((i * channels + c) * 4, true);
			push(
				block.map((c) => c.subarray(0, n)),
				n,
				start + done,
			);
		}
	} finally {
		await f.close();
	}
}

const r1 = (x: number) => Math.round(x * 10) / 10;

/** The first 5 ms and last 50 ms of the delivered mix (HEAD, ENDING). */
/** 10 ms blocks the ending tap keeps (0.6 s: the window `endFadeLookSec` before the end and after). */
const ENDING_FADE_BLOCKS = 60;

export class EdgeTap {
	private readonly headN: number;
	private readonly tailN: number;
	private readonly head: Float32Array[];
	private readonly tail: Float32Array[];
	private headLen = 0;
	private tailPos = 0;
	private tailLen = 0;
	/** Mean square of each 10 ms block of the last ENDING_FADE_BLOCKS blocks (a ring; `blockN` samples each). */
	private readonly blocks = new Float64Array(ENDING_FADE_BLOCKS);
	private readonly blockN: number;
	private blockPos = 0;
	private blockCount = 0;
	private blockSum = 0;
	private blockFill = 0;
	private seen = 0;
	readonly sampleRate: number;
	/** `length` samples will be pushed (unknown: every one is read). */
	constructor(
		sampleRate: number,
		channels: number,
		private readonly length = 0,
	) {
		this.sampleRate = sampleRate;
		this.headN = Math.max(1, Math.round(0.005 * sampleRate));
		this.tailN = Math.max(1, Math.round(0.05 * sampleRate));
		this.blockN = Math.max(1, Math.round(0.01 * sampleRate));
		this.head = Array.from({ length: channels }, () => new Float32Array(this.headN));
		this.tail = Array.from({ length: channels }, () => new Float32Array(this.tailN));
	}
	push(planar: readonly Float32Array[], n: number): void {
		this.seen += n;
		// between the two ends nothing is kept: only the 10 ms blocks go on being counted
		if (this.headLen === this.headN && this.seen < this.length - 2 * ENDING_FADE_BLOCKS * this.blockN) {
			this.blockFill = (this.blockFill + n) % this.blockN;
			return;
		}
		const chans = Math.max(1, this.tail.length);
		for (let i = 0; i < n; i++) {
			const h = this.headLen < this.headN;
			let e = 0;
			for (let c = 0; c < this.tail.length; c++) {
				const raw = planar[c]?.[i] ?? 0;
				const v = Number.isFinite(raw) ? raw : 0;
				if (h) this.head[c]![this.headLen] = v;
				this.tail[c]![this.tailPos] = v;
				e += v * v;
			}
			if (h) this.headLen++;
			this.tailPos = (this.tailPos + 1) % this.tailN;
			if (this.tailLen < this.tailN) this.tailLen++;
			this.blockSum += e / chans;
			if (++this.blockFill === this.blockN) {
				this.blocks[this.blockPos] = this.blockSum / this.blockN;
				this.blockPos = (this.blockPos + 1) % ENDING_FADE_BLOCKS;
				if (this.blockCount < ENDING_FADE_BLOCKS) this.blockCount++;
				this.blockSum = 0;
				this.blockFill = 0;
			}
		}
	}
	/**
	 * Levels (dBFS): first 5 ms peak, last 50 ms RMS (all channels), last 10 ms peak; `fadeFromDb` the RMS of the 50 ms
	 * that began `SOUND_CHECK_EDGE_THRESHOLDS.endFadeLookSec` before the end (null when the mix is shorter); null without audio.
	 */
	result(): { headPeakDb: number; tailRmsDb: number; tailPeakDb: number; fadeFromDb: number | null } | null {
		if (this.headLen === 0 || this.tailLen === 0) return null;
		const dbOf = (v: number, power = false) =>
			v > 0 ? Math.max(-120, (power ? 10 : 20) * Math.log10(v)) : -120;
		let hp = 0;
		for (const ch of this.head) for (let i = 0; i < this.headLen; i++) hp = Math.max(hp, Math.abs(ch[i]!));
		// the tail in time order (oldest first)
		const ordered = (ch: Float32Array) => {
			const out = new Float32Array(this.tailLen);
			const start = (this.tailPos - this.tailLen + this.tailN) % this.tailN;
			for (let i = 0; i < this.tailLen; i++) out[i] = ch[(start + i) % this.tailN]!;
			return out;
		};
		let e = 0;
		let tp = 0;
		const last10 = Math.max(1, Math.round(0.01 * this.sampleRate));
		for (const ch of this.tail) {
			const o = ordered(ch);
			for (let i = 0; i < o.length; i++) {
				e += o[i]! * o[i]!;
				if (i >= o.length - last10) tp = Math.max(tp, Math.abs(o[i]!));
			}
		}
		// the 5 complete 10 ms blocks that began `endFadeLookSec` before the end (blocks are oldest first in the ring)
		const back = Math.round(SOUND_CHECK_EDGE_THRESHOLDS.endFadeLookSec / 0.01);
		let fadeFromDb: number | null = null;
		if (this.blockCount >= back) {
			let m = 0;
			for (let k = 0; k < 5; k++) {
				const age = back - k; // 1 = the newest complete block
				m += this.blocks[(this.blockPos - age + ENDING_FADE_BLOCKS * 2) % ENDING_FADE_BLOCKS]!;
			}
			fadeFromDb = r1(dbOf(m / 5, true));
		}
		return {
			headPeakDb: r1(dbOf(hp)),
			tailRmsDb: r1(dbOf(e / (this.tailLen * this.tail.length), true)),
			tailPeakDb: r1(dbOf(tp)),
			fadeFromDb,
		};
	}
}
