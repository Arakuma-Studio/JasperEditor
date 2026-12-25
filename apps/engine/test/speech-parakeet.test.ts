// Parakeet in the speech worker, on a fake ONNX Runtime: the encoder hands each frame's place in the audio to the
// joint network, which writes a scripted sentence there. Real weights: `speech-model.e2e.test.ts`.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { voiceFeatures } from '@jasper/audio-dsp';
import { buildVoiceAnalysis, encodeVoiceAnalysis } from '@jasper/project';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InputBuilder } from '../src/speech/worker/audio.ts';
import { runSpeechJob, type SpeechJobSpec } from '../src/speech/worker/run.ts';
import { FakeTensor } from './speech-fake-ort.ts';

const SR = 16_000;
const FRAME = 1280;

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'jasper-parakeet-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Noise where `voiced(t)`, near silence elsewhere. */
function noise(seconds: number, voiced: (t: number) => boolean): Float32Array {
	const out = new Float32Array(Math.round(seconds * SR));
	let x = 1;
	for (let i = 0; i < out.length; i++) {
		x = (x * 16807) % 2147483647;
		out[i] = (x / 2147483647 - 0.5) * (voiced(i / SR) ? 0.4 : 0.0004);
	}
	return out;
}

type Said = { text: string; at: number; frames?: number };

/**
 * `said`: words at their time (s) in the audio. The front end's "features" are where its samples start in `audio`, so
 * the encoder and the joint know which frame they are at. `stuck`: the joint writes a word and never moves on;
 * `unsure`: it gives every word a low probability.
 */
function fakeParakeet(audio: Float32Array, said: readonly Said[], { stuck = false, unsure = false } = {}) {
	const words = [...new Set(said.map((s) => s.text))];
	writeFileSync(
		join(dir, 'vocab.txt'),
		[...words.map((w) => `\u2581${w}`), '<blk>'].map((w, i) => `${w} ${i}`).join('\n'),
	);
	const blank = words.length;
	const DURATIONS = 5;
	const pieces: Array<{ start: number; samples: number }> = [];
	const find = (pcm: Float32Array) => {
		for (let at = 0; at + 16 <= audio.length; at += 160)
			if (pcm[0] === audio[at] && pcm[7] === audio[at + 7] && pcm[15] === audio[at + 15]) return at;
		throw new Error('the samples are not from the audio');
	};
	const i64 = (n: number) => new FakeTensor('int64', BigInt64Array.of(BigInt(n)) as never, [1]);
	const f32 = (data: Float32Array, dims: number[]) => new FakeTensor('float32', data, dims);
	const run = {
		nemo128: (feeds: Record<string, FakeTensor>) => {
			const pcm = feeds.waveforms!.data as Float32Array;
			const start = find(pcm);
			pieces.push({ start, samples: pcm.length });
			return { features: f32(Float32Array.of(start, pcm.length), [1, 1, 2]), features_lens: i64(2) };
		},
		encoder: (feeds: Record<string, FakeTensor>) => {
			const [start, samples] = feeds.audio_signal!.data as unknown as [number, number];
			const frames = Math.ceil(samples / FRAME);
			return {
				outputs: f32(
					Float32Array.from({ length: frames }, (_, f) => start + f * FRAME),
					[1, 1, frames],
				),
				encoded_lengths: i64(frames),
			};
		},
		decoder: (feeds: Record<string, FakeTensor>) => {
			const at = Number(feeds.encoder_outputs!.data[0]);
			const word = said.find((s) => s.at * SR >= at && s.at * SR < at + FRAME);
			const logits = new Float32Array(words.length + 1 + DURATIONS);
			logits[word ? words.indexOf(word.text) : blank] = word && unsure ? 0.5 : 9;
			logits[blank + 1 + (stuck && word ? 0 : (word?.frames ?? 1))] = 9;
			const state = () => f32(new Float32Array(2 * 640), [2, 1, 640]);
			return {
				outputs: f32(logits, [1, 1, 1, logits.length]),
				output_states_1: state(),
				output_states_2: state(),
			};
		},
	};
	const ort = {
		Tensor: FakeTensor,
		InferenceSession: {
			async create(path: string) {
				const part = path.includes('nemo') ? 'nemo128' : path.includes('encoder') ? 'encoder' : 'decoder';
				return {
					run: async (feeds: Record<string, FakeTensor>) => run[part](feeds),
					release: async () => {},
				};
			},
		},
	};
	return { ort: ort as never, pieces };
}

const job = (
	audio: Float32Array,
	fake: ReturnType<typeof fakeParakeet>,
	language: string | null = null,
	extra: Partial<SpeechJobSpec> = {},
) =>
	runSpeechJob(
		{ modelDir: dir, modelId: 'fake', engine: 'parakeet', input: { f32: '' }, language, ...extra },
		{ ort: fake.ort, audio },
	);

/** Seven words in the first 3 s of every 4 s, and audio with voice there. */
const speech = (text: string): Said[] =>
	text.split(' ').map((w, i) => ({ text: w, at: 4 * Math.floor(i / 7) + 0.2 + (i % 7) * 0.4, frames: 3 }));
const voicedSpeech = (seconds: number) => noise(seconds, (t) => t % 4 < 3);

