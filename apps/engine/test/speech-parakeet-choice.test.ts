// Parakeet is the default speech model; what it cannot do (translation, a glossary, languages outside its 25) runs on
// the best installed Whisper model and the result says why. A request that names Parakeet is never swapped. Fake
// `jasper-speech` worker (JASPER_SPEECH): Parakeet refuses the speech when no language is given, CUDA works, and the
// parts run where the spec says. A finished worker waits for the next job; its result counts the jobs before it
// (`timings.loadMs`).
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EngineJob, SpeechModel, TranscriptionResult } from '@jasper/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { coreServices } from '../src/tools/services.ts';
import { closeApps, JSON_H, makeApp, ROOT, register, TEST_HOST, type TestApp } from './helpers.ts';

const H = { host: TEST_HOST };
const FIXTURE = join(ROOT, 'fixtures', 'speech', 'lj-composite.flac');
const PARAKEET = 't-parakeet';
const PARAKEET_GPU = 't-parakeet-fp16';
const WHISPER = 't-small';
let app: TestApp;
let dir: string;
let url: string;

const FAKE_WORKER = `
import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [cmd, a, b] = process.argv.slice(2);
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (cmd === 'probe') {
	writeFileSync(b, JSON.stringify({ ortVersion: '1.30.0', providers: [{ id: 'cuda', available: true }, { id: 'cpu', available: true }] }));
	emit({ type: 'done' });
	process.exit(0);
}
let jobs = 0;
const run = ([specPath, a]) => {
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
if ((spec.engine === 'parakeet') !== (spec.modelId === '${PARAKEET}')) process.exit(3);
if (spec.engine === 'parakeet' && !spec.language) {
	emit({ type: 'error', code: 'SPEECH_LANGUAGE_UNSUPPORTED', message: 'The speech is in no language it knows.' });
	process.exit(4);
}
if (spec.planAgain && spec.language === 'pt') {
	emit({ type: 'error', code: 'SPEECH_GPU_FULL', message: 'out of memory' });
	process.exit(4);
}
emit({ type: 'device', encoder: 'cpu', decoder: 'cpu', attempt: 1 });
writeFileSync(a, JSON.stringify({
	modelId: spec.modelId, language: spec.language ?? 'ja', languageProbability: 0.9, task: spec.task ?? 'transcribe',
	samples: 16000 * 2, speakers: 0,
	words: [{ text: 'hola', start: 16000, end: 24000, confidence: 0.9, speaker: null }],
	segments: [],
	timings: { decodeMs: 1, loadMs: jobs++, transcribeMs: 10 },
	device: { encoder: spec.device.encoder, decoder: spec.device.decoder, threads: spec.threads, fallbacks: [], ...(spec.gpu ? { halfPrecision: true } : {}) },
	calibration: null,
	guard: { skippedWindows: 0, droppedWords: 0, removed: [], frames: 'energy' },
	profile: { encoderMs: 1, decoderMs: 1, jsMs: 1, decoderRuns: 1, windows: 1 },
}));
emit({ type: 'done' });
emit({ type: 'idle' });
};
run([cmd, a]);
for await (const line of createInterface({ input: process.stdin })) run(JSON.parse(line));
process.exit(0);
`;

function file(name: string, content: string) {
	const p = join(dir, name);
	writeFileSync(p, content);
	return {
		path: name,
		url: pathToFileURL(p).href,
		sha256: createHash('sha256').update(content).digest('hex'),
		sizeBytes: Buffer.byteLength(content),
	};
}

const waitJob = (id: string) => coreServices(app).queue.wait(id);
const install = async (id: string) => {
	const r = await app.inject({ method: 'POST', url: `/api/speech/models/${id}/install`, headers: H });
	expect((await waitJob((r.json() as EngineJob).id)).state).toBe('succeeded');
};
const submit = (payload: Record<string, unknown>) =>
	app.inject({ method: 'POST', url, headers: JSON_H, payload });
