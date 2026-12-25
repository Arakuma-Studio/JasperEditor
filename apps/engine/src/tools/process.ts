// Child process spawning for native tools (S04:ENG-002, SC-004): argument arrays only (never a shell),
// each child leads its own process group so cancellation can terminate the whole tree (S04:JB-020):
// SIGTERM to the group, then SIGKILL after a grace period.
import { type ChildProcess, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setPriority } from 'node:os';
import { ToolLauncher } from './launcher.ts';

const KILL_GRACE_MS = 3000;
/** How long after SIGKILL a process may take to end before nobody waits for it (one stuck in a driver call never does). */
const KILLED_EXIT_MS = 2000;
/**
 * spec 13 AS-074: Linux OOM-killer preference of tool processes (−1000…1000; the engine keeps its own, normally 0).
 * When memory runs out, a composite or decoder is killed — the job fails with that error — rather than the engine
 * (textperf: the engine process itself was the victim of a 240-layer composite). Raising it needs no privilege.
 */
export const TOOL_OOM_SCORE_ADJ = 900;

/** Makes a child (and the processes it starts) the preferred OOM victim over the engine; best effort, Linux only. */
export function preferOomKill(pid: number | undefined): void {
	if (pid === undefined || process.platform !== 'linux') return;
	try {
		writeFileSync(`/proc/${pid}/oom_score_adj`, String(TOOL_OOM_SCORE_ADJ));
	} catch {
		// gone already, or /proc unavailable
	}
}

/** Signals a whole process group (POSIX), falling back to the single child. */
function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
	if (child.pid === undefined) {
		child.kill(signal);
		return;
	}
	try {
		if (process.platform !== 'win32') process.kill(-child.pid, signal);
		else child.kill(signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			// already gone
		}
	}
}

/**
 * Graceful then forced termination of a child's process tree; resolves when the child has exited, or shortly after
 * SIGKILL when even that does not end it.
 */
export function terminateTree(child: ChildProcess, graceMs = KILL_GRACE_MS): Promise<void> {
	return new Promise((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			// The leader is gone; make sure no grandchildren linger in its group.
			signalTree(child, 'SIGKILL');
			resolve();
			return;
		}
		let force = setTimeout(() => {
			signalTree(child, 'SIGKILL');
			force = setTimeout(resolve, KILLED_EXIT_MS);
		}, graceMs);
		child.once('exit', () => {
			clearTimeout(force);
			signalTree(child, 'SIGKILL');
			resolve();
		});
		signalTree(child, 'SIGTERM');
	});
}

export type SpawnOptions = {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	/** stdin mode; default 'ignore'. */
	stdin?: 'ignore' | 'pipe';
	/** Lower OS priority (background lane, S04:JB-013). */
	nice?: number;
	/** Called with every spawned child (job contexts track them for cancellation). */
	onSpawn?(child: ChildProcess): void;
	/** Extra pipes into the child as fds 3, 4, … (`child.stdio[3…]`; ffmpeg reads them as `pipe:3`…). */
	pipes?: number;
};

let launcher: ToolLauncher | null = null;

/** From now on tools whose output is text are started by a small process (launcher.ts); call it while the engine is small. */
export function startToolLauncher(env: NodeJS.ProcessEnv): () => void {
	const started = ToolLauncher.start(env);
	launcher = started;
	return () => {
		if (launcher === started) launcher = null;
		started?.stop();
	};
}

/**
 * Spawns `bin args` in its own process group. When `signal` aborts, the tree gets SIGTERM, then
 * SIGKILL after 3 s.
 */
export function spawnTool(bin: string, args: readonly string[], opts: SpawnOptions = {}): ChildProcess {
	return adopt(
		spawn(bin, [...args], {
			cwd: opts.cwd,
			env: opts.env ?? process.env,
			stdio: [opts.stdin ?? 'ignore', 'pipe', 'pipe', ...Array<'pipe'>(opts.pipes ?? 0).fill('pipe')],
			detached: process.platform !== 'win32',
			windowsHide: true,
		}),
		opts,
	);
}

/** `spawnTool` for a tool that writes little: its output comes through the launcher, and its pid with `spawn`. */
export function launchTool(bin: string, args: readonly string[], opts: SpawnOptions = {}): ChildProcess {
	const child =
		(opts.stdin ?? 'ignore') === 'ignore' && !opts.pipes
			? launcher?.launch({ bin, args, cwd: opts.cwd, env: opts.env ?? process.env })
			: null;
	return child ? adopt(child, opts) : spawnTool(bin, args, opts);
}

function adopt(child: ChildProcess, opts: SpawnOptions): ChildProcess {
	const started = () => {
		preferOomKill(child.pid);
		if (opts.nice && child.pid !== undefined) {
			try {
				// os.setPriority is per-process; the group's children inherit the niceness.
				setPriority(child.pid, opts.nice);
			} catch {
				// not permitted: ignore
			}
		}
	};
	if (child.pid === undefined) child.once('spawn', started);
	else started();
	opts.onSpawn?.(child);
	if (opts.signal) {
		const onAbort = () => void terminateTree(child);
		if (opts.signal.aborted) onAbort();
		else {
			opts.signal.addEventListener('abort', onAbort, { once: true });
			child.once('exit', () => opts.signal?.removeEventListener('abort', onAbort));
		}
	}
	return child;
}

export class ToolError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly detail?: { exitCode?: number | null; stderr?: string },
	) {
		super(message);
		this.name = 'ToolError';
	}
}

/** Runs a tool to completion, collecting stdout (as a string) and the last 64 KB of stderr. */
export function runTool(
	bin: string,
	args: readonly string[],
	opts: SpawnOptions & { maxStdout?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		let child: ChildProcess;
		try {
			child = launchTool(bin, args, opts);
		} catch (e) {
			reject(new ToolError('BINARY_MISSING', `Cannot start ${bin}: ${(e as Error).message}`));
			return;
		}
		const max = opts.maxStdout ?? 64 * 1024 * 1024;
		const out: Buffer[] = [];
		let outLen = 0;
		let stderr = '';
		child.stdout!.on('data', (c: Buffer) => {
			outLen += c.length;
			if (outLen <= max) out.push(c);
		});
		child.stderr!.setEncoding('utf8').on('data', (c: string) => {
			stderr = (stderr + c).slice(-64_000);
		});
		child.on('error', (e: NodeJS.ErrnoException) =>
			reject(
				new ToolError(e.code === 'ENOENT' ? 'BINARY_MISSING' : 'INTERNAL', `Cannot run ${bin}: ${e.message}`),
			),
		);
		child.on('close', (code, sig) => {
			if (opts.signal?.aborted) {
				reject(new ToolError('JOB_CANCELLED', `${bin} cancelled`, { exitCode: code, stderr }));
			} else if (code === 0) resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr });
			else
				reject(
					new ToolError('TOOL_FAILED', `${bin} exited ${code ?? sig}: ${stderr.trim().slice(-800)}`, {
						exitCode: code,
						stderr,
					}),
				);
		});
	});
}
