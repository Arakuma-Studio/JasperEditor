// Scrubbing copies (docs/wp-notes/preview-engine.md): made for files whose keyframes are far apart, picture by picture
// the file's own times and orientation, and never beyond their part of the cache. The encoder of the test build stands
// in for the graphics card's.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { coreServices } from '../src/tools/services.ts';
import { closeApps, ensureFixtures, fixture, H, JSON_H, makeApp, register, TEST_FFPROBE } from './helpers.ts';

beforeAll(ensureFixtures, 180_000);
afterAll(closeApps);

const probe = (path: string) =>
	JSON.parse(
		String(
			execFileSync(TEST_FFPROBE, [
				...['-v', 'error', '-select_streams', 'v', '-of', 'json'],
				...['-show_entries', 'packet=pts_time,flags:stream=width,height:stream_side_data=rotation', path],
			]),
		),
	) as {
		packets: { pts_time: string; flags: string }[];
		streams: { width: number; height: number; side_data_list?: { rotation: number }[] }[];
	};
const times = (p: ReturnType<typeof probe>) => p.packets.map((x) => Number(x.pts_time)).sort((a, b) => a - b);

it('a copy has the pictures of its file, keyframes close together, and stays within its budget', async () => {
	const app = await makeApp();
	const { encoders, queue } = coreServices(app);
	const select = encoders.select.bind(encoders);
	vi.spyOn(encoders, 'select').mockImplementation((r) => {
		const c = select(r);
		return c && { ...c, hardware: true };
	});
	const turned = fixture('phone-rot90.mp4');
	const [a, b] = [await register(app, turned), await register(app, fixture('clip-a.mp4'))];
	const next = async (...keys: string[]) =>
		(
			await app.inject({
				method: 'POST',
				url: '/api/media/scrub-next',
				headers: JSON_H,
				payload: { mediaKeys: keys },
			})
		).json() as { state: string; jobs: { id: string }[] };

	const { state, jobs } = await next(a.mediaKey);
	expect(state).toBe('working');
	expect((await queue.wait(jobs[0]!.id)).state).toBe('succeeded');
	const got = await app.inject({ method: 'GET', url: `/media/${a.mediaKey}/scrub`, headers: H });
	expect(got.statusCode).toBe(200);
	const file = join(app.appdir, 'copy.mp4');
	writeFileSync(file, got.rawPayload);
	const [copy, original] = [probe(file), probe(turned)];
	const [from, to] = [times(original), times(copy)];
	expect(to).toHaveLength(from.length);
	expect(Math.max(...to.map((t, i) => Math.abs(t - from[i]!)))).toBeLessThan(0.001);
	const keys = copy.packets.flatMap((p, i) => (p.flags.includes('K') ? [i] : []));
	expect(Math.max(...keys.map((k, i) => (keys[i + 1] ?? copy.packets.length) - k))).toBeLessThanOrEqual(8);
	expect(copy.streams[0]!.side_data_list?.[0]?.rotation).toBe(
		original.streams[0]!.side_data_list![0]!.rotation,
	);
	expect((await next(a.mediaKey)).state).toBe('done');

	const settings = (await app.inject({ method: 'GET', url: '/api/cache/settings', headers: H })).json();
	await app.inject({
		method: 'PUT',
		url: '/api/cache/settings',
		headers: JSON_H,
		payload: { ...settings, kinds: { scrub: { maxBytes: 1 } } },
	});
	expect(await next(a.mediaKey, b.mediaKey)).toEqual({ state: 'full', jobs: [] });
});
