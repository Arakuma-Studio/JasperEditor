#!/usr/bin/env node
// `pnpm start`: the editor as it is meant to be used: the built web app served by the built engine, on the same
// projects as `pnpm dev` (./.stage). Whatever is older than its sources is built first. Arguments go to the engine
// (`pnpm start --port 48000 --appdir ~/editor`). The engine prints the address that lets a browser in.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', 'dist', 'target', 'test', 'eval', '.vite']);

/** When anything under `path` last changed; folders count, so that a removed file does too. */
export function newest(path) {
	if (!existsSync(path)) return 0;
	const st = statSync(path);
	if (!st.isDirectory()) return st.mtimeMs;
	let t = st.mtimeMs;
	for (const e of readdirSync(path, { withFileTypes: true })) {
		if (SKIP.has(e.name)) continue;
		const p = join(path, e.name);
		t = Math.max(t, e.isDirectory() ? newest(p) : e.isFile() ? statSync(p).mtimeMs : 0);
	}
	return t;
}

export function stale(output, sources, base = root) {
	const file = join(base, output);
	if (!existsSync(file)) return true;
	const built = statSync(file).mtimeMs;
	return sources.some((s) => newest(join(base, s)) > built);
}

const shared = ['packages', 'pnpm-lock.yaml'];
const BUILDS = [
	{ of: 'web', out: 'apps/web/dist/index.html', from: ['apps/web', ...shared], script: 'build' },
	{ of: 'engine', out: 'apps/engine/dist/engine.mjs', from: ['apps/engine', ...shared], script: 'build' },
	{
		of: 'engine',
		out: 'apps/engine/dist/remotion-bundle/index.html',
		from: ['apps/engine/scripts', ...shared],
		script: 'build:remotion',
	},
	{ of: 'mcp', out: 'apps/mcp/dist/jasper.mjs', from: ['apps/mcp', ...shared], script: 'build' },
];

function run(cmd, args) {
	const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
	if (r.status !== 0) process.exit(r.status ?? 1);
}

function main() {
	// Without cargo these say so and go on: the engine takes its other paths. Up to date, they take a moment.
	run('node', ['scripts/native-build.mjs', 'all']);
	for (const b of BUILDS)
		if (stale(b.out, b.from)) {
			console.log(`[start] building ${b.of} (${b.script})`);
			run('pnpm', ['--filter', `@jasper/${b.of}`, b.script]);
		}
	const env = {
		JASPER_APPDIR: join(root, '.stage'),
		JASPER_WEB_DIR: join(root, 'apps/web/dist'),
		...process.env,
	};
	const args = [join(root, 'apps/engine/dist/engine.mjs'), ...process.argv.slice(2)];
	const engine = spawn(process.execPath, args, { cwd: process.env.INIT_CWD ?? root, env, stdio: 'inherit' });
	// The terminal's Ctrl+C reaches the engine too: wait for it to stop.
	for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => s === 'SIGTERM' && engine.kill(s));
	engine.on('exit', (code) => process.exit(code ?? 0));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
