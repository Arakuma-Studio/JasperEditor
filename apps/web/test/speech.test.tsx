import type { EngineJob, SpeechModel, TranscriptionResult } from '@jasper/api';
import { EngineClient } from '@jasper/engine-client';
import { mgRegistry } from '@jasper/mg-templates';
import {
	createCounterIdSource,
	createEmptyProject,
	defaultRegistries,
	mixFingerprint,
	sequenceWords,
} from '@jasper/project';
import { EditorSession } from '@jasper/session';
import { toasts } from '@jasper/ui';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { transcriptionDevice } from '../src/panels/jobs/model.ts';
import { AutoTranscribeHost, saveAuto } from '../src/speech/auto.tsx';
import { GenerateTranscriptDialog } from '../src/speech/GenerateTranscriptDialog.tsx';
import { transcriptionWatcher } from '../src/speech/jobs.ts';
import { defaultOptions, mixAttach, requestOptions } from '../src/speech/model.ts';
import { SpeechPreferencesPage } from '../src/speech/PreferencesPage.tsx';
import { EngineProvider } from '../src/state/engine.tsx';

const KEY = 'mk_speech_1';
const F = 705_600_000;

function makeSession() {
	const ids = createCounterIdSource(3);
	const document = createEmptyProject({ ids, name: 'Speech test', preset: 'hd-1080p-25' });
	const session = new EditorSession({
		projectId: 'prj_speech',
		document,
		ctx: { ids, now: () => '2026-10-07T10:00:00.000Z', registries: defaultRegistries(mgRegistry) },
		coalesceWindowMs: 0,
	});
	const seqId = Object.keys(document.sequences)[0]!;
	const r = session.apply({
		label: 'setup',
		origin: 'user',
		sequenceId: seqId,
		commands: [
			{
				type: 'media.register',
				asset: {
					kind: 'audio',
					fingerprint: `q1:${'ab'.repeat(32)}`,
					originalName: 'interview.flac',
					sizeBytes: 1000,
					container: 'flac',
					probe: {
						durationFlicks: 20 * F,
						startTimecode: null,
						streams: [
							{
								index: 0,
								type: 'audio',
								codec: 'flac',
								sampleRate: 16000,
								channels: 1,
								channelLayout: 'mono',
							},
						],
						rotationDegrees: 0,
						hasAlpha: false,
						variableFrameRate: false,
					},
					locators: [{ type: 'engine-store', engineId: 'local', key: KEY }],
				},
				ref: '$m',
			},
			{
				type: 'clip.place',
				source: { mediaId: '$m' },
				sourceRange: { in: { seconds: 5 }, out: { seconds: 15 } },
				at: 25,
			},
		] as never[],
	});
	if (!r.ok) throw new Error(JSON.stringify(r.errors));
	return { session, mediaId: r.refs.$m!, seqId };
}

function model(id: string, installed: boolean, extra: Partial<SpeechModel> = {}): SpeechModel {
	return {
		id,
		name: id === 'whisper-base' ? 'Whisper base' : 'Whisper tiny (English)',
		parameters: id === 'whisper-base' ? 74 : 39,
		multilingual: !id.endsWith('.en'),
		default: id === 'whisper-base',
		description: 'test',
		license: 'MIT (OpenAI Whisper code and weights); Hugging Face release Apache-2.0',
		licenseUrl: 'https://github.com/openai/whisper/blob/main/LICENSE',
		attribution: 'OpenAI Whisper (MIT)',
		sourceUrl: 'https://huggingface.co/onnx-community/whisper-base_timestamped',
		revision: '608c49e61301901684bc36cac8f74b95ff6b5a8e',
		sizeBytes: 293_625_004,
		installed,
		missingBytes: installed ? 0 : 293_625_004,
		...extra,
	};
}

type Call = { method: string; url: string; body: unknown };

