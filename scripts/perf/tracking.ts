// Time of the tracking jobs (planar, point, mask, warp analysis, camera, scenes, reframe) through the engine's own
// services, on a scratch folder that is removed at the end, and the results for a comparison:
//
//   node --import tsx scripts/perf/tracking.ts [--media clip.mp4 [--frames 600] [--quad x,y,…]] [--only planar,warp] [--out dir]
//   node --import tsx scripts/perf/tracking.ts --compare dirA dirB
//
// Without `--media` the cases run on the fixtures (`pnpm fixtures`), whose motion is known: their error is printed.
// `JASPER_TRACK=off` measures the OpenCV.js path.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const flag = (name: string): string | undefined => {
	const i = process.argv.indexOf(`--${name}`);
	return i < 0 ? undefined : (process.argv[i + 1] ?? '');
};
type Result = Record<string, unknown> & { data?: number[]; frames?: number[]; points?: number[] };
const numbersOf = (r: Result) => (r.data ?? r.frames ?? r.points ?? r.scores ?? []) as number[];

const cmp = process.argv.indexOf('--compare');
if (cmp > 0) {
	const [a, b] = [process.argv[cmp + 1]!, process.argv[cmp + 2]!];
	const names = JSON.parse(readFileSync(join(a, 'cases.json'), 'utf8')) as string[];
	for (const n of names) {
		const [x, y] = [a, b].map((d) => JSON.parse(readFileSync(join(d, `${n}.json`), 'utf8')) as Result);
		const [u, v] = [numbersOf(x!), numbersOf(y!)];
		const d = u.map((k, i) => Math.abs(k - v[i]!)).sort((p, q) => p - q);
		const at = (q: number) => (d[Math.min(d.length - 1, Math.floor(q * d.length))] ?? 0).toFixed(4);
		const lost = [x, y].map((r) => (r!.lost as number[] | undefined)?.length ?? '-');
		console.log(
			`${n.padEnd(18)} values ${u.length}/${v.length}  difference median ${at(0.5)}  99 % ${at(0.99)}  max ${at(1)}  lost ${lost.join('/')}`,
		);
	}
	process.exit(0);
}

const root = flag('root') ?? join(import.meta.dirname, '..', '..');
const { createServer, engineConfig, prepareAppdir } = await import(join(root, 'apps/engine/src/index.ts'));
const { coreServices } = await import(join(root, 'apps/engine/src/tools/services.ts'));
const appdir = mkdtempSync(join(tmpdir(), 'jasper-tracking-'));
prepareAppdir(appdir);
const app = await createServer(
	engineConfig({ appdir, port: 1, dev: true, token: null, editorKey: null, webDir: null, env: {} }),
	{ env: { PATH: process.env.PATH } },
);
await app.ready();
const { queue, media } = coreServices(app);
const headers = { host: '127.0.0.1:1' };

const fixtures = join(import.meta.dirname, '..', '..', 'fixtures', 'media');
const truth = (name: string) => JSON.parse(readFileSync(join(fixtures, `${name}.json`), 'utf8'));
type Case = {
	name: string;
	file: string;
	url: string;
	body: (key: string) => object;
	error?: (r: Result) => number;
};
const cases: Case[] = [];
const track = (name: string, file: string, body: object, error?: Case['error']) =>
	cases.push({
		name,
		file,
		url: '/api/tracking/track',
		body: (mediaKey) => ({ mediaKey, direction: 'both', quality: 'balanced', ...body }),
		...(error ? { error } : {}),
	});
