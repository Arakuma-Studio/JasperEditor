// Stems in one pass (spec 12 §2.6 "renders the mix and stems through renderMixdown"; wp-note "Phase 5 → WP5.1"): one
// export mixer (`OfflineMixer`, the same graph `renderMixdown` runs: clip effects, strips, sends, submixes, automation,
// the master) per stem — the mix, the sound effects, dialogue, music, ambience and the bed — rendered in lock-step over
// the same range, block by block, so every clip is decoded ONCE: a clip several stems play is read from one ffmpeg
// decoder whose samples are handed to each stem's mixer (`SharedDecoders`). Each stem plays only its clips (like
// `renderMixdown({onlyClips})`); the Mix's loudness normalisation is left out (the caller applies it as the export does).
//
// Every mixer opens a clip at the same block with the same offset and reads it in the same pattern (the same snapshot,
// the same latency), so the shared buffer only ever holds about one block per clip.
// The native engine renders the same stems (audio/native/stems.ts) when it is installed and can.
import type { ChildProcess } from 'node:child_process';
import type { Layout } from '@jasper/audio-dsp';
import {
	type AudioClip,
	type Clip,
	type ClipReader,
	isSfxClip,
	OfflineMixer,
	type RenderAudioClip,
	type RenderSnapshot,
	readEssentialSound,
	type Sequence,
} from '@jasper/project';
import { ClipDecoders } from '../audio/clip-decoders.ts';
import { hasSoxr } from '../audio/decode.ts';
import { clipMixer, type MixSource } from '../audio/mixdown.ts';
import { renderNativeStems } from '../audio/native/stems.ts';
import type { Ffmpeg } from '../tools/ffmpeg.ts';

const BLOCK = 48_000;

export type StemSpec = {
	name: string;
	/** Clips this stem plays (null: every clip: the mix). An empty set is not rendered (`onBlock` is not called). */
	clipIds: ReadonlySet<string> | null;
};

export type StemsOptions = {
	ff: Ffmpeg;
	snapshot: RenderSnapshot;
	media(mediaId: string): MixSource | null;
	/** Absolute sample (sequence time at the Mix rate) of the first rendered sample, and how many to render. */
	startSample: number;
	samples: number;
	stems: readonly StemSpec[];
	/** Output layout of every stem (default the Mix's own: mono, stereo or 5.1 — `mixLayoutOf`). */
	outputLayout?: Layout;
	/** `MixdownOptions.background`. */
	background?: number;
	signal?: AbortSignal;
	onSpawn?(child: ChildProcess): void;
	/** Each rendered block of stem `stem` (planar, `n` samples), from absolute sample `at` (awaited). */
	onBlock(stem: number, planar: Float32Array[], n: number, at: number): void | Promise<void>;
	onProgress?(fraction: number): void;
};

export type StemsResult = {
	sampleRate: number;
	channels: number;
	/** First absolute sample and the number rendered. */
	startSample: number;
	samples: number;
	/** Stems rendered (an empty clip set is not). */
	rendered: string[];
	/** ffmpeg decoders of single clips started (shared by the stems; the others read the shared source chunks). */
	decoders: number;
};

type Chunk = { at: number; data: Float32Array[]; n: number };

/** Samples a shared decoder keeps behind its newest one, so a mixer opening the clip in the same block still finds it. */
const KEEP = 3 * BLOCK;

