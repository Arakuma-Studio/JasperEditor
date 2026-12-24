// Planning threads: one is kept ready, the others start when they are needed and end after a while without work. A thread that dies fails its pieces, never
// the engine; where none can start (vitest, `JASPER_GPU_PLAN_WORKER=off`) pieces are planned in this thread.
import type { Worker } from 'node:worker_threads';
import type { MediaHandle } from '@jasper/project';
import { JobError } from '../../jobs/types.ts';
import { resolveWorkerModule, startWorker } from '../../tools/worker-module.ts';
import { type PlanHost, type PlanRequest, type PlanResult, planPiece } from './plan.ts';
import type { FromWorker, ToWorker } from './plan-worker.ts';

const IDLE_MS = 60_000;

type Waiting = { resolve(r: PlanResult): void; reject(e: Error): void };
type Thread = { worker: Worker; open: Map<number, Waiting>; idle: NodeJS.Timeout | null };

export class PlanPool {
	private threads: Thread[] = [];
	private readonly module: URL | null;

	constructor(
		private readonly host: PlanHost,
		private readonly size: number,
		env: Record<string, string | undefined> = process.env,
	) {
		this.module = resolveWorkerModule(
			env.JASPER_GPU_PLAN_WORKER,
			new URL('./gpu-plan-worker.mjs', import.meta.url),
			new URL('./plan-worker.ts', import.meta.url),
		);
	}

	/** Starts the first thread: loading the planner takes longer than planning a still. */
	warm(): void {
		if (this.module && !this.threads.length) this.start(this.module);
	}

	plan(req: PlanRequest): Promise<PlanResult> {
		if (!this.module) return planPiece(req, this.host);
		const free = this.threads.find((t) => !t.open.size);
		const thread =
			free ??
			(this.threads.length < this.size
				? this.start(this.module)
				: this.threads.reduce((a, b) => (b.open.size < a.open.size ? b : a)));
		if (thread.idle) clearTimeout(thread.idle);
		thread.idle = null;
		return new Promise((resolve, reject) => {
			thread.open.set(req.job, { resolve, reject });
			this.post(thread, { plan: req });
		});
	}

	private post(t: Thread, m: ToWorker): void {
		t.worker.postMessage(m);
	}

	private start(module: URL): Thread {
		const worker = startWorker(module);
		worker.unref();
		const t: Thread = { worker, open: new Map(), idle: null };
		this.threads.push(t);
		worker.on('message', (m: FromWorker) => {
			if ('ready' in m) return;
			if ('ask' in m) {
				const answer: Promise<unknown> =
					m.what === 'measure'
						? this.host.measure(m.with as Parameters<PlanHost['measure']>[0])
						: m.what === 'fonts'
							? this.host.fonts(m.with as string[])
							: this.host.drawnFile(m.with as MediaHandle);
				answer.then(
					(value) => this.post(t, { answer: m.ask, value }),
					(e: Error) => this.post(t, { answer: m.ask, error: e?.message ?? String(e) }),
				);
				return;
			}
			const w = t.open.get(m.planned);
			t.open.delete(m.planned);
			if (m.error === undefined) w?.resolve(m.result as PlanResult);
			else w?.reject(new JobError('GPU_PLAN_FAILED', m.error.split('\n')[0]!, false, { stack: m.error }));
			if (t.open.size) return;
			t.idle = setTimeout(() => this.threads.length > 1 && this.end(t, 'it was idle'), IDLE_MS);
			t.idle.unref();
		});
		worker.on('error', (e) => this.end(t, e.message));
		worker.on('exit', (code) => this.end(t, `exit code ${code}`));
		return t;
	}

	private end(t: Thread, why: string): void {
		if (!this.threads.includes(t)) return;
		this.threads = this.threads.filter((x) => x !== t);
		if (t.idle) clearTimeout(t.idle);
		void t.worker.terminate();
		for (const w of t.open.values())
			w.reject(new JobError('GPU_PLAN_FAILED', `The planning thread stopped: ${why}`, true));
		t.open.clear();
	}

	close(): void {
		for (const t of [...this.threads]) this.end(t, 'the engine was stopped');
	}
}
