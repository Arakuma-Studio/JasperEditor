// A clip cut from the middle of a compressed file plays, from its first sample, what a decode of the whole file gives
// there. A decoder started at the cut has no previous frame to overlap with: its first 25–50 ms were silent or wrong.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { hasSoxr, resamplerArgs } from '../src/audio/decode.ts';
import { renderPass1 } from '../src/audio/mixdown.ts';
import { audioWorld } from '../src/sound-design/bed.ts';
import { coreServices } from '../src/tools/services.ts';
import { TEST_FFMPEG } from './fixtures.ts';
import { closeApps, DocBuilder, makeApp, register, tempAppdir } from './helpers.ts';

const SR = 48_000;
let app: FastifyInstance;
beforeAll(async () => {
	app = await makeApp();
});
afterAll(closeApps);

const ffmpeg = (args: string[]) => {
	const r = spawnSync(TEST_FFMPEG, ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
	expect(r.status, r.stderr.toString()).toBe(0);
	return r.stdout;
};

// (shared: the decoded source, whose chunks join at 30 s; else a decoder of each clip, as for unknown containers)
it.each([
	['mp3', 'shared'],
	['m4a', 'shared'],
	['mp3', 'own'],
])('clips cut from a 44.1 kHz %s match the whole decode (%s decoder)', async (ext, decoder) => {
	const dir = tempAppdir('jasper-clip-head-');
	const file = join(dir, `chirp.${ext}`);
	ffmpeg([
		'-f',
		'lavfi',
		'-i',
		'aevalsrc=0.4*sin(2*PI*(300+20*t)*t)|0.4*sin(2*PI*(500+10*t)*t):s=44100:d=33',
		'-b:a',
		'192k',
		file,
	]);
	const ff = coreServices(app).ffmpeg;
	const whole = ffmpeg([
		'-i',
		file,
		'-af',
		`aresample=${SR}:${resamplerArgs(await hasSoxr(ff))}`,
		'-f',
		'f32le',
		'pipe:1',
	]);
	const b = new DocBuilder();
	const mediaId = b.addMedia(await register(app, file));
	// 30 fps: content 5.4 s, then a clip over the chunk edge
	const cuts = [5.4, 29.2];
	cuts.forEach((from, i) => {
		b.tx([
			{
				type: 'clip.place',
				source: { mediaId },
				sourceRange: { in: { seconds: from }, out: { seconds: from + 2 } },
				at: i * 60,
				tracks: { audio: 'A1' },
			},
		]);
	});
	const world = await audioWorld(b.doc, b.seqId, coreServices(app).registry);
	const got = new Float32Array(4 * SR);
	let at = 0;
	await renderPass1({
		ff,
		snapshot: world.snapshot,
		media: (id) => {
			const m = world.media(id);
			return m && decoder === 'own' ? { path: m.path, streams: m.streams } : m;
		},
		range: { start: 0, end: 120 },
		outputLayout: 'stereo',
		scratchDir: dir,
		withoutLoudness: true,
		measureOnly: true,
		onBlock: (planar, n) => {
			got.set(planar[0]!.subarray(0, n), at);
			at += n;
		},
	});
	cuts.forEach((from, i) => {
		let worst = 0;
		for (let k = 0; k < 2 * SR; k++)
			worst = Math.max(
				worst,
				Math.abs(got[i * 2 * SR + k]! - whole.readFloatLE((Math.round(from * SR) + k) * 8)),
			);
		expect(worst, `clip from ${from} s`).toBeLessThan(1e-4);
	});
});
