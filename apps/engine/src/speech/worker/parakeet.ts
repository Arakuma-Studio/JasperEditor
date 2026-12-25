// NVIDIA Parakeet TDT on ONNX Runtime: a transducer, so one encoder pass and one small decoder step per emitted token
// or blank — no 30 s windows, no previous text and nothing written over silence. It detects the language itself (one of
// its 25) and does not report it (`core/language.ts` reads it from the words), it cannot translate and takes no prompt.
//
// - Audio: each span is decoded alone from its samples (`SpeechInput.samplesIn`), at most `MAX_PIECE_FRAMES` at a time;
//   a longer one is split at its quietest frame. The log-mel front end is the model's own ONNX graph (`nemo128.onnx`).
// - Decoding: greedy TDT (ported from onnx-asr, licenses/ported/parakeet-onnx-asr.md): the joint network gives a token
//   and how many 80 ms frames to move on.
// - On a GPU, pieces of similar length share an encoder pass and up to 128 of them a joint step; on the CPU batching
//   gains nothing, and one piece after another keeps the memory low.
// - Words: tokens starting with a space start a word; a word lasts from its first token's frame to the end of its last
//   token's duration; words written into the pause before them are settled onto their voice. The caller refines the
//   bounds against the audio like Whisper's (`refineWords`).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	halvesWhenFull,
	loadOrt,
	type Ort,
	type OrtSession,
	type ProviderId,
	providerOption,
} from '../../tools/ort.ts';
import { compressionRatio } from '../core/decode.ts';
import { SAMPLE_RATE } from '../core/mel.ts';
import { MIN_WORD_FRAMES, VAD_FRAME } from '../core/vad.ts';
import { CancelledError, type SpeechInput } from './audio.ts';
import type { LoadOptions, WhisperOptions, WhisperResult, WhisperSegment, WhisperWord } from './whisper.ts';

/** Longest audio of one encoder pass (30 s): bounds the attention's memory. */
const MAX_PIECE_FRAMES = 3000;
/** Where a longer span may be split: the last 5 s of the piece. */
const SPLIT_SEARCH_FRAMES = 500;
/** Shortest input the front end gets (0.1 s; padded with zeros). */
const MIN_SAMPLES = SAMPLE_RATE / 10;
/** One encoder frame: 8 log-mel hops of 10 ms. */
const FRAME_SAMPLES = 8 * 160;
/** Tokens the joint may emit without moving on before it is moved on by one frame (NeMo's `max_symbols`). */
const MAX_TOKENS_PER_FRAME = 10;
const STATE_LAYERS = 2;
const STATE_SIZE = 640;

type TdtToken = { id: number; frame: number; end: number; logprob: number };

/** Where one recording of a batch is in its decoding: the next joint step's token, state and frame. */
type TdtStream = {
	/** Which recording. */
	index: number;
	frames: number;
	token: number;
	state: State;
	frame: number;
	/** Tokens written on this frame. */
	emitted: number;
	out: TdtToken[];
};

/**
 * One joint step of several recordings at once: per row the logits of the vocabulary, then of the durations (frames
 * to move on), and the state after the token.
 */
type TdtStep = (
	streams: readonly TdtStream[],
) => Promise<Array<{ logits: Float32Array; state: () => State }>>;

const argmax = (a: Float32Array, from: number, to: number) => {
	let best = from;
	for (let i = from + 1; i < to; i++) if (a[i]! > a[best]!) best = i;
	return best;
};

/**
 * Greedy TDT decoding of several recordings side by side (`frames` encoder frames each), at most `width` in one joint
 * step; a finished one makes room for the next. A recording's state only advances with its emitted tokens, so its
 * tokens do not depend on its neighbours.
 */
