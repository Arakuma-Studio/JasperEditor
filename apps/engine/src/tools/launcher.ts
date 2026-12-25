// Starts tools from a small process of their own. Node starts a process with fork(), which copies the engine's page
// tables while the whole event loop waits: 1 ms in a small process, 80 ms with 1.2 GB resident, up to 300 ms with the
// processors busy (measured on a 5900X). Opening a project of 255 media files kept the engine from answering for 18 s.
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { nodeExecPath } from './node-runtime.ts';

export type Launch = { bin: string; args: readonly string[]; cwd?: string; env: NodeJS.ProcessEnv };

type FromHelper = { id: number } & (
	| { t: 'spawn'; pid: number }
	| { t: 'out' | 'err'; data: Uint8Array }
	| { t: 'error'; message: string; code?: string }
	| { t: 'exit' | 'close'; code: number | null; signal: NodeJS.Signals | null }
);

/** Every tool leads a process group; they are killed when the engine goes away. */
const HELPER = `
const { spawn } = require('node:child_process');
const kids = new Map();
const kill = (c, s) => { try { process.kill(-c.pid, s); } catch { try { c.kill(s); } catch {} } };
const send = (m) => { if (process.connected) process.send(m, () => {}); };
process.on('message', ({ id, launch, kill: signal }) => {
	if (signal) { const c = kids.get(id); if (c && c.pid) kill(c, signal); return; }
	let c;
	try {
		c = spawn(launch.bin, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
	} catch (e) {
		send({ id, t: 'error', message: e.message, code: e.code });
		send({ id, t: 'close', code: null, signal: null });
		return;
	}
	kids.set(id, c);
	c.on('spawn', () => send({ id, t: 'spawn', pid: c.pid }));
	c.stdout.on('data', (data) => send({ id, t: 'out', data }));
	c.stderr.on('data', (data) => send({ id, t: 'err', data }));
	c.on('error', (e) => send({ id, t: 'error', message: e.message, code: e.code }));
	c.on('exit', (code, signal) => send({ id, t: 'exit', code, signal }));
	c.on('close', (code, signal) => { kids.delete(id); send({ id, t: 'close', code, signal }); });
});
process.on('disconnect', () => { for (const c of kids.values()) if (c.pid) kill(c, 'SIGKILL'); process.exit(0); });
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => {});
`;

/** The part of a ChildProcess the engine uses, for a tool the helper runs. `pid` is known from `spawn` on. */
class LaunchedChild extends EventEmitter {
	pid: number | undefined;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	readonly stdin = null;
	readonly stdout = new Readable({ read() {} });
	readonly stderr = new Readable({ read() {} });
	readonly stdio = [null, this.stdout, this.stderr];

	constructor(private readonly signal: (s: NodeJS.Signals) => void) {
		super();
	}

	/** Signals the tool's whole process group. */
	kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
		this.signal(signal);
		return true;
	}

	receive(m: FromHelper): void {
		switch (m.t) {
			case 'spawn':
				this.pid = m.pid;
				this.emit('spawn');
				return;
			case 'out':
				this.stdout.push(m.data);
				return;
			case 'err':
				this.stderr.push(m.data);
				return;
			case 'error':
				if (this.listenerCount('error'))
					this.emit('error', Object.assign(new Error(m.message), { code: m.code }));
				return;
			case 'exit':
				this.exitCode = m.code;
				this.signalCode = m.signal;
				this.emit('exit', m.code, m.signal);
				return;
			case 'close': {
				const streams = [this.stdout, this.stderr];
				for (const s of streams) {
					s.push(null);
					if (s.readableFlowing === null) s.resume();
				}
				void Promise.allSettled(streams.map((s) => finished(s))).then(() =>
					this.emit('close', m.code, m.signal),
				);
			}
		}
	}
}

export class ToolLauncher {
	private readonly live = new Map<number, LaunchedChild>();
	private next = 0;
	private up = true;

	private constructor(private readonly helper: ChildProcess) {
		helper.on('message', (m: FromHelper) => {
			const child = this.live.get(m.id);
			if (m.t === 'close') this.live.delete(m.id);
			// (a tool under way keeps this process running, as its own child would)
			if (this.live.size === 0) helper.channel?.unref();
			child?.receive(m);
		});
		const down = () => {
			if (!this.up) return;
			this.up = false;
			// (a tool it had started may go on without anybody to report to)
			for (const [id, child] of this.live) {
				if (child.pid !== undefined && child.exitCode === null && child.signalCode === null)
					try {
						process.kill(-child.pid, 'SIGKILL');
					} catch {
						// gone
					}
				child.receive({ id, t: 'error', message: 'the process that starts the tools ended' });
				if (child.exitCode === null && child.signalCode === null)
					child.receive({ id, t: 'exit', code: null, signal: 'SIGKILL' });
				child.receive({ id, t: 'close', code: null, signal: 'SIGKILL' });
			}
			this.live.clear();
		};
		helper.on('error', down);
		helper.on('exit', down);
		helper.on('disconnect', down);
		helper.unref();
		helper.channel?.unref();
	}

	/** `env`: without the engine's secrets. Not on Windows, whose processes start without a copy of the parent. */
	static start(env: NodeJS.ProcessEnv): ToolLauncher | null {
		if (process.platform === 'win32') return null;
		return new ToolLauncher(
			spawn(nodeExecPath(), ['-e', HELPER], {
				env,
				stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
				serialization: 'advanced',
			}),
		);
	}

	/** Null when the helper is gone: the caller starts the tool itself. */
	launch(launch: Launch): ChildProcess | null {
		if (!this.up) return null;
		const id = this.next++;
		const child = new LaunchedChild((signal) => {
			if (this.up) this.helper.send({ id, kill: signal });
		});
		this.live.set(id, child);
		this.helper.channel?.ref();
		this.helper.send({ id, launch: { ...launch, args: [...launch.args], env: { ...launch.env } } });
		return child as unknown as ChildProcess;
	}

	stop(): void {
		if (this.helper.connected) this.helper.disconnect();
	}
}