const PROBE = {
	platform: 'linux',
	arch: 'x64',
	ortVersion: '1.30.0',
	providers: [
		{ id: 'cuda', available: false, reason: 'the NVIDIA runtime is missing: libcudnn.so.9' },
		{ id: 'webgpu', available: true, device: 'NVIDIA GeForce RTX 3060' },
		{ id: 'cpu', available: true },
	],
	chosen: { encoder: 'webgpu', decoder: 'cpu' },
	threads: 8,
	gpu: { name: 'NVIDIA GeForce RTX 3060', provider: 'webgpu', vramMb: 12288 },
	ramBytes: 32 * 1024 ** 3,
	cores: 16,
	calibrations: [],
	probedAt: '2026-10-25T10:00:00.000Z',
	cuda: {
		state: 'not-installed',
		ortVersion: '1.30.0',
		downloadBytes: 236_037_232,
		runtime: {
			ok: false,
			missing: ['libcudnn.so.9'],
			driverVersion: '580.1',
			gpu: 'NVIDIA GeForce RTX 3060',
			vramMb: 12288,
		},
		guidance: 'Install cuDNN 9',
		license: 'MIT',
	},
};

function fakeEngine(state: {
	models: SpeechModel[];
	job?: () => EngineJob;
	settings?: Record<string, unknown>;
	/** Jobs `GET /api/jobs` lists (spec 18 AF-DIG-003). */
	jobs?: EngineJob[];
}) {
	state.settings ??= { processor: 'auto', accuracy: 'standard', nvidiaGpu: false };
	const calls: Call[] = [];
	const json = (b: unknown, status = 200) =>
		new Response(JSON.stringify(b), { status, headers: { 'x-jasper-api': '1' } });
	const jobOf = (id: string, kind: EngineJob['kind']): EngineJob => ({
		id,
		kind,
		title: kind,
		origin: { type: 'user' },
		state: 'queued',
		progress: 0,
		createdAt: '2026-10-07T10:00:00.000Z',
		priority: 'user',
		cpuSlots: 4,
	});
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		const method = init?.method ?? 'GET';
		const body = init?.body ? JSON.parse(String(init.body)) : undefined;
		calls.push({ method, url, body });
		if (url === '/health') return json({ ok: true, version: '0.1.0', apiVersion: 1 });
		if (url === '/api/capabilities')
			return json({
				engine: { version: '0.1.0', apiVersion: 1, mode: 'dev', pathRegistration: true },
				media: { ffmpegVersion: '7.1', ffprobeVersion: '7.1', encoders: [], filters: [] },
				render: {
					native: true,
					remotionLocal: 'ready',
					remotionBinaries: { source: 'vendor', lgpl: true, license: 'lgpl', ffmpegVersion: null },
					fframes: 'unavailable',
				},
				fonts: { bundledCatalog: true, systemFonts: false, customUpload: false },
				limits: { maxUploadBytes: null, freeDiskBytes: 1, cpuCount: 8, maxJsonBodyBytes: 1 },
				features: {
					speech: {
						status: 'ready',
						runtime: 'onnxruntime',
						modelsInstalled: 1,
						defaultModel: 'whisper-base',
					},
				},
			});
		if (url === '/api/speech/models') return json({ models: state.models });
		if (url === '/api/speech/settings') {
			if (method === 'PUT') state.settings = { ...state.settings, ...(body as object) };
			return json(state.settings);
		}
		if (url === '/api/speech/probe') return json(PROBE);
		if (url === '/api/speech/glossary')
			return json({
				revision: 1,
				readOnly: false,
				repairs: [],
				limits: { maxEntries: 2000, maxSpellings: 20, maxChars: 64 },
				entries: [
					{
						id: 'gle_0000000000000001',
						from: ['pixel forge'],
						to: 'Pixelforge',
						count: 3,
						createdAt: '2026-10-07T10:00:00.000Z',
						updatedAt: '2026-10-07T10:00:00.000Z',
					},
				],
			});
		const install = /^\/api\/speech\/models\/([^/]+)\/install$/.exec(url);
		if (install) {
			state.models = state.models.map((m) =>
				m.id === install[1] ? { ...m, installed: true, missingBytes: 0 } : m,
			);
			return json(jobOf('job_dl', 'model-download'));
		}

		if (url.startsWith('/api/jobs?') || url === '/api/jobs') {
			const q = new URL(url, 'http://x').searchParams;
			const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
			return json({
				jobs: (state.jobs ?? []).filter(
					(j) =>
						(q.get('active') !== '1' || !terminal.has(j.state)) &&
						(!q.get('projectId') || j.projectId === q.get('projectId')),
				),
			});
		}
		if (url === `/api/media/${KEY}/transcribe`) return json(jobOf('job_tr', 'transcription'), 202);
		if (url === '/api/speech/transcribe-sequence') return json(jobOf('job_mix', 'transcription'), 202);
		if (url === '/api/jobs/job_dl')
			return json({ ...jobOf('job_dl', 'model-download'), state: 'succeeded', progress: 1 });
		if (url.startsWith('/api/jobs/') && state.job) return json(state.job());
		return json({ code: 'NOT_FOUND', message: url }, 404);
	}) as unknown as typeof fetch;
	return { client: new EngineClient({ baseUrl: '', fetch: fetchImpl }), calls };
}