async function decodeTdt(
	frames: readonly number[],
	vocabSize: number,
	blank: number,
	width: number,
	step: TdtStep,
): Promise<TdtToken[][]> {
	const all = frames.map(
		(n, index): TdtStream => ({
			index,
			frames: n,
			token: blank,
			state: zeroState(),
			frame: 0,
			emitted: 0,
			out: [],
		}),
	);
	const waiting = all.filter((x) => x.frames > 0);
	let live = waiting.splice(0, width);
	while (live.length) {
		const got = await step(live);
		live.forEach((x, i) => {
			const { logits, state } = got[i]!;
			const t = x.frame;
			const id = argmax(logits, 0, vocabSize);
			const skip = argmax(logits, vocabSize, logits.length) - vocabSize;
			if (id !== blank) {
				const max = logits[id]!;
				let sum = 0;
				for (let k = 0; k < vocabSize; k++) sum += Math.exp(logits[k]! - max);
				x.out.push({
					id,
					frame: t,
					end: Math.min(x.frames, t + Math.max(1, skip)),
					logprob: -Math.log(sum),
				});
				x.state = state();
				x.token = id;
				x.emitted++;
			}
			if (skip > 0) x.frame += skip;
			else if (id === blank || x.emitted >= MAX_TOKENS_PER_FRAME) x.frame++;
			else return;
			x.emitted = 0;
		});
		live = live.filter((x) => x.frame < x.frames);
		while (live.length < width && waiting.length) live.push(waiting.shift()!);
	}
	return all.map((x) => x.out);
}

/** `vocab.txt`: one `token id` per line; `▁` marks a word start. Control tokens (`<…>`) have no text. */
function parseVocab(text: string): { tokens: string[]; blank: number } {
	const tokens: string[] = [];
	let blank = -1;
	for (const line of text.split(/\r?\n/)) {
		const cut = line.lastIndexOf(' ');
		const id = cut > 0 ? Number(line.slice(cut + 1)) : Number.NaN;
		if (!Number.isInteger(id) || id < 0) continue;
		const token = line.slice(0, cut);
		if (token === '<blk>') blank = id;
		tokens[id] = /^<.*>$/.test(token) ? '' : token.replaceAll('\u2581', ' ');
	}
	if (blank < 0) throw new Error('the Parakeet vocabulary has no <blk> token');
	return { tokens, blank };
}

type Timed = WhisperWord & { logprobs: number[] };

/** Words of a decoded piece starting at sample `offset`. */
function tokensToWords(
	decoded: readonly TdtToken[],
	tokens: readonly string[],
	offset: number,
	limit: number,
): Timed[] {
	const words: Timed[] = [];
	for (const d of decoded) {
		const text = tokens[d.id] ?? '';
		if (!text) continue;
		const start = Math.min(limit, offset + d.frame * FRAME_SAMPLES);
		const end = Math.min(limit, offset + d.end * FRAME_SAMPLES);
		const prev = words[words.length - 1];
		if (prev && !text.startsWith(' ')) {
			prev.text += text;
			// a trailing mark is not said: it does not lengthen the word
			if (/[\p{L}\p{N}]/u.test(text)) prev.end = Math.max(prev.end, end);
			prev.logprobs.push(d.logprob);
		} else words.push({ text: text.trimStart(), start, end, probability: 0, logprobs: [d.logprob] });
	}
	const out = words.filter((w) => w.text);
	for (const w of out)
		w.probability = w.logprobs.reduce((s, x) => s + Math.exp(x), 0) / Math.max(1, w.logprobs.length);
	return out;
}

/** Farthest voice a silent word is settled onto (10 ms frames). */
const SETTLE_REACH_FRAMES = 50;

/**
 * A transducer writes the first word after a pause ≈ 0.2 s before it is heard (measured: median 0.20 s over 35 chunks
 * of Spanish and 0.24 s over 12 English sentences), so a short one ("y", "the") lies wholly in the pause and the silence
 * guard would drop it. Such words move onto the voice right after them — else right before them — within 0.5 s, and
 * share it with the word there by their letters. A word farther from any voice stays where it is, for the guard. In place.
 */
