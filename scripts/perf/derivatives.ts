// Time to make every automatic derivative (probe, keyframes, poster, peaks, sprite, proxies) of a set of media, through
// the engine's own services and job queue on a scratch folder that is removed at the end:
//
//   node --import tsx scripts/perf/derivatives.ts --list files.txt [--limit 40] [--export] [--keep dir]
//
// `files.txt`: one absolute media path per line (read only). `--export` holds every CPU slot with a stand-in export
// until the last probe is done, as when media are imported while one runs. `--keep` leaves the scratch folder there.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineJob } from '@jasper/api';
import { createServer, engineConfig, prepareAppdir } from '../../apps/engine/src/index.ts';
import { coreServices } from '../../apps/engine/src/tools/services.ts';

const flag = (name: string): string | undefined => {
	const i = process.argv.indexOf(`--${name}`);
	return i < 0 ? undefined : (process.argv[i + 1] ?? '');
};
const files = readFileSync(flag('list') ?? '', 'utf8')
	.split('\n')
	.filter(Boolean)
	.slice(0, Number(flag('limit') ?? 1e9));
const appdir = flag('keep') ?? mkdtempSync(join(tmpdir(), 'jasper-derivatives-'));
prepareAppdir(appdir);
const app = await createServer(
	engineConfig({ appdir, port: 1, dev: true, token: null, editorKey: null, webDir: null, env: {} }),
	{ env: { PATH: process.env.PATH } },
);
await app.ready();
const { queue, media } = coreServices(app);

const seconds = (a: string | undefined, b: string | undefined) =>
	(Date.parse(b ?? '') - Date.parse(a ?? '')) / 1000;
const settle = async (kinds: (j: EngineJob) => boolean) => {
	for (;;) {
		const open = queue.list({ active: true }).filter((j) => j.kind !== 'export' && kinds(j));
		if (!open.length) return;
		await Promise.all(open.map((j) => queue.wait(j.id)));
	}
};
/** CPU seconds of this process and of every ended child (Linux: 1/100 s ticks). */
const cpu = () => {
	const t = readFileSync('/proc/self/stat', 'utf8').split(') ')[1]!.split(' ').map(Number);
	return { engine: (t[11]! + t[12]!) / 100, tools: (t[13]! + t[14]!) / 100 };
};
// a new appdir indexes the bundled sounds: before the measurement, not during it
queue.submit({
	kind: 'sound-index',
	title: 'sounds',
	priority: 'background',
	cpuSlots: 1,
	dedupeKey: 'sound-index',
	input: {},
});
await settle(() => true);
const before = new Set(queue.list().map((j) => j.id));
const cpu0 = cpu();
let release = () => {};
if (process.argv.includes('--export')) {
	queue.registerRunner('export', () => new Promise<void>((res) => (release = res)));
	queue.submit({ kind: 'export', title: 'export', priority: 'user', cpuSlots: queue.totalSlots });
}
const t0 = performance.now();
const failed: string[] = [];
await Promise.all(
	files.map((f) => media.registerPath(f).catch((e: Error) => failed.push(`${f}: ${e.message}`))),
);
const probed = performance.now();
if (process.argv.includes('--export')) {
	await settle((j) => j.priority === 'interactive');
	console.log(`interactive work done during the export: ${((performance.now() - t0) / 1000).toFixed(2)} s`);
	await Promise.race([settle(() => true), new Promise((r) => setTimeout(r, 60_000))]);
	const left = queue.list({ active: true }).filter((j) => j.kind !== 'export');
	console.log(`not finished 60 s into the export: ${left.length} jobs`);
	release();
}
await settle(() => true);
const wall = (performance.now() - t0) / 1000;
const byKind = new Map<string, number[]>();
for (const j of queue.list()) {
	if (j.kind === 'export' || before.has(j.id)) continue;
	if (j.state !== 'succeeded') failed.push(`${j.title}: ${j.error?.message}`);
	byKind.set(j.kind, [...(byKind.get(j.kind) ?? []), seconds(j.startedAt, j.finishedAt)]);
}
console.log(
	`${files.length} files: ${wall.toFixed(2)} s in all, probed after ${((probed - t0) / 1000).toFixed(2)} s`,
);
for (const [kind, s] of byKind) {
	s.sort((a, b) => a - b);
	const sum = s.reduce((a, b) => a + b, 0);
	console.log(
		`${kind.padEnd(15)} n ${String(s.length).padStart(4)}  sum ${sum.toFixed(2).padStart(8)} s  median ${s[s.length >> 1]!.toFixed(3)} s  max ${s.at(-1)!.toFixed(2)} s`,
	);
}
const cpu1 = cpu();
console.log(
	`CPU: engine ${(cpu1.engine - cpu0.engine).toFixed(1)} s, tools ${(cpu1.tools - cpu0.tools).toFixed(1)} s`,
);
for (const f of failed.slice(0, 10)) console.log(`failed: ${f}`);
await app.close();
if (!flag('keep')) rmSync(appdir, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
