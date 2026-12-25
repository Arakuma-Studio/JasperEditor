// Tools started by the launcher process (tools/launcher.ts) behave as those the engine starts itself.
import { type ChildProcess, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTool, startToolLauncher } from '../src/tools/process.ts';

const node = (code: string) => ['-e', code];
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe.skipIf(process.platform === 'win32')('tool launcher', () => {
	let stop: () => void;
	beforeAll(() => {
		stop = startToolLauncher(process.env);
	});
	afterAll(() => stop());

	it('gives the output, the environment and the priority; a failure has its exit code and messages', async () => {
		const big = await runTool(process.execPath, node("process.stdout.write('é'.repeat(3e6))"));
		expect(big.stdout).toBe('é'.repeat(3e6));
		const own = await runTool(
			process.execPath,
			node('setTimeout(() => console.log(process.env.A, process.ppid, os.getPriority()), 100)'),
			{ env: { A: 'b' }, nice: 19 },
		);
		const [a, parent, nice] = own.stdout.trim().split(' ');
		expect([a, nice]).toEqual(['b', '19']);
		expect(Number(parent)).not.toBe(process.pid);
		await expect(
			runTool(process.execPath, node("console.error('why'); process.exit(3)")),
		).rejects.toMatchObject({
			code: 'TOOL_FAILED',
			detail: { exitCode: 3, stderr: 'why\n' },
		});
		await expect(runTool('/no/such/tool', [])).rejects.toMatchObject({ code: 'BINARY_MISSING' });
	});

	it('cancelling ends the tool and what it started, also before it is known to run', async () => {
		const ac = new AbortController();
		let child: ChildProcess | undefined;
		const run = runTool(
			process.execPath,
			node("const c = child_process.spawn('sleep', ['60']); console.log(c.pid); setInterval(() => {}, 1000)"),
			{ signal: ac.signal, onSpawn: (c) => (child = c) },
		);
		const cancelled = expect(run).rejects.toMatchObject({ code: 'JOB_CANCELLED' });
		const [grandchild] = (await once(child!.stdout!, 'data')) as [Buffer];
		ac.abort();
		await cancelled;
		expect(alive(child!.pid!)).toBe(false);
		await expect.poll(() => alive(Number(grandchild.toString()))).toBe(false);
		await expect(runTool('sleep', ['60'], { signal: AbortSignal.abort() })).rejects.toMatchObject({
			code: 'JOB_CANCELLED',
		});
	});

	it('a process that only waits for a tool goes on until it ends', () => {
		const url = new URL('../src/tools/process.ts', import.meta.url).href;
		const code = `const { runTool, startToolLauncher } = await import(${JSON.stringify(url)}); startToolLauncher(process.env); console.log((await runTool(process.execPath, ['-e', 'setTimeout(() => console.log("done"), 300)'])).stdout.trim());`;
		const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code]);
		expect(r.stdout.toString().trim(), r.stderr.toString()).toBe('done');
	});

	it('when the launcher dies its tools fail and later ones are started by the engine', async () => {
		const run = runTool(process.execPath, node('console.log(process.ppid); setInterval(() => {}, 1000)'), {
			onSpawn: (c) => c.stdout!.once('data', (d: Buffer) => process.kill(Number(d.toString()), 'SIGKILL')),
		});
		await expect(run).rejects.toMatchObject({
			message: expect.stringContaining('the process that starts the tools ended'),
		});
		const own = await runTool(process.execPath, node('console.log(process.ppid)'));
		expect(Number(own.stdout)).toBe(process.pid);
	});
});