function settleInVoice(
	words: Array<{ text: string; start: number; end: number }>,
	mask: ArrayLike<number>,
): void {
	const voiced = (f: number) => (mask[f] ?? 0) > 0;
	const from = (x: { start: number }) => Math.floor(x.start / VAD_FRAME);
	const to = (x: { end: number }) => Math.ceil(x.end / VAD_FRAME);
	const silent = (w: { start: number; end: number }) => {
		for (let f = from(w); f < to(w); f++) if (voiced(f)) return false;
		return true;
	};
	const letters = (w: { text: string }) => Math.max(1, w.text.match(/[\p{L}\p{N}]/gu)?.length ?? 1);
	/** Lays `run` one after another over samples [a, b), each as long as its letters. */
	const lay = (run: typeof words, a: number, b: number) => {
		const total = run.reduce((n, w) => n + letters(w), 0);
		let at = a;
		let done = 0;
		for (const w of run) {
			done += letters(w);
			w.start = at;
			w.end = at = Math.round(a + ((b - a) * done) / total);
		}
	};
	for (let i = 0; i < words.length; ) {
		if (!silent(words[i]!)) {
			i++;
			continue;
		}
		let j = i + 1;
		while (j < words.length && silent(words[j]!) && from(words[j]!) - to(words[j - 1]!) < SETTLE_REACH_FRAMES)
			j++;
		const run = words.slice(i, j);
		const next = words[j];
		const prev = words[i - 1];
		i = j;
		const last = run[run.length - 1]!;
		let on = to(last);
		const limit = on + SETTLE_REACH_FRAMES;
		while (on < limit && !voiced(on)) on++;
		if (on < limit) {
			let off = on;
			while (voiced(off)) off++;
			const a = on * VAD_FRAME;
			const room = run.length * MIN_WORD_FRAMES * VAD_FRAME;
			if (!next || next.start >= a + room)
				lay(run, a, Math.min(next?.start ?? Number.POSITIVE_INFINITY, off * VAD_FRAME));
			else if (next.end > a) lay([...run, next], a, next.end);
			continue;
		}
		let off = from(run[0]!);
		const floor = Math.max(0, off - SETTLE_REACH_FRAMES);
		while (off > floor && !voiced(off - 1)) off--;
		if (off <= floor) continue;
		const b = off * VAD_FRAME;
		if (prev && prev.start < b) lay([prev, ...run], prev.start, b);
	}
}

