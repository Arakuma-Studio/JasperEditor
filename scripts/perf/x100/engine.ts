// A headless engine of any checkout, driven over its HTTP API, with what the machine did meanwhile (scripts/perf/x100).
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { EngineJob } from '../../../packages/api/src/index.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const s = createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address() as { port: number };
			s.close(() => resolve(port));
		});
	});
}

export type JobOutcome = { job: EngineJob; wallMs: number; timedOut: boolean };

export class BenchEngine {
	private constructor(
		private readonly child: ChildProcess,
		readonly url: string,
		readonly appdir: string,
		private readonly headers: Record<string, string>,
	) {}

	get pid(): number {
		return this.child.pid!;
	}

	/** Copies `template` to `appdir` (replacing it) and starts the engine of `worktree` on it. */
	static async start(o: {
		worktree: string;
		template: string;
		appdir: string;
		log: string;
		port?: number;
		env?: Record<string, string>;
	}): Promise<BenchEngine> {
		rmSync(o.appdir, { recursive: true, force: true });
		cpSync(o.template, o.appdir, { recursive: true, verbatimSymlinks: true });
		rmSync(join(o.appdir, 'engine/runtime.json'), { force: true });
		const port = o.port ?? (await freePort());
		const token = randomBytes(24).toString('base64url');
		const editorKey = randomBytes(24).toString('base64url');
		const out = openSync(o.log, 'a');
		const child = spawn(
			process.execPath,
			['--import', 'tsx', 'apps/engine/src/cli.ts', '--appdir', o.appdir, '--port', String(port)],
			{
				cwd: o.worktree,
				env: { ...process.env, ...o.env, JASPER_LOCAL_TOKEN: token, JASPER_EDITOR_KEY: editorKey },
				stdio: ['ignore', out, out],
			},
		);
		const e = new BenchEngine(child, `http://127.0.0.1:${port}`, o.appdir, {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
		});
		for (let i = 0; ; i++) {
			if (child.exitCode !== null || i > 1200) throw new Error(`The engine did not start: see ${o.log}`);
			try {
				if ((await fetch(`${e.url}/health`)).ok) break;
			} catch {
				// starting
			}
			await sleep(100);
		}
		return e;
	}