function result(
	words: Array<[string, number, number]>,
	extra: Partial<TranscriptionResult> = {},
): TranscriptionResult {
	return {
		target: { type: 'media', mediaKey: KEY, streamIndex: 0 },
		model: 'whisper-base',
		language: 'en',
		languageProbability: 0.99,
		task: 'transcribe',
		duration: 20 * F,
		words: words.map(([text, a, b]) => ({
			text,
			start: Math.round(a * F),
			end: Math.round(b * F),
			confidence: 0.9,
			speaker: 'S1',
		})),
		speakers: { S1: { name: 'Speaker 1' } },
		segments: [],
		timings: { decodeMs: 1, loadMs: 1, transcribeMs: 1 },
		...extra,
	};
}

beforeEach(() => {
	localStorage.clear();
	toasts.dismissAll();
	toasts.clearLog();
});
afterEach(() => cleanup());

async function chooseOption(trigger: HTMLElement, name: string) {
	await act(async () => {
		fireEvent.keyDown(trigger, { key: 'Enter' });
	});
	const option = await screen.findByRole('option', { name });
	await act(async () => {
		fireEvent.keyDown(option, { key: 'Enter' });
	});
}

describe('Generate Transcript dialog', () => {
	it('sends model, language, translate and speaker options for the media of a sequence', async () => {
		const { session, seqId } = makeSession();
		const { client, calls } = fakeEngine({
			models: [model('whisper-base', true), model('whisper-tiny.en', false)],
		});
		let closed: unknown = 'open';
		render(
			<EngineProvider client={client}>
				<GenerateTranscriptDialog
					session={session}
					target={{ kind: 'sequence', sequenceId: seqId }}
					close={(r) => (closed = r)}
				/>
			</EngineProvider>,
		);
		await screen.findByRole('combobox', { name: 'Language' });
		await chooseOption(screen.getByRole('combobox', { name: 'Language' }), 'German');
		fireEvent.click(screen.getByRole('checkbox', { name: 'Translate to English' }));
		await chooseOption(screen.getByRole('combobox', { name: 'Speaker labels' }), 'Yes, separate speakers');
		await chooseOption(screen.getByRole('combobox', { name: 'Number of speakers' }), '2 speakers');
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
		});
		await waitFor(() => expect(closed).toBe(true));
		const post = calls.find((c) => c.url === `/api/media/${KEY}/transcribe`);
		expect(post?.body).toEqual({
			model: 'whisper-base',
			language: 'de',
			task: 'translate',
			speakerLabels: true,
			speakerCount: 2,
			projectId: 'prj_speech',
		});
		expect(transcriptionWatcher.list().some((w) => w.jobId === 'job_tr')).toBe(true);
	});

	it('Parakeet: Whisper options are off and not sent, and a language it does not know blocks the request', async () => {
		const parakeet = model('parakeet', true, {
			name: 'Parakeet',
			engine: 'parakeet',
			default: true,
			languages: 2,
			languageCodes: ['en', 'es'],
		});
		// options an older version remembered with the model it offered by default
		localStorage.setItem(
			'jasper:speech-options',
			JSON.stringify({
				...defaultOptions('whisper-base'),
				task: 'translate',
				accuracy: 'best',
				verbatim: true,
			}),
		);
		const { session, mediaId } = makeSession();
		const { client, calls } = fakeEngine({
			models: [parakeet, model('whisper-base', true, { default: false })],
		});
		render(
			<EngineProvider client={client}>
				<GenerateTranscriptDialog
					session={session}
					target={{ kind: 'media', mediaIds: [mediaId] }}
					close={() => {}}
				/>
			</EngineProvider>,
		);
		const translate = await screen.findByRole('checkbox', { name: 'Translate to English' });
		expect((translate as HTMLButtonElement).disabled).toBe(true);
		const go = () => screen.getByRole('button', { name: 'Transcribe' }) as HTMLButtonElement;
		await chooseOption(screen.getByRole('combobox', { name: 'Language' }), 'Japanese');
		expect(go().disabled).toBe(true);
		expect(screen.getByTestId('speech-language-blocked').textContent).toMatch(/choose a Whisper model/);
		await chooseOption(screen.getByRole('combobox', { name: 'Language' }), 'Spanish');
		await act(async () => {
			fireEvent.click(go());
		});
		await waitFor(() => expect(calls.some((c) => c.url === `/api/media/${KEY}/transcribe`)).toBe(true));
		expect(calls.find((c) => c.url === `/api/media/${KEY}/transcribe`)?.body).toEqual({
			language: 'es',
			projectId: 'prj_speech',
		});
	});

	it('shows the licence of a missing model and downloads it before transcribing', async () => {
		const { session, mediaId } = makeSession();
		const { client, calls } = fakeEngine({ models: [model('whisper-base', false)] });
		render(
			<EngineProvider client={client}>
				<GenerateTranscriptDialog
					session={session}
					target={{ kind: 'media', mediaIds: [mediaId] }}
					close={() => {}}
				/>
			</EngineProvider>,
		);
		await screen.findByTestId('speech-download');
		expect(screen.getByTestId('speech-licence-whisper-base').textContent).toContain('MIT');
		expect((screen.getByRole('button', { name: 'Transcribe' }) as HTMLButtonElement).disabled).toBe(true);
		await act(async () => {
			fireEvent.click(screen.getByTestId('speech-download-button'));
		});
		await waitFor(() => expect(screen.queryByTestId('speech-download')).toBeNull());
		expect(
			calls.some((c) => c.method === 'POST' && c.url === '/api/speech/models/whisper-base/install'),
		).toBe(true);
		expect((screen.getByRole('button', { name: 'Transcribe' }) as HTMLButtonElement).disabled).toBe(false);
	});

	it('sends Accuracy and verbatim, and shows where the model runs and how fast (spec 16 SG-010/SG-030)', async () => {
		const { session, mediaId } = makeSession();
		const { client, calls } = fakeEngine({
			models: [
				model('whisper-base', true, {
					runsOn: {
						encoder: 'webgpu',
						decoder: 'cpu',
						device: 'RTX 3060 (WebGPU) encoder · CPU decoder',
						threads: 8,
					},
					speed: { minutesPer10Min: 1.7, basis: 'estimated', accuracy: 'standard' },
				}),
			],
		});
		render(
			<EngineProvider client={client}>
				<GenerateTranscriptDialog
					session={session}
					target={{ kind: 'media', mediaIds: [mediaId] }}
					close={() => {}}
				/>
			</EngineProvider>,
		);
		const runsOn = await screen.findByTestId('speech-runs-on');
		expect(runsOn.textContent).toContain('Runs on: RTX 3060 (WebGPU) encoder · CPU decoder · 8 threads');
		expect(runsOn.textContent).toContain('≈ 1.7 min per 10 min of audio (estimated)');
		await chooseOption(screen.getByRole('combobox', { name: 'Accuracy' }), 'Best (slower)');
		fireEvent.click(screen.getByRole('checkbox', { name: 'Keep filler words (verbatim: eh, um, so…)' }));
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
		});
		await waitFor(() => expect(calls.some((c) => c.url === `/api/media/${KEY}/transcribe`)).toBe(true));
		expect(calls.find((c) => c.url === `/api/media/${KEY}/transcribe`)?.body).toMatchObject({
			accuracy: 'best',
			verbatim: true,
		});
	});

	it('Names from: Script + glossary carries the script’s names and the glossary’s spellings (spec 17 SC-074)', async () => {
		const { session, seqId } = makeSession();
		const s = session.apply({
			label: 'script',
			origin: 'user',
			sequenceId: seqId,
			commands: [
				{
					type: 'cleanup.configure',
					sequenceId: seqId,
					script: {
						name: 'Script',
						text: 'Today we open Glimmerbox. Then Glimmerbox meets the team at Novaplay Studio.',
					},
				},
			] as never[],
		});
		expect(s.ok).toBe(true);
		const { client, calls } = fakeEngine({ models: [model('whisper-base', true)] });
		render(
			<EngineProvider client={client}>
				<GenerateTranscriptDialog
					session={session}
					target={{ kind: 'sequence', sequenceId: seqId }}
					close={() => {}}
				/>
			</EngineProvider>,
		);
		await screen.findByRole('combobox', { name: 'Names from' });
		expect(screen.queryByTestId('speech-names')).toBeNull();
		await chooseOption(screen.getByRole('combobox', { name: 'Language' }), 'English');
		await chooseOption(screen.getByRole('combobox', { name: 'Names from' }), 'Script + glossary');
		await waitFor(() => expect(screen.getByTestId('speech-names').textContent).toMatch(/Pixelforge/));
		// ranked by use: the glossary entry taught 3 times, then the script's names by how often it says them
		expect(screen.getByTestId('speech-names').textContent).toBe(
			'4 names carried into the recognition prompt: Pixelforge, Glimmerbox, Novaplay, Studio',
		);
		await act(async () => {
			fireEvent.click(screen.getByRole('button', { name: 'Transcribe' }));
		});
		await waitFor(() => expect(calls.some((c) => c.url === `/api/media/${KEY}/transcribe`)).toBe(true));
		const body = calls.find((c) => c.url === `/api/media/${KEY}/transcribe`)?.body as { glossary?: string[] };
		expect(body.glossary).toEqual(['Pixelforge', 'Glimmerbox', 'Novaplay', 'Studio']);
	});

	it('Names from is off by default: no glossary is sent', () => {
		expect(defaultOptions('whisper-base').namesFrom).toBe('off');
		expect(
			requestOptions(defaultOptions('whisper-base'), model('whisper-base', true), ['Glimmerbox']),
		).not.toHaveProperty('glossary');
		expect(
			requestOptions(
				{ ...defaultOptions('whisper-base'), namesFrom: 'script' },
				model('whisper-base', true),
				['Glimmerbox'],
			).glossary,
		).toEqual(['Glimmerbox']);
	});

	it('English-only models fix the language and cannot translate', () => {
		expect(
			requestOptions(
				{ ...defaultOptions('whisper-tiny.en'), language: 'de', task: 'translate' },
				{ multilingual: false, default: false },
			),
		).toEqual({
			model: 'whisper-tiny.en',
			language: 'en',
		});
	});
});

