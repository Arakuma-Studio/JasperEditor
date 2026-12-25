// What transcription needs to run on an NVIDIA GPU, downloaded without being asked for (Enable NVIDIA GPU is on unless
// the user turns it off): the CUDA provider once the computer has the libraries it loads, then the half-precision
// weights of the models that are here (Parakeet has no others for a GPU).
import type { EngineJob, SpeechCudaStatus, SpeechProviderId, SpeechSettings } from '@jasper/api';
import type { JobQueue } from '../jobs/queue.ts';

/** After a failed download the next transcriptions wait this long before they ask again. */
const RETRY_MS = 30 * 60_000;
const SYSTEM: EngineJob['origin'] = { type: 'system' };

type Origin = EngineJob['origin'];

export class GpuSetup {
	private running: Promise<void> | null = null;
	/** The download it waits for. */
	private jobId: string | null = null;
	/** What failed, and when it may be tried again. */
	private readonly later = new Map<string, number>();

	constructor(
		private readonly o: {
			queue: Pick<JobQueue, 'wait' | 'cancel'>;
			settings(): Promise<SpeechSettings>;
			cuda: { state(): Promise<SpeechCudaStatus['state']>; runtime(): { ok: boolean } };
			installCuda(origin: Origin): EngineJob;
			/** The GPU provider in use, as probed. */
			provider(): Promise<SpeechProviderId | null>;
			/** Half-precision weights that are missing, by model. */
			missingWeights(): Promise<string[]>;
			installModel(id: string, origin: Origin): EngineJob;
		},
	) {}

	/** Downloads what is missing, one thing after the other. Never rejects for a failed download: the job says it. */
	check(): Promise<void> {
		this.running ??= this.run().finally(() => {
			this.running = null;
		});
		return this.running;
	}

	/** The user turned the GPU off. */
	stop(): void {
		if (this.jobId) this.o.queue.cancel(this.jobId);
	}

	/** The user turned the GPU on: what failed or was cancelled is tried again. */
	forget(): void {
		this.later.clear();
	}

	private async wanted(): Promise<boolean> {
		const s = await this.o.settings();
		return s.nvidiaGpu && s.processor !== 'cpu';
	}

	private async run(): Promise<void> {
		const { cuda } = this.o;
		if (!(await this.wanted())) return;
		const state = await cuda.state();
		if (state === 'unsupported') return;
		if (state !== 'installed') {
			if (!cuda.runtime().ok) return;
			if (!(await this.get('cuda', () => this.o.installCuda(SYSTEM)))) return;
		}
		if ((await this.o.provider()) !== 'cuda') return;
		for (const id of await this.o.missingWeights()) {
			if (!(await this.wanted())) return;
			await this.get(id, () => this.o.installModel(id, SYSTEM));
		}
	}

	private async get(what: string, submit: () => EngineJob): Promise<boolean> {
		if ((this.later.get(what) ?? 0) > Date.now()) return false;
		const { id } = submit();
		this.jobId = id;
		const { state } = await this.o.queue.wait(id);
		this.jobId = null;
		if (state === 'succeeded') return true;
		// (cancelled by the user: not again before the next start)
		this.later.set(what, state === 'cancelled' ? Number.POSITIVE_INFINITY : Date.now() + RETRY_MS);
		return false;
	}
}