const rms = (r: Result, want: number[], skip = new Set<number>()) => {
	const stride = want.length / (r.data!.length / (r.stride as number)) || 1;
	let s = 0;
	let n = 0;
	for (let i = 0; i < want.length; i++) {
		if (skip.has(Math.floor(i / stride))) continue;
		s += (r.data![i]! - want[i]!) ** 2;
		n++;
	}
	return Math.sqrt((2 * s) / n);
};
const real = flag('media');
if (!real) {
	for (const [name, quality] of [
		['plate-planar', 'balanced'],
		['plate-planar-hard', 'best'],
	] as const) {
		const t = truth(name);
		track(
			name.replace('plate-', ''),
			join(fixtures, `${name}.mp4`),
			{
				kind: 'planar',
				quality,
				reference: { frame: t.reference.frame, corners: t.reference.corners },
				range: { startFrame: 0, endFrame: t.frames },
			},
			(r) => rms(r, t.corners.flat(2), new Set(t.occluded ?? [])),
		);
	}
	const p = truth('plate-point');
	track(
		'point',
		join(fixtures, 'plate-point.mp4'),
		{ kind: 'point', reference: p.reference, range: { startFrame: 0, endFrame: p.frames } },
		(r) => rms(r, p.points.flat()),
	);
}
const file = real ?? join(fixtures, 'shaky.mp4');
const frames = Number(flag('frames') ?? (real ? 600 : 90));
const at = (flag('quad') ?? '700,300,1220,300,1220,780,700,780').split(',').map(Number);
const quad = [0, 2, 4, 6].map((i) => [at[i], at[i + 1]]);
const range = { startFrame: 0, endFrame: frames };
if (real) {
	track('planar-real', file, {
		kind: 'planar',
		reference: { frame: 0, corners: quad },
		range,
		direction: 'forward',
	});
	track('planar-both', file, { kind: 'planar', reference: { frame: frames >> 1, corners: quad }, range });
	track('point-real', file, {
		kind: 'point',
		reference: { frame: 0, point: [960, 540] },
		range,
		direction: 'forward',
	});
}
for (const maskMethod of ['position-scale-rotation', 'perspective'])
	track(`mask-${maskMethod.slice(0, 11)}`, file, {
		kind: 'mask',
		quality: 'best',
		reference: { frame: 0, polygon: quad },
		range,
		direction: 'forward',
		options: { maskMethod },
	});
for (const detailed of [false, true])
	cases.push({
		name: detailed ? 'warp-detailed' : 'warp',
		file,
		url: '/api/warp-analysis',
		body: (mediaKey) => ({ mediaKey, startFrame: 0, frameCount: frames, detailed }),
	});
cases.push({
	name: 'camera',
	file: real ?? join(fixtures, 'camtrack-dolly.mp4'),
	url: '/api/camtrack/solve',
	body: (mediaKey) => ({
		mediaKey,
		span: [0, Math.min(real ? 299 : 59, frames - 1)],
		settings: { shot: 'fixed', hfov: 40, method: 'auto', detailed: false, lensDistortion: false },
	}),
});
cases.push({
	name: 'scenes',
	file,
	url: '/api/scenes/detect',
	body: (mediaKey) => ({ mediaKey, startSec: 0, endSec: frames / 60, sensitivity: 50, minShotFrames: 5 }),
});
cases.push({
	name: 'reframe',
	file,
	url: '/api/reframe',
	body: (mediaKey) => ({ mediaKey, startFrame: 0, frameCount: frames, faces: false }),
});

const only = flag('only')?.split(',');
const out = flag('out');
if (out) mkdirSync(out, { recursive: true });
const ran: string[] = [];
const keys = new Map<string, string>();
for (const c of cases) {
	if (only && !only.some((o) => c.name.startsWith(o))) continue;
	if (!keys.has(c.file)) {
		const r = (await media.registerPath(c.file)) as { mediaKey?: string; record?: { mediaKey: string } };
		keys.set(c.file, (r.mediaKey ?? r.record?.mediaKey)!);
		for (;;) {
			const open = queue.list({ active: true }).filter((j: { kind: string }) => j.kind !== 'sound-index');
			if (!open.length) break;
			await Promise.all(open.map((j: { id: string }) => queue.wait(j.id)));
		}
	}
	let late = 0;
	let tick = performance.now();
	const beat = setInterval(() => {
		const now = performance.now();
		late = Math.max(late, now - tick - 20);
		tick = now;
	}, 20);
	const t0 = performance.now();
	const res = await app.inject({ method: 'POST', url: c.url, headers, payload: c.body(keys.get(c.file)!) });
	if (res.statusCode !== 202) {
		console.log(`${c.name}: ${res.statusCode} ${res.body.slice(0, 300)}`);
		clearInterval(beat);
		continue;
	}
	const job = await queue.wait(res.json().id);
	const s = (performance.now() - t0) / 1000;
	clearInterval(beat);
	if (job.state !== 'succeeded') {
		console.log(`${c.name}: ${job.state} ${job.error?.message}`);
		continue;
	}
	const r = job.result as Result;
	const n = (r.confidence as number[] | undefined)?.length ?? frames;
	console.log(
		`${c.name.padEnd(18)} ${s.toFixed(3).padStart(8)} s  ${(n / s).toFixed(0).padStart(5)} frames/s  event loop held ≤ ${late.toFixed(0)} ms` +
			`${c.error ? `  error ${c.error(r).toFixed(3)} px RMS` : ''}${r.lost ? `  lost ${(r.lost as number[]).length}` : ''}`,
	);
	ran.push(c.name);
	if (out) writeFileSync(join(out, `${c.name}.json`), JSON.stringify(r));
}
if (out) writeFileSync(join(out, 'cases.json'), JSON.stringify(ran));
await app.close();
rmSync(appdir, { recursive: true, force: true });
process.exit(0);