describe('finished transcription jobs', () => {
	it('commit one "Generate Transcript" step the sequence transcript reads; undo removes it', async () => {
		const { session, mediaId, seqId } = makeSession();
		let state: EngineJob['state'] = 'running';
		const { client } = fakeEngine({
			models: [model('whisper-base', true)],
			job: () => ({
				id: 'job_t2',
				kind: 'transcription',
				title: 't',
				origin: { type: 'user' },
				state,
				progress: state === 'succeeded' ? 1 : 0.4,
				createdAt: '2026-10-07T10:00:00.000Z',
				priority: 'user',
				cpuSlots: 4,
				...(state === 'succeeded'
					? {
							result: result([
								['Hello', 6, 6.5],
								['there.', 6.6, 7],
								['Outside', 18, 18.5],
							]),
						}
					: {}),
			}),
		});
		transcriptionWatcher.watch({
			jobId: 'job_t2',
			engine: client,
			session,
			target: { type: 'media', mediaId, name: 'interview.flac' },
			replace: true,
		});
		await transcriptionWatcher.tick();
		expect(transcriptionWatcher.list().find((w) => w.jobId === 'job_t2')?.progress).toBe(0.4);
		state = 'succeeded';
		await transcriptionWatcher.tick();
		const doc = session.getCommitted();
		const t = Object.values(doc.transcripts)[0]!;
		expect(t.words.map((w) => w.text)).toEqual(['Hello', 'there.', 'Outside']);
		expect(t.model).toBe('whisper-base');
		// the clip plays media 5–15 s from sequence 1 s: "Hello" at 6 s of media is heard at 2 s
		const words = sequenceWords(doc, doc.sequences[seqId]!);
		expect(words.map((w) => [w.text, w.start / F])).toEqual([
			['Hello', 2],
			['there.', 2.6],
		]);
		expect(session.getState().history.entries.at(-1)?.label).toBe('Generate Transcript');
		session.undo();
		expect(Object.keys(session.getCommitted().transcripts)).toEqual([]);
	});

	it('a sequence-mix result goes to the clip media in media time, and is refused after an edit', () => {
		const { session, mediaId, seqId } = makeSession();
		const doc = session.getCommitted();
		const res = result([['mixed', 1.5, 2]], {
			target: {
				type: 'sequence',
				sequenceId: seqId,
				range: { startFrame: 0, endFrame: 275 },
				mixHash: mixFingerprint(doc, seqId),
			},
		});
		const built = mixAttach(doc, res, true);
		if ('error' in built) throw new Error(built.error);
		expect(built.commands).toHaveLength(1);
		const cmd = built.commands[0] as unknown as {
			mediaId: string;
			words: Array<{ start: number }>;
			coverage: number[][];
		};
		expect(cmd.mediaId).toBe(mediaId);
		expect(cmd.words[0]!.start).toBe(5.5 * F);
		expect(cmd.coverage).toEqual([[5 * F, 15 * F]]);
		session.apply({
			label: 'move',
			origin: 'user',
			sequenceId: seqId,
			commands: [
				{ type: 'clip.move', clipIds: Object.keys(doc.sequences[seqId]!.clips), deltaFrames: 10 },
			] as never[],
		});
		const after = mixAttach(session.getCommitted(), res, true);
		expect('error' in after && after.error).toMatch(/changed/);
	});
});