/** Sentences of a piece, with their mean token log-probability. */
function toSegments(words: readonly Timed[]): WhisperSegment[] {
	const out: WhisperSegment[] = [];
	let from = 0;
	words.forEach((w, i) => {
		if (i < words.length - 1 && !/[.!?…]["'»”)]*$/.test(w.text)) return;
		const run = words.slice(from, i + 1);
		from = i + 1;
		const lp = run.flatMap((x) => x.logprobs);
		const text = run.map((x) => x.text).join(' ');
		out.push({
			start: run[0]!.start / SAMPLE_RATE,
			end: w.end / SAMPLE_RATE,
			text,
			avgLogprob: lp.reduce((s, x) => s + x, 0) / Math.max(1, lp.length),
			compressionRatio: compressionRatio(text),
			temperature: 0,
		});
	});
	return out;
}

/** Pieces of [start, end) (10 ms frames) of at most 30 s, split at the quietest frame of their last 5 s. */
function pieces(db: ArrayLike<number>, start: number, end: number): Array<{ start: number; end: number }> {
	const out: Array<{ start: number; end: number }> = [];
	let a = start;
	while (end - a > MAX_PIECE_FRAMES) {
		let cut = a + MAX_PIECE_FRAMES;
		for (let f = a + MAX_PIECE_FRAMES - SPLIT_SEARCH_FRAMES; f < a + MAX_PIECE_FRAMES; f++)
			if ((db[f] ?? 0) < (db[cut] ?? 0)) cut = f;
		out.push({ start: a, end: cut });
		a = cut;
	}
	if (end > a) out.push({ start: a, end });
	return out;
}

type State = { h: Float32Array; c: Float32Array };
const zeroState = (): State => ({
	h: new Float32Array(STATE_LAYERS * STATE_SIZE),
	c: new Float32Array(STATE_LAYERS * STATE_SIZE),
});

/** Encoder input of one pass on a GPU (10 ms frames, padding included): 16 chunks of 10 s, ≈ 1 GB of its memory. */
const GPU_BATCH_FRAMES = 16_000;
/** Recordings in one joint step on a GPU. */
const JOINT_WIDTH = 128;

/** One encoded piece: a contiguous vector per 80 ms frame. */
type Encoded = { byFrame: Float32Array; frames: number; dim: number };
/** Log-mel features of a piece, `width` frames of which `frames` are audio. */
type Features = { data: Float32Array; bands: number; width: number; frames: number };

export class ParakeetModel {
	readonly fallbacks: [] = [];
	readonly calibration = null;
	readonly multilingual = false;

	private constructor(
		/** Both parts run on the GPU (half-precision weights) or on the CPU: the int8 weights have no GPU kernels. */
		readonly providers: { encoder: ProviderId; decoder: ProviderId },
		private readonly ort: Pick<Ort, 'InferenceSession' | 'Tensor'>,
		private readonly front: OrtSession,
		private readonly encoder: OrtSession,
		private readonly joint: OrtSession,
		private readonly vocab: { tokens: string[]; blank: number },
	) {}

	static async load(dir: string, opts: LoadOptions = {}): Promise<ParakeetModel> {
		const ort = opts.ort ?? loadOrt();
		const vocab = parseVocab(readFileSync(join(dir, 'vocab.txt'), 'utf8'));
		const open: OrtSession[] = [];
		const session = async (file: string, threads: number, provider: ProviderId = 'cpu') => {
			const s = await ort.InferenceSession.create(join(dir, file), {
				executionProviders: provider === 'cpu' ? ['cpu'] : [providerOption(provider), 'cpu'],
				graphOptimizationLevel: 'all',
				intraOpNumThreads: threads,
				interOpNumThreads: 1,
				logSeverityLevel: 3,
				// without it the int8 products overflow on x86 CPUs that lack VNNI, and the text is garbage
				extra: { session: { x64quantprecision: '1' } },
			});
			open.push(s);
			return s;
		};
		try {
			const threads = Math.max(1, opts.threads ?? 4);
			const on = opts.encoder ?? 'cpu';
			return new ParakeetModel(
				{ encoder: on, decoder: on },
				ort,
				await session('nemo128.onnx', 1),
				await session(opts.encoderFile ?? 'encoder-model.int8.onnx', threads, on),
				// a step of one recording is ≈ 1 ms of work: more threads only add hand-over time
				await session(opts.decoderFile ?? 'decoder_joint-model.int8.onnx', 1, on),
				vocab,
			);
		} catch (e) {
			for (const s of open) await s.release().catch(() => undefined);
			throw e;
		}
	}

	async release(): Promise<void> {
		for (const s of [this.front, this.encoder, this.joint]) await s.release();
	}

	/** Recognises `opts.span` (10 ms frames; default the whole audio). `language` is the one given, else empty. */
	async transcribe(
		input: SpeechInput,
		opts: Pick<WhisperOptions, 'language' | 'span' | 'signal'>,
	): Promise<WhisperResult> {
		return (await this.transcribeSpans(input, [opts.span ?? { start: 0, end: input.db.length }], opts))[0]!;
	}

	/**
	 * Recognises several spans (10 ms frames), each alone: on a GPU many of similar length in one encoder pass, on the
	 * CPU one after another. `onDone` hears how many frames are done.
	 */
	async transcribeSpans(
		input: SpeechInput,
		spans: ReadonlyArray<{ start: number; end: number }>,
		opts: Pick<WhisperOptions, 'language' | 'signal'>,
		onDone: (frames: number) => void = () => {},
	): Promise<WhisperResult[]> {
		const results = spans.map(
			(): WhisperResult => ({
				language: opts.language ?? '',
				languageProbability: null,
				words: [],
				segments: [],
				guard: { skippedWindows: 0, removed: [], glossary: null },
				profile: { encoderMs: 0, decoderMs: 0, jsMs: 0, decoderRuns: 0, windows: 0 },
			}),
		);
		const t0 = performance.now();
		const profile = { encoderMs: 0, decoderMs: 0, jsMs: 0, decoderRuns: 0, windows: 0 };
		const todo = spans.flatMap((span, i) =>
			pieces(input.db, span.start, Math.min(span.end, input.db.length)).map((p) => ({ ...p, of: i })),
		);
		const tokens = new Map<(typeof todo)[number], TdtToken[]>();
		let done = 0;
		const width = this.providers.encoder === 'cpu' ? 1 : JOINT_WIDTH;
		let encoded: Array<{ piece: (typeof todo)[number]; enc: Encoded }> = [];
		const flush = async () => {
			const got = await this.decode(
				encoded.map((x) => x.enc),
				width,
				profile,
				opts.signal,
			);
			encoded.forEach(({ piece }, k) => {
				tokens.set(piece, got[k]!);
				done += piece.end - piece.start;
			});
			encoded = [];
			onDone(done);
		};
		for (const group of this.batches(todo)) {
			if (opts.signal?.aborted) throw new CancelledError();
			const t = performance.now();
			const features: Features[] = [];
			for (const p of group) {
				const samples = input.samplesIn?.(p.start * VAD_FRAME, Math.min(input.samples, p.end * VAD_FRAME));
				if (!samples) throw new Error('the audio samples were not kept');
				features.push(await this.features(samples));
			}
			const enc = await halvesWhenFull(features, (some) => this.encode(some));
			profile.encoderMs += performance.now() - t;
			encoded.push(...group.map((piece, k) => ({ piece, enc: enc[k]! })));
			if (encoded.length >= width) await flush();
		}
		if (encoded.length) await flush();
		for (const p of todo) {
			const r = results[p.of]!;
			const got = tokensToWords(
				tokens.get(p)!,
				this.vocab.tokens,
				p.start * VAD_FRAME,
				Math.min(input.samples, p.end * VAD_FRAME),
			);
			settleInVoice(got, input.mask);
			r.segments.push(...toSegments(got));
			for (const { logprobs: _, ...w } of got) r.words.push(w);
			r.profile.windows++;
		}
		// the time of a shared pass belongs to no single span: the first one reports it
		if (results[0]) {
			const windows = results[0].profile.windows;
			profile.jsMs = Math.max(0, performance.now() - t0 - profile.encoderMs - profile.decoderMs);
			results[0].profile = { ...profile, windows };
		}
		return results;
	}

	/** Pieces that share an encoder pass: similar lengths together, so little of a pass is padding. */
	private batches<P extends { start: number; end: number }>(all: readonly P[]): P[][] {
		if (this.providers.encoder === 'cpu') return all.map((p) => [p]);
		const out: P[][] = [];
		for (const p of [...all].sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start)) {
			const group = out[out.length - 1];
			// the first piece of a group is its longest
			if (group && (group.length + 1) * (group[0]!.end - group[0]!.start) <= GPU_BATCH_FRAMES) group.push(p);
			else out.push([p]);
		}
		return out;
	}

	private async features(samples: Float32Array): Promise<Features> {
		const { Tensor } = this.ort;
		const pcm = new Float32Array(Math.max(MIN_SAMPLES, samples.length));
		pcm.set(samples);
		const mel = await this.front.run({
			waveforms: new Tensor('float32', pcm, [1, pcm.length]),
			waveforms_lens: new Tensor('int64', BigInt64Array.of(BigInt(pcm.length)), [1]),
		});
		const [, bands = 0, width = 0] = mel.features!.dims as number[];
		const frames = Number((mel.features_lens!.data as BigInt64Array)[0]);
		return { data: mel.features!.data as Float32Array, bands, width, frames };
	}

	/** The encoder's output of each piece, in one pass. */
	private async encode(group: readonly Features[]): Promise<Encoded[]> {
		const { Tensor } = this.ort;
		const B = group.length;
		const bands = group[0]!.bands;
		const width = Math.max(...group.map((g) => g.width));
		let signal = group[0]!.data;
		if (B > 1) {
			signal = new Float32Array(B * bands * width);
			group.forEach((g, i) => {
				for (let b = 0; b < bands; b++)
					signal.set(g.data.subarray(b * g.width, (b + 1) * g.width), (i * bands + b) * width);
			});
		}
		const enc = await this.encoder.run({
			audio_signal: new Tensor('float32', signal, [B, bands, width]),
			length: new Tensor(
				'int64',
				BigInt64Array.from(group, (g) => BigInt(g.frames)),
				[B],
			),
		});
		const [, dim = 0, total = 0] = enc.outputs!.dims as number[];
		const lengths = enc.encoded_lengths!.data as BigInt64Array;
		const src = enc.outputs!.data as Float32Array;
		return group.map((_, i) => {
			const frames = Math.min(total, Number(lengths[i]));
			// [dim, frames] → one contiguous vector per frame
			const byFrame = new Float32Array(frames * dim);
			for (let d = 0; d < dim; d++) {
				const at = (i * dim + d) * total;
				for (let f = 0; f < frames; f++) byFrame[f * dim + d] = src[at + f]!;
			}
			return { byFrame, frames, dim };
		});
	}

	/** Tokens of each encoded piece, `width` of them decoded side by side. */
	private async decode(
		encoded: readonly Encoded[],
		width: number,
		profile: WhisperResult['profile'],
		signal?: AbortSignal,
	): Promise<TdtToken[][]> {
		const { Tensor } = this.ort;
		const t = performance.now();
		const dim = encoded[0]!.dim;
		const { blank, tokens } = this.vocab;
		const size = STATE_SIZE;
		const out = await decodeTdt(
			encoded.map((e) => e.frames),
			tokens.length,
			blank,
			width,
			async (streams) => {
				if (signal?.aborted) throw new CancelledError();
				profile.decoderRuns++;
				const B = streams.length;
				const frames = new Float32Array(B * dim);
				const h = new Float32Array(STATE_LAYERS * B * size);
				const c = new Float32Array(STATE_LAYERS * B * size);
				streams.forEach((x, i) => {
					frames.set(encoded[x.index]!.byFrame.subarray(x.frame * dim, (x.frame + 1) * dim), i * dim);
					for (let l = 0; l < STATE_LAYERS; l++) {
						h.set(x.state.h.subarray(l * size, (l + 1) * size), (l * B + i) * size);
						c.set(x.state.c.subarray(l * size, (l + 1) * size), (l * B + i) * size);
					}
				});
				const dims = [STATE_LAYERS, B, size];
				const r = await this.joint.run({
					encoder_outputs: new Tensor('float32', frames, [B, dim, 1]),
					targets: new Tensor(
						'int32',
						Int32Array.from(streams, (x) => x.token),
						[B, 1],
					),
					target_length: new Tensor('int32', new Int32Array(B).fill(1), [B]),
					input_states_1: new Tensor('float32', h, dims),
					input_states_2: new Tensor('float32', c, dims),
				});
				const logits = r.outputs!.data as Float32Array;
				const size1 = logits.length / B;
				const row = (src: Float32Array, i: number) => {
					const s = new Float32Array(STATE_LAYERS * size);
					for (let l = 0; l < STATE_LAYERS; l++)
						s.set(src.subarray((l * B + i) * size, (l * B + i + 1) * size), l * size);
					return s;
				};
				return streams.map((_, i) => ({
					logits: logits.subarray(i * size1, (i + 1) * size1),
					state: () => ({
						h: row(r.output_states_1!.data as Float32Array, i),
						c: row(r.output_states_2!.data as Float32Array, i),
					}),
				}));
			},
		);
		profile.decoderMs += performance.now() - t;
		return out;
	}
}
