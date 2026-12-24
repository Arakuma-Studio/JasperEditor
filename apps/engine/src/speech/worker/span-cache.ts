// Results of decoded chunks, kept by what was heard: transcribing a mix again after an edit decodes only the chunks
// that changed. One append-only file, one line per chunk (`key<TAB>json`); a damaged line reads as a miss.
//
// A chunk hits when its audio lies on the same 10 ms grid with the same pauses around it: everything before an edit
// does, and what follows one when the edit moved it by whole 10 ms steps (at 60 fps, every third frame).
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Chunk } from '../core/chunks.ts';
import { SAMPLE_RATE } from '../core/mel.ts';
import { VAD_FRAME } from '../core/vad.ts';
import type { SpeechInput } from './audio.ts';
import { N_FRAMES, type WhisperOptions, type WhisperResult } from './whisper.ts';

/** Raise when the same audio, model and options may give other words. */
const VERSION = 1;
/** The file is cut to its newest half beyond this (≈ 15 h of speech). */
const MAX_BYTES = 16 * 1024 * 1024;
/** Chunks decoded before their results are written: a run that breaks off goes on from there. */
const KEEP_EVERY = 64;
/** Voice this far around a chunk (10 ms frames) takes part in where its words end. */
const MARGIN_FRAMES = 300;

type Spans = (
	input: SpeechInput,
	spans: readonly Chunk[],
	opts: WhisperOptions,
	onDone?: (frames: number) => void,
) => Promise<WhisperResult[]>;

/** `r` with every time moved by `samples`. */
function moved(r: WhisperResult, samples: number): WhisperResult {
	const sec = samples / SAMPLE_RATE;
	const at = <T extends { start: number; end: number }>(list: readonly T[], by: number) =>
		list.map((x) => ({ ...x, start: x.start + by, end: x.end + by }));
	return {
		...r,
		words: at(r.words, samples),
		segments: at(r.segments, sec),
		guard: { ...r.guard, removed: at(r.guard.removed, sec) },
	};
}

export class SpanCache {
	private readonly lines = new Map<string, string>();
	/** Chunks served without decoding. */
	hits = 0;

	constructor(private readonly path: string) {
		let text = '';
		try {
			text = readFileSync(path, 'utf8');
		} catch {
			return;
		}
		if (text.length > MAX_BYTES) {
			text = text.slice(text.indexOf('\n', text.length / 2) + 1);
			try {
				writeFileSync(`${path}.partial`, text);
				renameSync(`${path}.partial`, path);
			} catch {
				// the next run tries again
			}
		}
		for (const line of text.split('\n')) {
			const cut = line.indexOf('\t');
			if (cut > 0) this.lines.set(line.slice(0, cut), line.slice(cut + 1));
		}
	}

	/** `decode` for the chunks the file does not hold; `model` names the weights and where they run. */
	wrap(model: string, decode: Spans): Spans {
		return async (input, spans, opts, onDone = () => {}) => {
			const { signal: _, onProgress: __, batch: ___, ...how } = opts;
			const base = JSON.stringify([VERSION, model, how]);
			const keys = spans.map((s) => this.key(base, input, s));
			const results = keys.map((k, i) => this.get(k, spans[i]!));
			const todo = spans.map((_, i) => i).filter((i) => !results[i]);
			this.hits += spans.length - todo.length;
			const frames = (list: readonly Chunk[]) => list.reduce((n, s) => n + s.end - s.start, 0);
			let known = frames(spans) - frames(todo.map((i) => spans[i]!));
			if (known) onDone(known);
			for (let at = 0; at < todo.length; at += KEEP_EVERY) {
				const some = todo.slice(at, at + KEEP_EVERY);
				const chunks = some.map((i) => spans[i]!);
				const got = await decode(input, chunks, opts, (n) => onDone(known + n));
				known += frames(chunks);
				some.forEach((i, k) => {
					results[i] = got[k]!;
				});
				this.put(some.map((i, k) => [keys[i]!, moved(got[k]!, -spans[i]!.start * VAD_FRAME)]));
			}
			return results as WhisperResult[];
		};
	}

	private key(base: string, input: SpeechInput, { start, end }: Chunk): string {
		const h = createHash('sha256').update(base);
		const add = (a: Float32Array | Uint8Array) =>
			h.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
		h.update(`${end - start}`);
		const a = Math.max(0, start - MARGIN_FRAMES);
		h.update(`${start - a}`);
		add(input.mask.subarray(a, end + MARGIN_FRAMES));
		add(input.db.subarray(start, end));
		const { nMels } = input.mel;
		if (!nMels) {
			const samples = input.samplesIn?.(start * VAD_FRAME, Math.min(input.samples, end * VAD_FRAME));
			if (!samples) throw new Error('the audio samples were not kept');
			add(samples);
		} else {
			const win = new Float32Array(nMels * N_FRAMES);
			for (let f = start; f < end; f += N_FRAMES) {
				input.mel.window(f, Math.min(N_FRAMES, end - f), win, N_FRAMES);
				add(win);
			}
		}
		return h.digest('hex');
	}

	private get(key: string, span: Chunk): WhisperResult | null {
		const line = this.lines.get(key);
		if (!line) return null;
		try {
			const r = JSON.parse(line) as WhisperResult;
			if (!Array.isArray(r.words) || !Array.isArray(r.segments) || !Array.isArray(r.guard.removed))
				return null;
			const profile = { encoderMs: 0, decoderMs: 0, jsMs: 0, decoderRuns: 0, windows: 0 };
			return { ...moved(r, span.start * VAD_FRAME), profile };
		} catch {
			return null;
		}
	}

	private put(list: ReadonlyArray<readonly [string, WhisperResult]>): void {
		let text = '';
		for (const [key, { profile: _, ...r }] of list) {
			const line = JSON.stringify(r);
			this.lines.set(key, line);
			text += `${key}\t${line}\n`;
		}
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			appendFileSync(this.path, text);
		} catch {
			// a full disk only costs decoding again
		}
	}
}