describe('automatic transcription on import', () => {
	it('transcribes newly imported media with sound when enabled (not on undo/redo)', async () => {
		const { session, seqId } = makeSession();
		const { client, calls } = fakeEngine({ models: [model('whisper-base', true)] });
		saveAuto({ enabled: true, model: 'whisper-base', language: 'fr' });
		await act(async () => {
			render(
				<EngineProvider client={client}>
					<AutoTranscribeHost session={session} />
				</EngineProvider>,
			);
		});
		const asset = JSON.parse(JSON.stringify(Object.values(session.getCommitted().media)[0])) as Record<
			string,
			unknown
		>;
		delete asset.id;
		asset.fingerprint = `q1:${'cd'.repeat(32)}`;
		const r = session.apply({
			label: 'Import',
			origin: 'user',
			sequenceId: seqId,
			commands: [{ type: 'media.register', asset }] as never[],
		});
		expect(r.ok).toBe(true);
		await waitFor(() =>
			expect(
				calls.filter((c) => c.method === 'POST' && c.url === `/api/media/${KEY}/transcribe`),
			).toHaveLength(1),
		);
		const post = calls.find((c) => c.url === `/api/media/${KEY}/transcribe`)!;
		expect(post.body).toMatchObject({ model: 'whisper-base', language: 'fr' });
		await act(async () => {
			session.undo();
			session.redo();
		});
		expect(calls.filter((c) => c.url === `/api/media/${KEY}/transcribe`)).toHaveLength(1);
		saveAuto({ enabled: false, model: 'whisper-base', language: 'auto' });
	});
});