/** One decoder shared by the mixers that play the same clip span. */
class SharedClip {
	readonly tees = new Set<TeeReader>();
	private chunks: Chunk[] = [];
	private end = 0;
	private eof = false;
	/** Some samples were dropped: a new reader cannot start at the span's beginning any more. */
	trimmed = false;
	constructor(
		readonly channels: number,
		private readonly reader: ClipReader,
	) {}
	async fillTo(upTo: number): Promise<void> {
		while (this.end < upTo && !this.eof) {
			const k = Math.min(BLOCK, upTo - this.end);
			const data = Array.from({ length: this.channels }, () => new Float32Array(k));
			const got = await this.reader.read(data, k);
			if (got <= 0) {
				this.eof = true;
				break;
			}
			this.chunks.push({ at: this.end, data, n: got });
			this.end += got;
			if (got < k) this.eof = true;
		}
	}
	/** Copies `[pos, pos + frames)` into `out`; returns the samples available. */
	copy(out: Float32Array[], pos: number, frames: number): number {
		const stop = Math.min(this.end, pos + frames);
		for (const c of this.chunks) {
			const a = Math.max(pos, c.at);
			const b = Math.min(stop, c.at + c.n);
			if (b <= a) continue;
			for (let ch = 0; ch < this.channels; ch++)
				out[ch]?.set(c.data[ch]!.subarray(a - c.at, b - c.at), a - pos);
		}
		return Math.max(0, stop - pos);
	}
	/** Drops what every reader has consumed and that is more than {@link KEEP} samples old. */
	trim(): void {
		let min = Number.POSITIVE_INFINITY;
		for (const t of this.tees) min = Math.min(min, t.pos);
		if (!Number.isFinite(min)) min = this.end;
		const cutoff = Math.min(min, this.end - KEEP);
		const kept = this.chunks.filter((c) => c.at + c.n > cutoff);
		if (kept.length !== this.chunks.length) {
			this.trimmed = true;
			this.chunks = kept;
		}
	}
	/** A reader closed. The decoder stays until the end of the outer block (`SharedDecoders.sweep`): another stem's mixer
	 * may still open this clip in the same block (a short clip is read and closed within one mixer's block). */
	release(t: TeeReader): void {
		this.tees.delete(t);
		if (this.tees.size > 0) this.trim();
	}
	/** Closes the decoder (no readers left). */
	close(): void {
		this.reader.close();
		this.chunks = [];
		this.trimmed = true;
	}
}

class TeeReader implements ClipReader {
	pos = 0;
	private closed = false;
	constructor(private readonly shared: SharedClip) {
		shared.tees.add(this);
	}
	get channels(): number {
		return this.shared.channels;
	}
	async read(out: Float32Array[], frames: number): Promise<number> {
		if (this.closed) return 0;
		await this.shared.fillTo(this.pos + frames);
		const got = this.shared.copy(out, this.pos, frames);
		this.pos += got;
		this.shared.trim();
		return got;
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.shared.release(this);
	}
}

/** Decoders by clip span; a span opened again after all its readers closed starts a new decoder. */
class SharedDecoders {
	private readonly open = new Map<string, SharedClip>();
	private readonly decoders: ClipDecoders;
	constructor(o: Pick<StemsOptions, 'ff' | 'snapshot' | 'media' | 'signal' | 'onSpawn'>, soxr: boolean) {
		this.decoders = new ClipDecoders({ ...o, soxr });
	}
	get started(): number {
		return this.decoders.started;
	}
	/** After every stem rendered a block: closes the decoders no reader uses any more. */
	sweep(): void {
		for (const [k, v] of this.open)
			if (v.tees.size === 0) {
				v.close();
				this.open.delete(k);
			}
	}
	/** Closes every decoder. */
	closeAll(): void {
		for (const v of this.open.values()) v.close();
		this.open.clear();
		this.decoders.close();
	}
	reader(
		clip: RenderAudioClip,
		at: { offset: number; length: number; sampleRate: number },
	): ClipReader | null {
		// clips of the shared source chunks need no tee: every mixer reads the same chunks
		const direct = this.decoders.shared(clip, at);
		if (direct) return direct;
		const key = `${clip.clipId}|${at.offset}|${at.length}|${at.sampleRate}`;
		const live = this.open.get(key);
		// share only while the span's beginning is still buffered (mixers open a clip in the same block)
		if (live && !live.trimmed) return new TeeReader(live);
		const own = this.decoders.own(clip, at);
		if (!own) return null;
		live?.close();
		const shared = new SharedClip(own.channels, own);
		this.open.set(key, shared);
		return new TeeReader(shared);
	}
}

/**
 * The layout Sound Check renders and measures in: the Mix's own (WP6.5b — a mono Mix in mono, not as the stereo upmix
 * the export writes by default: BS.1770 measures a mono programme as one channel), and its channel count.
 */
export function mixLayoutOf(snap: { audioMix?: { masterFormat?: string } | null }): {
	layout: 'mono' | 'stereo' | '5.1';
	channels: 1 | 2 | 6;
} {
	const f = snap.audioMix?.masterFormat;
	return f === '5.1'
		? { layout: '5.1', channels: 6 }
		: f === 'mono'
			? { layout: 'mono', channels: 1 }
			: { layout: 'stereo', channels: 2 };
}

