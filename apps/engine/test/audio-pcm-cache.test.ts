// Decoded audio on disk: made when a file is imported, used by the first render instead of a decoder, and made again when
// a file of it is damaged.
import { readdirSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { hasSoxr } from '../src/audio/decode.ts';
import { renderPass1 } from '../src/audio/mixdown.ts';
import { pcmSource, readMono } from '../src/audio/source-pcm.ts';
import { audioWorld } from '../src/sound-design/bed.ts';
import { coreServices } from '../src/tools/services.ts';
import {
	closeApps,
	DocBuilder,
	ensureFixtures,
	fixture,
	makeApp,
	register,
	type TestApp,
} from './helpers.ts';

let app: TestApp;
beforeAll(async () => {
	ensureFixtures();
	app = await makeApp();
});
afterAll(closeApps);

it('an imported file is decoded once, for good', async () => {
	const core = coreServices(app);
	const media = await register(app, fixture('clip-a.mp4'));
	await Promise.all(core.queue.list({ active: true }).map((j) => core.queue.wait(j.id)));
	const dir = join(core.config.paths.cacheDir, 'audio-pcm');
	const [key] = readdirSync(dir);
	expect(readdirSync(join(dir, key!))).toEqual(['0.f32']);

	const b = new DocBuilder();
	const mediaId = b.addMedia(media);
	b.tx([{ type: 'clip.place', source: { mediaId }, at: 0, tracks: { audio: 'A1' } }]);
	const world = await audioWorld(b.doc, b.seqId, core.registry);
	const run = vi.spyOn(core.ffmpeg, 'run');
	const spawn = vi.spyOn(core.ffmpeg, 'spawnRaw');
	const decodes = () =>
		[...run.mock.calls, ...spawn.mock.calls].filter(([args]) => args.includes('f32le')).length;
	const mix = await renderPass1({
		ff: core.ffmpeg,
		snapshot: world.snapshot,
		media: world.media,
		range: { start: 0, end: 60 },
		scratchDir: dir,
		measureOnly: true,
	});
	expect(mix.loudness.integrated).toBeGreaterThan(-40);
	expect(decodes()).toBe(0);

	const m = world.media(mediaId)!;
	const source = pcmSource(m, m.streams[0]!, 48_000, await hasSoxr(core.ffmpeg))!;
	const good = await readMono(core.ffmpeg, source, 1000, 5000);
	truncateSync(join(dir, key!, '0.f32'), 4000);
	expect(await readMono(core.ffmpeg, source, 1000, 5000)).toEqual(good);
	expect(decodes()).toBe(1);
});
