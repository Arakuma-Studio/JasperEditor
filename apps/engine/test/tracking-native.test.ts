// jasper-track (native/track) against the JavaScript trackers it replaces, and against itself with other thread counts.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineJob } from '@jasper/api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { coreServices } from '../src/tools/services.ts';
import { nativeTracker } from '../src/tracking/native.ts';
import { closeApps, ensureFixtures, fixture, JSON_H, makeApp, register, type TestApp } from './helpers.ts';

const bin = await nativeTracker();
type Values = { data?: number[]; scores?: number[]; points?: number[]; frames?: number[]; lost?: number[] };

let app: TestApp;
let dir: string;
beforeAll(async () => {
	ensureFixtures();
	dir = mkdtempSync(join(tmpdir(), 'jasper-track-'));
	app = await makeApp({ totalSlots: 8 });
}, 240_000);
afterAll(async () => {
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
	await closeApps();
});

/** A `jasper-track` that runs every job on `n` threads. */
function withThreads(n: number): string {
	const file = join(dir, `track-${n}`);
	writeFileSync(
		file,
		`#!${process.execPath}
const { spawnSync } = require('node:child_process');
const run = process.argv[2] === 'run';
const input = run ? JSON.stringify({ ...JSON.parse(require('node:fs').readFileSync(0, 'utf8')), threads: ${n} }) : '';
process.exitCode = spawnSync(${JSON.stringify(bin)}, process.argv.slice(2), { input, stdio: ['pipe', 'inherit', 'inherit'] }).status;
`,
	);
	chmodSync(file, 0o755);
	return file;
}

async function run(tracker: string, url: string, payload: object): Promise<Values> {
	vi.stubEnv('JASPER_TRACK', tracker);
	const r = await app.inject({ method: 'POST', url, headers: JSON_H, payload });
	expect(r.statusCode, r.body).toBe(202);
	const job = await coreServices(app).queue.wait((r.json() as EngineJob).id);
	expect(job.state, JSON.stringify(job.error)).toBe('succeeded');
	return job.result as Values;
}

const square = [
	[300, 150],
	[560, 150],
	[560, 360],
	[300, 360],
];
/** `tolerance`: the largest difference from the JavaScript version (px; scores and positions are 0…1). */
const CASES = [
	{
		name: 'planar',
		media: 'plate-planar-hard',
		url: '/api/tracking/track',
		tolerance: 0.02,
		body: () => {
			const t = JSON.parse(readFileSync(fixture('plate-planar-hard.json'), 'utf8'));
			return {
				kind: 'planar',
				quality: 'balanced',
				direction: 'both',
				reference: t.reference,
				range: { startFrame: 0, endFrame: t.frames },
			};
		},
	},
	{
		name: 'mask',
		media: 'shaky',
		url: '/api/tracking/track',
		tolerance: 0.02,
		body: () => ({
			kind: 'mask',
			quality: 'balanced',
			direction: 'forward',
			reference: { frame: 0, polygon: square },
			range: { startFrame: 0, endFrame: 45 },
			options: { maskMethod: 'perspective' },
		}),
	},
	{
		name: 'warp analysis',
		media: 'shaky',
		url: '/api/warp-analysis',
		tolerance: 0.02,
		body: () => ({ startFrame: 0, frameCount: 45, detailed: false }),
	},
	{
		name: 'scene detection',
		media: 'shaky',
		url: '/api/scenes/detect',
		tolerance: 0,
		body: () => ({ startSec: 0, endSec: 1.5, sensitivity: 50, minShotFrames: 5 }),
	},
	{
		name: 'reframe subjects',
		media: 'reframe',
		url: '/api/reframe',
		tolerance: 1e-6,
		body: () => ({ startFrame: 0, frameCount: 45, faces: false }),
	},
];

describe.skipIf(!bin || process.platform === 'win32')('jasper-track', () => {
	for (const c of CASES)
		it(`${c.name}: the JavaScript result, bit for bit the same on 1 and 16 threads`, async () => {
			const { mediaKey } = await register(app, fixture(`${c.media}.mp4`));
			const body = { mediaKey, ...c.body() };
			const [js, one, many] = [
				await run('off', c.url, body),
				await run(withThreads(1), c.url, body),
				await run(withThreads(16), c.url, body),
			].map((r) => ({ values: (r.data ?? r.scores ?? r.points ?? r.frames)!, lost: r.lost }));
			expect(many).toEqual(one);
			expect(one!.lost).toEqual(js!.lost);
			expect(one!.values.length).toBe(js!.values.length);
			const difference = Math.max(...one!.values.map((v, i) => Math.abs(v - js!.values[i]!)));
			expect(difference).toBeLessThanOrEqual(c.tolerance);
		});
});
