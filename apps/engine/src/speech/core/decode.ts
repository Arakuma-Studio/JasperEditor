// Whisper decoding rules (pure): logit filters, token selection, quality measures and segment parsing.
// Follows OpenAI Whisper `decoding.py` / `transcribe.py` (MIT): SuppressBlank, SuppressTokens, ApplyTimestampRules
// (pairs, monotonic timestamps, max initial timestamp 1 s, timestamp-vs-text probability rule), the
// temperature-fallback quality checks (gzip compression ratio > 2.4 or mean log-probability < −1) and the segment
// split at consecutive timestamp tokens. FilmCraft (`crates/speech/src/whisper/mod.rs`) implements the same
// filters greedily without fallback; its repetition guard is kept as an extra safety net.
import { deflateSync } from 'node:zlib';
import type { WhisperTokenizer } from './tokenizer.ts';

export const NEG_INF = Number.NEGATIVE_INFINITY;

// e^−d for d in [0, 32) at steps of 1/1024: `expSum` runs over the whole vocabulary for every token, where
// `Math.exp` was a tenth of the time of a transcription on a GPU
const EXP_STEPS = 1024;
const EXP_RANGE = 32;
const expTable = Float64Array.from({ length: EXP_RANGE * EXP_STEPS + 1 }, (_, i) => Math.exp(-i / EXP_STEPS));

/** Σ exp(x[i] − m) over [from, to), `m` the largest value there (relative error < 2e-7). */
function expSum(x: Float32Array, m: number, from: number, to: number): number {
	let s = 0;
	for (let i = from; i < to; i++) {
		const d = (m - x[i]!) * EXP_STEPS;
		if (!(d < EXP_RANGE * EXP_STEPS)) continue;
		const k = d | 0;
		const a = expTable[k]!;
		s += a + (d - k) * (expTable[k + 1]! - a);
	}
	return s;
}

/** log Σ exp(x[i]) over [from, to) (−∞ when every value is −∞). One pass for the maximum, one for the sum. */
export function logSumExp(x: Float32Array, from = 0, to = x.length): number {
	let m = NEG_INF;
	for (let i = from; i < to; i++) if (x[i] > m) m = x[i];
	if (!Number.isFinite(m)) return NEG_INF;
	return m + Math.log(expSum(x, m, from, to));
}

/** log-softmax of `x` into `out` (may be `x` itself). SG-013: no allocation per decoding step. */
export function logSoftmaxInto(x: Float32Array, out: Float32Array): Float32Array {
	const lse = logSumExp(x);
	if (!Number.isFinite(lse)) return out.fill(NEG_INF);
	for (let i = 0; i < x.length; i++) out[i] = x[i] - lse;
	return out;
}

/**
 * The `k` largest finite values of `x` (indices, best first) in one pass with an insertion buffer (SG-013: no sort
 * of the vocabulary, no allocation besides the result).
 */
export function topK(x: Float32Array, k: number): number[] {
	const idx: number[] = [];
	if (k <= 0) return idx;
	let worst = NEG_INF;
	for (let t = 0; t < x.length; t++) {
		const v = x[t];
		if (!(v > NEG_INF) || !Number.isFinite(v)) continue;
		if (idx.length === k && v <= worst) continue;
		// insert keeping descending order (ties: lower index first)
		let p = idx.length < k ? idx.length : k - 1;
		if (idx.length < k) idx.push(t);
		while (p > 0 && x[idx[p - 1]] < v) {
			idx[p] = idx[p - 1];
			p--;
		}
		idx[p] = t;
		worst = x[idx[idx.length - 1]];
	}
	return idx;
}

export function softmaxAt(x: Float32Array, i: number): number {
	let m = NEG_INF;
	for (let k = 0; k < x.length; k++) if (x[k] > m) m = x[k];
	return i >= 0 && i < x.length ? Math.exp(x[i] - m) / expSum(x, m, 0, x.length) : 0;
}

export function argmax(x: Float32Array): number {
	let best = 0;
	for (let i = 1; i < x.length; i++) if (x[i] > x[best]) best = i;
	return best;
}

export type FilterConfig = {
	/** Suppressed at every step (non-speech tokens and the non-text specials). */
	suppress: readonly number[];
	/** Suppressed at the first sampled position (space and end-of-text). */
	beginSuppress: readonly number[];
	/** Max initial timestamp index (OpenAI: 1 s = 50); null = none. */
	maxInitialTimestampIndex: number | null;
	/** Timestamps are being predicted (false: `<|notimestamps|>` decoding). */
	timestamps: boolean;
};

