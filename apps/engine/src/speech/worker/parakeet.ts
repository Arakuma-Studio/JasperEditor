// NVIDIA Parakeet TDT on ONNX Runtime: a transducer, so one encoder pass and one small decoder step per emitted token
// or blank — no 30 s windows, no previous text and nothing written over silence. It detects the language itself (one of
// its 25) and does not report it (`core/language.ts` reads it from the words), it cannot translate and takes no prompt.
//
// - Audio: each span is decoded alone from its samples (`SpeechInput.samplesIn`), at most `MAX_PIECE_FRAMES` at a time;
//   a longer one is split at its quietest frame. The log-mel front end is the model's own ONNX graph (`nemo128.onnx`).
// - Decoding: greedy TDT (ported from onnx-asr, licenses/ported/parakeet-onnx-asr.md): the joint network gives a token
//   and how many 80 ms frames to move on.
// - Words: tokens starting with a space start a word; a word lasts from its first token's frame to the end of its last
//   token's duration; words written into the pause before them are settled onto their voice. The caller refines the
//   bounds against the audio like Whisper's (`refineWords`).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadOrt, type Ort, type OrtSession } from '../../tools/ort.ts';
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

/** One joint step: the logits of the vocabulary, then of the durations (frames to move on). */
type TdtStep<S> = (token: number, state: S, frame: number) => Promise<{ logits: Float32Array; state: S }>;

const argmax = (a: Float32Array, from: number, to: number) => {
	let best = from;
	for (let i = from + 1; i < to; i++) if (a[i]! > a[best]!) best = i;
	return best;
};

/** Greedy TDT decoding of `frames` encoder frames. The state only advances with emitted tokens. */
async function decodeTdt<S>(
	frames: number,
	vocabSize: number,
	blank: number,
	initial: S,
	step: TdtStep<S>,
): Promise<TdtToken[]> {
	const out: TdtToken[] = [];
	let state = initial;
	let last = blank;
	let emitted = 0;
	for (let t = 0; t < frames; ) {
		const r = await step(last, state, t);
		const id = argmax(r.logits, 0, vocabSize);
		const skip = argmax(r.logits, vocabSize, r.logits.length) - vocabSize;
		if (id !== blank) {
			const max = r.logits[id]!;
			let sum = 0;
			for (let i = 0; i < vocabSize; i++) sum += Math.exp(r.logits[i]! - max);
			out.push({ id, frame: t, end: Math.min(frames, t + Math.max(1, skip)), logprob: -Math.log(sum) });
			state = r.state;
			last = id;
			emitted++;
		}
		if (skip > 0) t += skip;
		else if (id === blank || emitted >= MAX_TOKENS_PER_FRAME) t++;
		else continue;
		emitted = 0;
	}
	return out;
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

export class ParakeetModel {
	readonly fallbacks: [] = [];
	readonly calibration = null;
	readonly multilingual = false;
	/** Quantized to int8, which ONNX Runtime's GPU providers do not run: always the CPU. */
	readonly providers = { encoder: 'cpu', decoder: 'cpu' } as const;

	private constructor(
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
		const session = async (file: string, threads: number) => {
			const s = await ort.InferenceSession.create(join(dir, file), {
				executionProviders: ['cpu'],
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
			return new ParakeetModel(
				ort,
				await session('nemo128.onnx', 1),
				await session(opts.encoderFile ?? 'encoder-model.int8.onnx', threads),
				// a step is ≈ 1 ms of work: more threads only add hand-over time
				await session(opts.decoderFile ?? 'decoder_joint-model.int8.onnx', 1),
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
		const profile = { encoderMs: 0, decoderMs: 0, jsMs: 0, decoderRuns: 0, windows: 0 };
		const words: WhisperWord[] = [];
		const segments: WhisperSegment[] = [];
		const t0 = performance.now();
		const span = opts.span ?? { start: 0, end: input.db.length };
		for (const p of pieces(input.db, span.start, Math.min(span.end, input.db.length))) {
			if (opts.signal?.aborted) throw new CancelledError();
			const start = p.start * VAD_FRAME;
			const end = Math.min(input.samples, p.end * VAD_FRAME);
			const samples = input.samplesIn?.(start, end);
			if (!samples) throw new Error('the audio samples were not kept');
			const got = tokensToWords(
				await this.decode(samples, profile, opts.signal),
				this.vocab.tokens,
				start,
				end,
			);
			settleInVoice(got, input.mask);
			segments.push(...toSegments(got));
			for (const { logprobs: _, ...w } of got) words.push(w);
			profile.windows++;
		}
		profile.jsMs = Math.max(0, performance.now() - t0 - profile.encoderMs - profile.decoderMs);
		return {
			language: opts.language ?? '',
			languageProbability: null,
			words,
			segments,
			guard: { skippedWindows: 0, removed: [], glossary: null },
			profile,
		};
	}

	private async decode(
		samples: Float32Array,
		profile: WhisperResult['profile'],
		signal?: AbortSignal,
	): Promise<TdtToken[]> {
		const { Tensor } = this.ort;
		const pcm = new Float32Array(Math.max(MIN_SAMPLES, samples.length));
		pcm.set(samples);
		let t = performance.now();
		const mel = await this.front.run({
			waveforms: new Tensor('float32', pcm, [1, pcm.length]),
			waveforms_lens: new Tensor('int64', BigInt64Array.of(BigInt(pcm.length)), [1]),
		});
		const enc = await this.encoder.run({ audio_signal: mel.features!, length: mel.features_lens! });
		profile.encoderMs += performance.now() - t;
		const [, dim = 0, total = 0] = enc.outputs!.dims as number[];
		const frames = Math.min(total, Number((enc.encoded_lengths!.data as BigInt64Array)[0]));
		const src = enc.outputs!.data as Float32Array;
		// [dim, frames] → one contiguous vector per frame
		const byFrame = new Float32Array(frames * dim);
		for (let d = 0; d < dim; d++) for (let f = 0; f < frames; f++) byFrame[f * dim + d] = src[d * total + f]!;
		t = performance.now();
		const one = new Tensor('int32', Int32Array.of(1), [1]);
		const dims = [STATE_LAYERS, 1, STATE_SIZE];
		const zero = () => new Float32Array(STATE_LAYERS * STATE_SIZE);
		const { blank, tokens } = this.vocab;
		const out = await decodeTdt<State>(
			frames,
			tokens.length,
			blank,
			{ h: zero(), c: zero() },
			async (token, state, f) => {
				if (signal?.aborted) throw new CancelledError();
				profile.decoderRuns++;
				const r = await this.joint.run({
					encoder_outputs: new Tensor('float32', byFrame.subarray(f * dim, (f + 1) * dim), [1, dim, 1]),
					targets: new Tensor('int32', Int32Array.of(token), [1, 1]),
					target_length: one,
					input_states_1: new Tensor('float32', state.h, dims),
					input_states_2: new Tensor('float32', state.c, dims),
				});
				return {
					logits: r.outputs!.data as Float32Array,
					state: { h: r.output_states_1!.data as Float32Array, c: r.output_states_2!.data as Float32Array },
				};
			},
		);
		profile.decoderMs += performance.now() - t;
		return out;
	}
}