	async api<T>(method: string, path: string, body?: unknown): Promise<T> {
		const r = await fetch(`${this.url}${path}`, {
			method,
			headers: this.headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await r.text();
		if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 600)}`);
		return JSON.parse(text) as T;
	}

	async download(path: string): Promise<Buffer> {
		const r = await fetch(`${this.url}${path}`, { headers: this.headers });
		if (!r.ok) throw new Error(`GET ${path}: ${r.status}`);
		return Buffer.from(await r.arrayBuffer());
	}

	/** Submits jobs and waits for them; past `limitMs` they are cancelled and the outcome says so. */
	async run(submit: () => Promise<EngineJob | EngineJob[]>, limitMs: number): Promise<JobOutcome[]> {
		const t0 = performance.now();
		const jobs = [await submit()].flat();
		return Promise.all(
			jobs.map(async (first) => {
				let job = first;
				let timedOut = false;
				while (!TERMINAL.has(job.state)) {
					if (!timedOut && performance.now() - t0 > limitMs) {
						timedOut = true;
						await this.api('POST', `/api/jobs/${job.id}/cancel`);
					}
					await sleep(performance.now() - t0 < 5_000 ? 20 : 100);
					job = await this.api<EngineJob>('GET', `/api/jobs/${job.id}`);
				}
				return { job, wallMs: performance.now() - t0, timedOut };
			}),
		);
	}

	async stop(): Promise<void> {
		if (this.child.exitCode !== null) return;
		const gone = new Promise((r) => this.child.once('exit', r));
		this.child.kill('SIGTERM');
		await Promise.race([gone, sleep(10_000)]);
		if (this.child.exitCode === null) this.child.kill('SIGKILL');
	}
}

export type MachineUse = {
	/** Highest sum over the engine's process tree: resident memory, and its private part (no shared or file pages). */
	peakRssMB: number;
	peakPrivateMB: number;
	processes: number;
	/** CPU time of the tree over the wall time (cores busy); short-lived processes between two samples are missed. */
	cpuCores: number;
	/** `nvidia-smi`, the whole machine: [mean, max] percent, and memory in use at most (MB). Null without a GPU. */
	gpu: { util: [number, number]; nvenc: [number, number]; nvdec: [number, number]; memoryMB: number } | null;
};

/** Samples a process tree (Linux /proc) and the GPU until `stop()`. */
export function watchMachine(pid: number): { stop(): MachineUse } {
	const linux = existsSync('/proc/self/status');
	const cpu = new Map<number, number>();
	const base = new Map<number, number>();
	let peakRss = 0;
	let peakPrivate = 0;
	let processes = 0;
	const t0 = performance.now();
	const sample = (first = false) => {
		const parent = new Map<number, number>();
		const ticks = new Map<number, number>();
		for (const name of readdirSync('/proc')) {
			const p = Number(name);
			if (!p) continue;
			try {
				const stat = readFileSync(`/proc/${p}/stat`, 'utf8');
				const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
				parent.set(p, Number(f[1]));
				ticks.set(p, Number(f[11]) + Number(f[12]));
			} catch {
				// it ended
			}
		}
		const inTree = (p: number): boolean => {
			for (let q: number | undefined = p, i = 0; q && i < 64; q = parent.get(q), i++)
				if (q === pid) return true;
			return false;
		};
		let rss = 0;
		let priv = 0;
		let n = 0;
		for (const p of parent.keys()) {
			if (!inTree(p)) continue;
			n++;
			const t = ticks.get(p)!;
			if (!base.has(p)) base.set(p, first ? t : 0);
			cpu.set(p, t);
			try {
				const s = readFileSync(`/proc/${p}/status`, 'utf8');
				rss += Number(/VmRSS:\s+(\d+)/.exec(s)?.[1] ?? 0);
				priv += Number(/RssAnon:\s+(\d+)/.exec(s)?.[1] ?? 0);
			} catch {
				// it ended
			}
		}
		peakRss = Math.max(peakRss, rss);
		peakPrivate = Math.max(peakPrivate, priv);
		processes = Math.max(processes, n);
	};
	if (linux) sample(true);
	const timer = linux ? setInterval(() => sample(), 250) : null;
	const rows: number[][] = [];
	const smi = spawn(
		'nvidia-smi',
		// biome-ignore format: one argument list
		['--query-gpu=utilization.gpu,utilization.encoder,utilization.decoder,memory.used', '--format=csv,noheader,nounits', '-lms', '250'],
		{ stdio: ['ignore', 'pipe', 'ignore'] },
	);
	smi.on('error', () => undefined);
	smi.stdout.on('data', (d: Buffer) => {
		for (const line of d.toString().split('\n')) {
			const v = line.split(',').map(Number);
			if (v.length === 4 && v.every(Number.isFinite)) rows.push(v);
		}
	});
	return {
		stop() {
			if (timer) clearInterval(timer);
			if (linux) sample();
			smi.kill();
			let used = 0;
			for (const [p, t] of cpu) used += t - base.get(p)!;
			const col = (i: number): [number, number] => {
				const v = rows.map((r) => r[i]!);
				return [Math.round(v.reduce((s, x) => s + x, 0) / v.length), Math.max(...v)];
			};
			return {
				peakRssMB: Math.round(peakRss / 1024),
				peakPrivateMB: Math.round(peakPrivate / 1024),
				processes,
				cpuCores: Math.round((used * 10 * 100) / Math.max(1, performance.now() - t0)) / 100,
				gpu: rows.length
					? { util: col(0), nvenc: col(1), nvdec: col(2), memoryMB: Math.max(...rows.map((r) => r[3]!)) }
					: null,
			};
		},
	};
}

/** Load averages (1, 5, 15 min). */
export const loadNow = () =>
	existsSync('/proc/loadavg')
		? readFileSync('/proc/loadavg', 'utf8').trim().split(' ').slice(0, 3).join(' ')
		: '';