/** Applies the logit filters in place for the next token after `seq` (sampled tokens of this window). */
export function applyFilters(
	logits: Float32Array,
	seq: readonly number[],
	tok: WhisperTokenizer,
	cfg: FilterConfig,
): void {
	const tb = tok.timestampBegin;
	if (seq.length === 0) for (const s of cfg.beginSuppress) if (s < logits.length) logits[s] = NEG_INF;
	for (const s of cfg.suppress) if (s < logits.length) logits[s] = NEG_INF;
	if (!cfg.timestamps) {
		logits.fill(NEG_INF, tb);
		return;
	}
	logits[tok.noTimestamps] = NEG_INF;
	const lastTs = seq.length >= 1 && seq[seq.length - 1] >= tb;
	const penultTs = seq.length < 2 || seq[seq.length - 2] >= tb;
	if (lastTs) {
		if (penultTs) logits.fill(NEG_INF, tb);
		else logits.fill(NEG_INF, 0, tok.eot);
	}
	let lastTimestamp = -1;
	for (let k = seq.length - 1; k >= 0; k--)
		if (seq[k] >= tb) {
			lastTimestamp = seq[k];
			break;
		}
	if (lastTimestamp >= 0) {
		const lim = Math.min(logits.length, lastTs && !penultTs ? lastTimestamp : lastTimestamp + 1);
		if (lim > tb) logits.fill(NEG_INF, tb, lim);
	}
	if (seq.length === 0) {
		logits.fill(NEG_INF, 0, tb);
		if (cfg.maxInitialTimestampIndex !== null) {
			const from = tb + cfg.maxInitialTimestampIndex + 1;
			if (from < logits.length) logits.fill(NEG_INF, from);
		}
	}
	// sample a timestamp when the timestamps' total probability beats every text token. Both sides share the
	// log-softmax normaliser, so comparing log Σ exp over the timestamps with the best text logit is the same test
	// without normalising the vocabulary (SG-013).
	const tsLse = logSumExp(logits, tb, logits.length);
	if (Number.isFinite(tsLse)) {
		let maxText = NEG_INF;
		for (let i = 0; i < tb; i++) if (logits[i] > maxText) maxText = logits[i];
		if (tsLse > maxText) logits.fill(NEG_INF, 0, tb);
	}
}

/** Deterministic PRNG (mulberry32) for temperature sampling. */
export function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Picks the next token: argmax at temperature 0, otherwise a sample of softmax(logits / T). */
export function pickToken(logits: Float32Array, temperature: number, rand: () => number): number {
	if (temperature <= 0) return argmax(logits);
	let m = NEG_INF;
	for (let i = 0; i < logits.length; i++) if (logits[i] > m) m = logits[i];
	let s = 0;
	const p = new Float64Array(logits.length);
	for (let i = 0; i < logits.length; i++) {
		const v = Number.isFinite(logits[i]) ? Math.exp((logits[i] - m) / temperature) : 0;
		p[i] = v;
		s += v;
	}
	let r = rand() * s;
	for (let i = 0; i < p.length; i++) {
		r -= p[i];
		if (r <= 0 && p[i] > 0) return i;
	}
	return argmax(logits);
}

/** gzip-style compression ratio of a text (OpenAI: `len(text_bytes) / len(zlib.compress(text_bytes))`). */
export function compressionRatio(text: string): number {
	const b = Buffer.from(text, 'utf8');
	if (!b.length) return 0;
	return b.length / deflateSync(b).length;
}

/** The tail of `seq` (text tokens) repeats a short pattern many times: a decoding loop (FilmCraft's guard). */
export function repeating(seq: readonly number[], timestampBegin: number): boolean {
	const text = seq.filter((t) => t < timestampBegin);
	for (let n = 1; n <= 8; n++) {
		const reps = n === 1 ? 12 : 5;
		if (text.length < n * reps) continue;
		const tail = text.slice(text.length - n * reps);
		let all = true;
		for (let r = 1; r < reps && all; r++)
			for (let k = 0; k < n; k++)
				if (tail[r * n + k] !== tail[k]) {
					all = false;
					break;
				}
		if (all) return true;
	}
	return false;
}

export type ParsedSegment = { start: number; end: number; tokens: number[] };

/**
 * OpenAI's split of one window's tokens into segments (times in seconds from the window start) and how far to
 * seek (mel frames). `segmentFrames` = the window's content frames.
 */
export function parseSegments(
	tokens: readonly number[],
	tok: WhisperTokenizer,
	segmentFrames: number,
): { segments: ParsedSegment[]; seekFrames: number; singleTimestampEnding: boolean } {
	const tb = tok.timestampBegin;
	const precision = 0.02;
	const isTs = tokens.map((t) => t >= tb);
	const singleTimestampEnding = isTs.length >= 2 && !isTs[isTs.length - 2] && isTs[isTs.length - 1];
	const consecutive: number[] = [];
	for (let i = 0; i + 1 < isTs.length; i++) if (isTs[i] && isTs[i + 1]) consecutive.push(i + 1);
	const segments: ParsedSegment[] = [];
	if (consecutive.length) {
		const slices = [...consecutive];
		if (singleTimestampEnding) slices.push(tokens.length);
		let last = 0;
		for (const cur of slices) {
			const sl = tokens.slice(last, cur);
			segments.push({
				start: (sl[0] - tb) * precision,
				end: (sl[sl.length - 1] - tb) * precision,
				tokens: sl,
			});
			last = cur;
		}
		const seekFrames = singleTimestampEnding ? segmentFrames : (tokens[last - 1] - tb) * 2;
		return { segments, seekFrames: Math.max(1, Math.min(segmentFrames, seekFrames)), singleTimestampEnding };
	}
	let duration = segmentFrames / 100;
	const ts = tokens.filter((t) => t >= tb);
	if (ts.length && ts[ts.length - 1] !== tb) duration = (ts[ts.length - 1] - tb) * precision;
	segments.push({ start: 0, end: duration, tokens: [...tokens] });
	return { segments, seekFrames: segmentFrames, singleTimestampEnding };
}