describe('automatic transcription of media an agent imports (spec 18 AF-DIG-003)', () => {
	async function agentImport(jobs: EngineJob[]) {
		const { session, seqId } = makeSession();
		const { client, calls } = fakeEngine({ models: [model('whisper-base', true)], jobs });
		saveAuto({ enabled: true, model: 'whisper-base', language: 'auto' });
		await act(async () => {
			render(
				<EngineProvider client={client}>
					<AutoTranscribeHost session={session} />
				</EngineProvider>,
			);
		});
		const asset = JSON.parse(JSON.stringify(Object.values(session.getCommitted().media)[0])) as Record<
			string,
			unknown
		>;
		delete asset.id;
		asset.fingerprint = `q1:${'ef'.repeat(32)}`;
		await act(async () => {
			const r = session.apply({
				label: 'Import 1 file',
				origin: { agent: 'claude-code' },
				sequenceId: seqId,
				commands: [{ type: 'media.register', asset }] as never[],
			});
			expect(r.ok).toBe(true);
		});
		return { calls };
	}
	const queued = (state: EngineJob['state'], projectId = 'prj_speech'): EngineJob => ({
		id: 'job_agent',
		kind: 'transcription',
		title: 'Transcribe',
		origin: { type: 'user' },
		projectId,
		assetId: KEY,
		state,
		progress: 0,
		createdAt: '2026-10-07T10:00:00.000Z',
		priority: 'user',
		cpuSlots: 4,
	});
	const posts = (calls: Call[]) =>
		calls.filter((c) => c.method === 'POST' && c.url === `/api/media/${KEY}/transcribe`);

	it('transcribes media an agent imported while the editor is open', async () => {
		const { calls } = await agentImport([queued('failed'), queued('running', 'prj_other')]);
		await waitFor(() => expect(posts(calls)).toHaveLength(1));
		saveAuto({ enabled: false, model: 'whisper-base', language: 'auto' });
	});

	it('leaves media alone when the agent already queued its transcription', async () => {
		const { calls } = await agentImport([queued('queued')]);
		expect(calls.some((c) => c.url.startsWith('/api/jobs?'))).toBe(true);
		expect(posts(calls)).toHaveLength(0);
		saveAuto({ enabled: false, model: 'whisper-base', language: 'auto' });
	});
});

