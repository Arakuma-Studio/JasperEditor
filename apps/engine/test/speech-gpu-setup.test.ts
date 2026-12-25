// What an NVIDIA GPU needs for transcription is downloaded without a click (Enable NVIDIA GPU is on by default).
import { tmpdir } from 'node:os';
import { SpeechSettingsSchema } from '@jasper/api';
import { describe, expect, it } from 'vitest';
import { JobQueue } from '../src/jobs/queue.ts';
import { GpuSetup } from '../src/speech/gpu-setup.ts';

function computer(
	o: { runtime?: boolean; provider?: 'cuda' | 'webgpu'; settings?: object; fail?: boolean } = {},
) {
	const queue = new JobQueue({ journalPath: null, tmpDir: tmpdir(), logDir: null, totalSlots: 2 });
	const got: string[] = [];
	let cuda: 'installed' | 'not-installed' = 'not-installed';
	const missing = new Set(['parakeet-fp16']);
	queue.registerRunner('runtime-download', async () => {
		got.push('cuda');
		if (o.fail) throw new Error('no network');
		cuda = 'installed';
	});
	queue.registerRunner('model-download', async (ctx) => {
		const { id } = ctx.input as { id: string };
		got.push(id);
		missing.delete(id);
	});
	queue.start();
	const job = { title: 'x', priority: 'background', cpuSlots: 0 } as const;
	const setup = new GpuSetup({
		queue,
		settings: async () => SpeechSettingsSchema.parse(o.settings ?? {}),
		cuda: { state: async () => cuda, runtime: () => ({ ok: o.runtime ?? true }) },
		installCuda: (origin) => queue.submit({ ...job, kind: 'runtime-download', origin, input: {} }),
		provider: async () => o.provider ?? 'cuda',
		missingWeights: async () => [...missing],
		installModel: (id, origin) => queue.submit({ ...job, kind: 'model-download', origin, input: { id } }),
	});
	return { setup, got };
}

describe('setting up the NVIDIA GPU', () => {
	it('downloads the CUDA provider, then the weights a GPU runs, once', async () => {
		const { setup, got } = computer();
		await setup.check();
		await setup.check();
		expect(got).toEqual(['cuda', 'parakeet-fp16']);
	});

	it.each([
		['the setting is off', { settings: { nvidiaGpu: false } }],
		['transcription is set to the CPU', { settings: { processor: 'cpu' } }],
		['the NVIDIA runtime is incomplete', { runtime: false }],
	])('downloads nothing when %s', async (_, o) => {
		const { setup, got } = computer(o);
		await setup.check();
		expect(got).toEqual([]);
	});

	it('leaves the weights when CUDA does not run here', async () => {
		const { setup, got } = computer({ provider: 'webgpu' });
		await setup.check();
		expect(got).toEqual(['cuda']);
	});

	it('does not ask again right after a failure, but does when the user turns it on', async () => {
		const { setup, got } = computer({ fail: true });
		await setup.check();
		await setup.check();
		expect(got).toEqual(['cuda']);
		setup.forget();
		await setup.check();
		expect(got).toEqual(['cuda', 'cuda']);
	});
});