const transcribe = async (payload: Record<string, unknown>) => {
	const r = await submit(payload);
	expect(r.statusCode).toBeLessThan(300);
	return waitJob((r.json() as EngineJob).id);
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'jasper-parakeet-choice-'));
	const worker = join(dir, 'fake-speech.mjs');
	writeFileSync(worker, FAKE_WORKER);
	const entry = (id: string, files: string[], extra: Record<string, unknown>) => ({
		id,
		name: `Test ${id}`,
		parameters: 244,
		multilingual: true,
		description: 'test',
		license: 'MIT',
		licenseUrl: 'https://example.invalid/LICENSE',
		attribution: 'Test',
		sourceUrl: 'https://example.invalid/model',
		upstreamUrl: 'https://example.invalid/upstream',
		revision: '0123456789abcdef0123456789abcdef01234567',
		files: files.map((f) => ({ ...file(`${id}-${f}`, `${id} ${f}`), path: f })),
		...extra,
	});
	writeFileSync(
		join(dir, 'catalog.json'),
		JSON.stringify({
			models: [],
			speech: [
				entry(
					PARAKEET,
					['nemo128.onnx', 'encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx', 'vocab.txt'],
					{ engine: 'parakeet', languages: ['en', 'es'], recommend: 'parakeet' },
				),
				entry(PARAKEET_GPU, ['nemo128.onnx', 'e.fp16.onnx', 'd.fp16.onnx', 'vocab.txt'], {
					engine: 'parakeet',
					precision: 'fp16',
					gpuOnly: true,
					encoderFile: 'e.fp16.onnx',
					decoderFile: 'd.fp16.onnx',
				}),
				entry(
					WHISPER,
					[
						'config.json',
						'generation_config.json',
						'tokenizer.json',
						'encoder_model.onnx',
						'decoder_model_merged.onnx',
					],
					{ default: true, recommend: 'small' },
				),
			],
		}),
	);
	process.env.JASPER_MODEL_CATALOG = join(dir, 'catalog.json');
	process.env.JASPER_SPEECH = worker;
	app = await makeApp({ totalSlots: 4 });
	url = `/api/media/${(await register(app, FIXTURE)).mediaKey}/transcribe`;
	await install(PARAKEET);
}, 120_000);

afterAll(async () => {
	delete process.env.JASPER_MODEL_CATALOG;
	delete process.env.JASPER_SPEECH;
	await closeApps();
	rmSync(dir, { recursive: true, force: true });
});

describe('Parakeet as the default speech model', () => {
	it('is the default, and without a Whisper model says which one to download for what it cannot do', async () => {
		const { models } = (await app.inject({ url: '/api/speech/models', headers: H })).json() as {
			models: SpeechModel[];
		};
		expect(models.filter((m) => m.default).map((m) => m.id)).toEqual([PARAKEET]);
		expect((await transcribe({ language: 'es' })).result).toMatchObject({ model: PARAKEET });
		const refused = await submit({ language: 'es', task: 'translate' });
		expect(refused.statusCode).toBe(409);
		expect(refused.json()).toMatchObject({ code: 'SPEECH_MODEL_NOT_INSTALLED' });
		expect((refused.json() as { message: string }).message).toContain(`Test ${WHISPER} is not downloaded`);
		expect((await transcribe({})).error).toMatchObject({ code: 'SPEECH_LANGUAGE_UNSUPPORTED' });
	});

	it('hands what it cannot do to Whisper, unless the request names it', async () => {
		await install(WHISPER);
		for (const payload of [
			{ language: 'es', task: 'translate' },
			{ language: 'es', glossary: ['Glimmerbox'] },
			{ language: 'ja' },
			// only the recognised words show that the speech is in another language
			{},
		]) {
			const res = (await transcribe(payload)).result as TranscriptionResult;
			expect(res.model).toBe(WHISPER);
			expect(res.modelFallback).toMatchObject({ requested: PARAKEET });
		}
		for (const payload of [{ language: 'ja' }, { language: 'es', task: 'translate' }]) {
			const r = await submit({ model: PARAKEET, ...payload });
			expect(r.json()).toMatchObject({ code: 'INVALID_SPEC' });
		}
		expect((await transcribe({ model: PARAKEET })).error).toMatchObject({
			code: 'SPEECH_LANGUAGE_UNSUPPORTED',
		});
	});

	it.runIf(process.platform === 'linux' && process.arch === 'x64')(
		'runs on the GPU once its half-precision weights are there, and says so until then',
		async () => {
			const device = async () =>
				((await transcribe({ language: 'es' })).result as TranscriptionResult).device;
			const before = await device();
			expect(before).toMatchObject({ encoder: 'cpu', label: 'CPU' });
			expect(before?.hint).toContain(`Test ${PARAKEET_GPU}`);
			await install(PARAKEET_GPU);
			const after = await device();
			expect(after).toMatchObject({ encoder: 'cuda', decoder: 'cuda', halfPrecision: true });
			expect(after?.hint).toBeUndefined();
			// a card that another program filled is planned again, not left for the CPU
			expect((await transcribe({ language: 'pt' })).result).toMatchObject({
				device: { encoder: 'cuda', fallbacks: [] },
			});
			// the same request again is answered from its result
			expect((await transcribe({ language: 'es' })).result).toMatchObject({ cached: true, device: after });
		},
	);

	it('gives the next job to the worker that waits, and starts another one after a failure', async () => {
		const earlier = async () => {
			const res = (await transcribe({ language: 'es', model: WHISPER })).result as TranscriptionResult;
			return res.timings.loadMs;
		};
		// ends the waiting worker
		await transcribe({ model: PARAKEET });
		expect(await earlier()).toBe(0);
		expect(await earlier()).toBe(1);
	});
});