describe('Parakeet in the speech worker', () => {
	it('keeps a short word it writes in the pause before its sentence, on the voice it belongs to', async () => {
		const audio = noise(6, (t) => (t >= 0.5 && t < 2) || (t >= 3.5 && t < 5));
		const out = await job(
			audio,
			fakeParakeet(audio, [
				{ text: 'hola', at: 0.6, frames: 4 },
				{ text: 'y', at: 3.3, frames: 1 },
				{ text: 'gracias', at: 3.6, frames: 4 },
			]),
			'es',
		);
		expect(out.words.map((w) => w.text)).toEqual(['hola', 'y', 'gracias']);
		expect(out.words[1]!.start).toBeGreaterThanOrEqual(3.45 * SR);
		expect(out.words[2]!.start).toBeGreaterThanOrEqual(out.words[1]!.end);
	});

	it('keeps a quiet aside the voice analysis takes for noise', async () => {
		const audio = noise(4, (t) => t >= 1 && t < 2);
		const path = join(dir, 'voice.bin');
		const planes = voiceFeatures(new Float32Array(audio.length));
		writeFileSync(
			path,
			encodeVoiceAnalysis(
				buildVoiceAnalysis({ fingerprint: 'q1:a', stream: 0, samples: audio.length, planes }),
			),
		);
		const out = await job(audio, fakeParakeet(audio, [{ text: 'triste', at: 1.3, frames: 4 }]), 'es', {
			voiceAnalysis: { path, fingerprint: 'q1:a', stream: 0 },
		});
		expect(out.words.map((w) => w.text)).toEqual(['triste']);
	});

	it('reads the language from the words, and refuses speech in a language it does not know', async () => {
		const es =
			'hola a todos hoy os voy a contar cómo hice el juego y qué es lo que más me costó de todo esto';
		const audio = voicedSpeech(24);
		expect(await job(audio, fakeParakeet(audio, speech(es)))).toMatchObject({ language: 'es' });
		const other = speech('uccino mottejinaibaywa kojuwenukakko hambay panwokau pentu');
		await expect(job(audio, fakeParakeet(audio, other, { unsure: true }))).rejects.toMatchObject({
			code: 'SPEECH_LANGUAGE_UNSUPPORTED',
		});
		// the user said which language it is
		expect((await job(audio, fakeParakeet(audio, other, { unsure: true }), 'es')).words).toHaveLength(6);
	});

	it('decodes speech without a pause in pieces of at most 30 s that cover it once', async () => {
		const audio = noise(72, (t) => t >= 10 && t < 62);
		const said = Array.from({ length: 51 }, (_, i) => ({ text: `w${i}`, at: 10.3 + i, frames: 4 }));
		const fake = fakeParakeet(audio, said);
		const out = await job(audio, fake, 'es');
		expect(out.words.map((w) => w.text)).toEqual(said.map((w) => w.text));
		expect(fake.pieces[0]!.start).toBeLessThanOrEqual(10 * SR);
		let at = fake.pieces[0]!.start;
		for (const p of fake.pieces) {
			expect(p.samples).toBeLessThanOrEqual(30 * SR);
			expect(p.start).toBe(at);
			at += p.samples;
		}
		expect(at).toBeGreaterThanOrEqual(62 * SR);
	});

	it('ends when the joint network never moves on', async () => {
		const audio = noise(3, (t) => t >= 0.5 && t < 2);
		const out = await job(audio, fakeParakeet(audio, [{ text: 'eh', at: 1 }], { stuck: true }), 'es');
		expect(out.words.length).toBeLessThanOrEqual(10);
	});

	it('reads back the samples of a long recording from the scratch file', () => {
		const audio = noise(3, () => true);
		const b = new InputBuilder(0, { scratch: dir, keepAudio: true });
		for (let i = 0; i < audio.length; i += 7000) b.push(audio.slice(i, i + 7000));
		const input = b.finish();
		try {
			expect(input.samplesIn!(6990, 21_005)).toEqual(audio.slice(6990, 21_005));
			expect(input.samplesIn!(audio.length - 5, audio.length + 5)).toBeNull();
		} finally {
			input.dispose();
		}
	});

	it('decodes only what an edit changed of a recording it has heard', async () => {
		const cache = join(dir, 'chunks.tsv');
		const heard = async (audio: Float32Array, said: readonly Said[], extra: Partial<SpeechJobSpec> = {}) => {
			const fake = fakeParakeet(audio, said);
			const { words } = await job(audio, fake, 'en', extra);
			return { pieces: fake.pieces.length, words };
		};
		const said = speech('one two three four five six seven '.repeat(8).trim());
		const audio = voicedSpeech(32);
		const first = await heard(audio, said, { cache });
		expect(first.words).toHaveLength(56);
		expect(await heard(audio, said, { cache })).toEqual({ pieces: 0, words: first.words });
		// a second is cut out of the sixth sentence
		const cut = new Float32Array(audio.length - SR);
		cut.set(audio.subarray(0, 21.5 * SR));
		cut.set(audio.subarray(22.5 * SR), 21.5 * SR);
		const left = said
			.filter((w) => w.at < 21.5 || w.at >= 22.5)
			.map((w) => (w.at < 21.5 ? w : { ...w, at: w.at - 1 }));
		const edited = await heard(cut, left, { cache });
		const alone = await heard(cut, left);
		expect(edited.words).toEqual(alone.words);
		expect(edited.pieces).toBeGreaterThan(0);
		expect(edited.pieces).toBeLessThan(alone.pieces);
	});
});