/** Renders every stem over `range` in one pass (see the module docs). Throws on abort. */
export async function renderStems(o: StemsOptions): Promise<StemsResult> {
	const snap = o.snapshot;
	const mix = snap.audioMix;
	if (!mix) throw new Error('render snapshot without audioMix');
	const sr = mix.sampleRate;
	const start = Math.max(0, Math.floor(o.startSample));
	const total = Math.max(0, Math.floor(o.samples));
	const layout = o.outputLayout ?? mixLayoutOf(snap).layout;
	const soxr = await hasSoxr(o.ff);
	const channels = layout === 'mono' ? 1 : layout === '5.1' ? 6 : 2;
	const plays = o.stems.flatMap((s, index) => (s.clipIds?.size === 0 ? [] : [index]));
	const result = { sampleRate: sr, channels, startSample: start, samples: total };
	if (o.ff.bins.audio?.binary && plays.length > 0 && total > 0) {
		let given = false;
		try {
			const decoders = await renderNativeStems({
				...o,
				soxr,
				startSample: start,
				samples: total,
				outputLayout: layout,
				stems: plays.map((i) => o.stems[i]!.clipIds),
				mixClip: clipMixer(o),
				block: BLOCK,
				onBlock: (i, planar, n, at) => {
					given = true;
					return o.onBlock(plays[i]!, planar, n, at);
				},
			});
			return { ...result, rendered: plays.map((i) => o.stems[i]!.name), decoders };
		} catch (e) {
			// (a mix the native engine cannot do, or a failure of it: the JavaScript mixers render, unless blocks were given)
			if (given || o.signal?.aborted) throw e;
		}
	}
	const decoders = new SharedDecoders(o, soxr);
	const mixers: { index: number; mixer: OfflineMixer; block: Float32Array[] }[] = [];
	const rendered: string[] = [];
	o.stems.forEach((stem, index) => {
		if (stem.clipIds && stem.clipIds.size === 0) return;
		const only = stem.clipIds;
		const mixer = new OfflineMixer({
			snapshot: snap,
			openClip: (clip, at) => (only && !only.has(clip.clipId) ? null : decoders.reader(clip, at)),
			startSample: start,
			outputLayout: layout,
		});
		const channels = mixer.outputLayout === 'mono' ? 1 : mixer.outputLayout === '5.1' ? 6 : 2;
		mixers.push({ index, mixer, block: Array.from({ length: channels }, () => new Float32Array(BLOCK)) });
		rendered.push(stem.name);
	});
	try {
		for (let done = 0; done < total; ) {
			if (o.signal?.aborted) throw new Error('aborted');
			const n = Math.min(BLOCK, total - done);
			for (const m of mixers) {
				const view = m.block.map((c) => c.subarray(0, n));
				await m.mixer.render(view, n);
				await o.onBlock(m.index, view, n, start + done);
			}
			decoders.sweep();
			done += n;
			o.onProgress?.(done / Math.max(1, total));
		}
	} finally {
		for (const m of mixers) m.mixer.close();
		decoders.closeAll();
	}
	return { ...result, rendered, decoders: decoders.started };
}

/** The stems of a Sound Check (spec 12 §2.6): the mix, sound effects, dialogue, music, ambience and the bed. */
export const STEM_NAMES = ['mix', 'sfx', 'dialogue', 'music', 'ambience', 'bed'] as const;
export type StemName = (typeof STEM_NAMES)[number];

/**
 * The clips of each stem among `playing` (the clips the mix plays): sound effects are `isSfxClip`; everything else is
 * the bed, and dialogue / music / ambience by its Essential Sound type (untyped audio and nests are bed only).
 */
export function classifyStems(seq: Sequence, playing: Iterable<string>): Record<StemName, Set<string>> {
	const out: Record<StemName, Set<string>> = {
		mix: new Set(),
		sfx: new Set(),
		dialogue: new Set(),
		music: new Set(),
		ambience: new Set(),
		bed: new Set(),
	};
	for (const id of playing) {
		out.mix.add(id);
		const c = seq.clips[id] as Clip | undefined;
		if (c && isSfxClip(c)) {
			out.sfx.add(id);
			continue;
		}
		out.bed.add(id);
		const t = c?.kind === 'audio' ? readEssentialSound((c as AudioClip).essential)?.type : undefined;
		if (t === 'dialogue' || t === 'music' || t === 'ambience') out[t].add(id);
	}
	return out;
}
