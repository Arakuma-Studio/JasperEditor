// The jasper-render process: started on the first job, kept, and started again after it died. It draws several jobs at
// once; every job ends with a report or an error that has a code, whatever happens to the process.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { JobError } from '../../jobs/types.ts';
import {
	FailureSchema,
	type FileEvent,
	FileSchema,
	type Hello,
	HelloSchema,
	KIND,
	message,
	messageReader,
	PROTOCOL,
	ProgressSchema,
	type RenderReport,
	ReportSchema,
	withJob,
} from './protocol.ts';

const START_MS = 60_000;
/** Errors of the device: the same job may work once more. */
const GONE = 'E_PROCESS_GONE';

/** Why a job was not drawn; `code` is the process's own (`E_...`). */
export class RenderFailure extends JobError {}

export type RenderPicture = {
	frame: number;
	width: number;
	height: number;
	format: 'png' | 'rgba';
	bytes: Buffer;
};
export type JobEvents = {
	onFile?(f: FileEvent): void;
	onProgress?(frames: number): void;
	onPicture?(p: RenderPicture): void;
};

type Open = JobEvents & {
	resolve(r: RenderReport): void;
	reject(e: Error): void;
};
type Running = { child: ChildProcessWithoutNullStreams; hello: Hello };

export type RenderProcessOptions = {
	binary: string;
	/** Arguments after `serve`. */
	args: readonly string[];
	env?: Record<string, string | undefined>;
	log?(line: string): void;
};

export class RenderProcess {
	private running: Promise<Running> | null = null;
	private child: ChildProcessWithoutNullStreams | null = null;
	private readonly open = new Map<number, Open>();
	private closed = false;

	constructor(private readonly o: RenderProcessOptions) {}

	get pid(): number | null {
		return this.child?.pid ?? null;
	}

	/** Starts the process if needed; what it said about the machine. */
	async hello(): Promise<Hello> {
		return (await this.start()).hello;
	}

	/** Runs a job: its setup, then its messages (each with the job's number). Rejects with `RenderFailure`. */
	async run(
		job: number,
		setup: unknown,
		data: readonly Uint8Array[],
		events: JobEvents,
		signal?: AbortSignal,
	): Promise<RenderReport> {
		const { child } = await this.start();
		if (signal?.aborted) throw new JobError('JOB_CANCELLED', 'Cancelled');
		return new Promise<RenderReport>((resolve, reject) => {
			const stop = () => child.stdin.write(withJob(job, [message(KIND.cancel, null)]));
			const settle = <A>(then: (a: A) => void) => {
				return (a: A) => {
					this.open.delete(job);
					if (this.closed) this.retire();
					signal?.removeEventListener('abort', stop);
					then(a);
				};
			};
			this.open.set(job, {
				...events,
				resolve: settle(resolve),
				reject: settle((e: Error) =>
					reject(signal?.aborted ? new JobError('JOB_CANCELLED', 'Cancelled') : e),
				),
			});
			signal?.addEventListener('abort', stop, { once: true });
			child.stdin.write(withJob(job, [message(KIND.setup, setup)]));
			for (const d of data) child.stdin.write(d);
		});
	}

	private start(): Promise<Running> {
		if (this.closed) return Promise.reject(new RenderFailure(GONE, 'The GPU renderer is closed', true));
		if (!this.running) {
			const started = this.spawn();
			this.running = started;
			started.catch(() => {
				if (this.running === started) this.running = null;
			});
		}
		return this.running;
	}

	private spawn(): Promise<Running> {
		return new Promise((resolve, reject) => {
			const child = spawn(this.o.binary, ['serve', ...this.o.args], {
				stdio: 'pipe',
				env: { ...process.env, ...this.o.env },
			});
			this.child = child;
			let stderr = '';
			let over = false;
			const end = (why: string) => {
				if (over) return;
				over = true;
				clearTimeout(timer);
				child.kill('SIGKILL');
				if (this.child === child) {
					this.child = null;
					this.running = null;
				}
				const e = new RenderFailure(GONE, `jasper-render ${why}`, true, { stderr: stderr.slice(-2000) });
				reject(e);
				for (const j of [...this.open.values()]) j.reject(e);
			};
			const timer = setTimeout(() => end('did not start in time'), START_MS);
			timer.unref();
			child.on('error', (e) => end(`could not start: ${e.message}`));
			child.on('exit', (code, signal) => end(`ended (${signal ?? code})`));
			// (a dead process: `exit` handles it)
			child.stdin.on('error', () => undefined);
			child.stderr.on('data', (d: Buffer) => {
				stderr = (stderr + d.toString()).slice(-8000);
				this.o.log?.(d.toString().trimEnd().slice(0, 2000));
			});
			const on = (job: number, kind: number, body: Buffer) => {
				if (kind === KIND.hello) {
					const hello = HelloSchema.parse(JSON.parse(body.toString()));
					if (hello.protocol !== PROTOCOL)
						return end('is of another version than the engine: build it again (pnpm render:build)');
					clearTimeout(timer);
					return resolve({ child, hello });
				}
				this.receive(job, kind, body);
			};
			child.stdout.on(
				'data',
				messageReader(
					(job, kind, body) => {
						if (over) return;
						try {
							on(job, kind, body);
						} catch (e) {
							end(`wrote an unreadable message: ${(e as Error).message}`);
						}
					},
					(why) => end(`wrote ${why}`),
				),
			);
		});
	}

	private receive(job: number, kind: number, body: Buffer): void {
		const j = this.open.get(job);
		if (!j) return;
		const json = () => JSON.parse(body.toString()) as unknown;
		switch (kind) {
			case KIND.progress:
				j.onProgress?.(ProgressSchema.parse(json()).frames);
				break;
			case KIND.file:
				j.onFile?.(FileSchema.parse(json()));
				break;
			case KIND.picture:
				j.onPicture?.({
					frame: body.readInt32LE(0),
					width: body.readUInt32LE(4),
					height: body.readUInt32LE(8),
					format: body.readUInt32LE(12) === 0 ? 'png' : 'rgba',
					bytes: body.subarray(16),
				});
				break;
			case KIND.done:
				j.resolve(ReportSchema.parse(json()));
				break;
			case KIND.failed: {
				const f = FailureSchema.parse(json());
				j.reject(
					new RenderFailure(
						f.code,
						f.message,
						f.retryable ?? false,
						f.detail ? { detail: f.detail } : undefined,
					),
				);
			}
		}
	}

	/** Takes no more jobs and ends after those it has. */
	retire(): void {
		this.closed = true;
		if (!this.open.size) this.child?.kill();
	}

	close(): void {
		this.closed = true;
		this.child?.kill();
	}
}