describe('Preferences ▸ Transcription (spec 16 SG-030)', () => {
	it('shows Processor, Accuracy, the GPU probe, NVIDIA status and the recommended model; saves the Processor', async () => {
		const { client, calls } = fakeEngine({
			models: [
				model('whisper-base', true, {
					recommended: true,
					runsOn: {
						encoder: 'webgpu',
						decoder: 'cpu',
						device: 'RTX 3060 (WebGPU) encoder · CPU decoder',
						threads: 8,
					},
					speed: {
						minutesPer10Min: 2.4,
						basis: 'measured',
						at: '2026-10-25T10:00:00Z',
						accuracy: 'standard',
					},
				}),
			],
		});
		render(
			<EngineProvider client={client}>
				<SpeechPreferencesPage />
			</EngineProvider>,
		);
		expect(await screen.findByTestId('speech-model-whisper-base-recommended')).toBeTruthy();
		expect(screen.getByTestId('speech-model-whisper-base-runs-on').textContent).toContain(
			'2.4 min per 10 min of audio (measured, last run)',
		);
		const probe = await screen.findByTestId('speech-probe');
		expect(probe.textContent).toContain('GPU: NVIDIA GeForce RTX 3060 (WebGPU)');
		expect(screen.getByTestId('speech-provider-cuda').textContent).toContain('libcudnn.so.9');
		expect(screen.getByTestId('speech-cuda-status').textContent).toContain('missing libcudnn.so.9');
		await waitFor(() =>
			expect((screen.getByRole('combobox', { name: 'Processor' }) as HTMLButtonElement).disabled).toBe(false),
		);
		await chooseOption(screen.getByRole('combobox', { name: 'Processor' }), 'CPU');
		await waitFor(() =>
			expect(calls.some((c) => c.method === 'PUT' && c.url === '/api/speech/settings')).toBe(true),
		);
		expect(calls.find((c) => c.method === 'PUT' && c.url === '/api/speech/settings')?.body).toEqual({
			processor: 'cpu',
		});
		await act(async () => {
			fireEvent.click(screen.getByTestId('speech-reprobe'));
		});
		await waitFor(() =>
			expect(calls.some((c) => c.method === 'POST' && c.url === '/api/speech/probe')).toBe(true),
		);
	});

	it('the Jobs panel names the device and the fallback of a transcription', () => {
		const job = {
			kind: 'transcription' as const,
			result: {
				device: {
					label: 'CPU',
					fallbacks: [{ stage: 'job', part: 'both', from: 'webgpu', to: 'cpu', reason: 'device lost' }],
				},
			},
		};
		expect(transcriptionDevice(job)).toEqual({ label: 'CPU', fallback: 'device lost', hint: null });
		expect(transcriptionDevice({ kind: 'export', result: {} })).toBeNull();
		expect(transcriptionDevice({ kind: 'transcription', result: undefined })).toBeNull();
	});
});
