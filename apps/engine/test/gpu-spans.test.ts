// Missing span renderers must fall back safely; changed span inputs must not reuse stale cached pixels; a span is the
// only picture of its sides while it lasts.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BakeEnvironment } from '../src/layer-bake/key.ts';
import type { LayerBakeService } from '../src/layer-bake/service.ts';
import { coreServices } from '../src/tools/services.ts';
import {
	closeApps,
	DocBuilder,
	ensureFixtures,
	fixture,
	JSON_H,
	makeApp,
	register,
	TEST_FFMPEG,
	type TestApp,
	tempAppdir,
} from './helpers.ts';

let app: TestApp;
beforeAll(async () => {
	ensureFixtures();
	app = await makeApp();
}, 120_000);
afterAll(closeApps);

const settings = (seqId: string) => ({
	sequenceId: seqId,
	range: { type: 'entire' },
	container: 'mp4',
	engine: 'auto',
	video: {
		codec: 'h264',
		width: 1920,
		height: 1080,
		frameRate: { num: 30, den: 1 },
		scaling: 'fit',
		quality: { mode: 'crf', value: 18 },
		encoderSpeed: 'fast',
	},
	audio: { codec: 'aac', sampleRate: 48000, channels: 2 },
});

function solidsWithPush(): { d: DocBuilder; t: string } {
	const d = new DocBuilder();
	d.tx([{ type: 'clip.addSolid', at: 0, duration: 30, track: 'V1', color: [1, 0, 0, 1] }]);
	d.tx([{ type: 'clip.addSolid', at: 30, duration: 30, track: 'V1', color: [0, 0, 1, 1] }]);
	const t = d.tx([
		{ type: 'transition.add', trackId: 'V1', at: 30, effectId: 'jasper.push', duration: 20, ref: '$t' },
	]).refs.$t!;
	return { d, t };
}

describe('planner: missing span renderer', () => {
	it('without a span renderer (no layer-bake extension) a GPU transition sends its frames to Remotion', async () => {
		const { d, t } = solidsWithPush();
		const { planExport } = await import('../src/export/planner.ts');
		const bare = await planExport(
			{ envelope: d.envelope(), sequenceId: d.seqId, settings: settings(d.seqId) as never },
			{
				registry: coreServices(app).registry,
				fonts: coreServices(app).fonts,
				capabilities: { native: true, remotionLocal: 'ready', fframes: 'ready', mgMasters: true },
				extensions: [],
			},
		);
		// routing.ts: the transition's frames render on the Remotion path (the whole range when it covers most of it)
		expect(bare.plan.segments.some((s) => s.mode === 'remotion')).toBe(true);
		expect(bare.plan.blockers.some((b) => b.itemId === t && b.reason.includes('Push'))).toBe(true);
	});
});

describe('span bakes: the cache key covers the transition inputs (wave-4 transition polish)', () => {
	const ENV: BakeEnvironment = {
		bundleId: 'b1',
		animejs: '4.0.0',
		remotion: '4.0.499',
		browser: 'c',
		gl: 'swiftshader',
	};

	it("includes the image params' media fingerprint and the sides' tracks", async () => {
		const d = new DocBuilder();
		d.tx([
			{ type: 'clip.addSolid', at: 0, duration: 30, track: 'V1', color: [1, 0, 0, 1] },
			{ type: 'clip.addSolid', at: 30, duration: 30, track: 'V1', color: [0, 0, 1, 1] },
		]);
		const img = d.addMedia(await register(app, fixture('still.png')));
		d.tx([
			{
				type: 'transition.add',
				trackId: 'V1',
				at: 30,
				effectId: 'jasper.gradient-wipe',
				duration: 20,
				params: { gradientImage: { mediaId: img } },
			},
		]);
		const svc = app.jasper.services.layerBake as LayerBakeService;
		const planned = await coreServices(app).exports.plan({
			envelope: d.envelope(),
			sequenceId: d.seqId,
			settings: settings(d.seqId) as never,
		});
		const track = planned.snapshot.videoTracks[0]!;
		const t = track.transitions![0]!;
		const span = await svc.planSpan(planned, track.trackId, t, { env: ENV });
		const again = await svc.planSpan(planned, track.trackId, t, { env: ENV });
		expect(again.key).toBe(span.key);
		// an export of a few frames of it bakes those only
		const range = { start: t.start + 4, end: t.start + 7 };
		const few = await svc.planSpan(planned, track.trackId, t, { env: ENV, range });
		expect(few).toMatchObject({ startFrame: range.start, frames: 3, doc: { range: { start: 4, end: 7 } } });
		expect(few.key).not.toBe(span.key);
		const local = planned.media[img];
		if (local) local.record = { ...local.record, fingerprint: 'q1:other' } as never;
		planned.document.media[img] = { ...planned.document.media[img]!, fingerprint: 'q1:other' };
		const changed = await svc.planSpan(planned, track.trackId, t, { env: ENV });
		expect(changed.key).not.toBe(span.key);
		// The sides' tracks are part of the transition, hence of the key.
		const frame = {
			kind: 'point' as const,
			corners: null,
			point: [10, 10] as [number, number],
			confidence: 1,
			tracked: true,
		};
		const tracked = await svc.planSpan(
			planned,
			track.trackId,
			{ ...t, tracks: { in: { trackerId: 'tkr_1', name: 'T', kind: 'point', frames: [frame] } } },
			{ env: ENV },
		);
		expect(tracked.key).not.toBe(changed.key);
	});
});

describe('a side baked as a master', () => {
	it('is not drawn under its transition when another shaken clip follows it (reported: shown twice)', async () => {
		const d = new DocBuilder('hd-720p-30');
		const shake = { effectId: 'jasper.s.shake', params: { motionBlur: true } };
		d.tx([
			{ type: 'track.add', kind: 'video', count: 1 },
			{ type: 'clip.addSolid', at: 0, duration: 30, track: 'V2', color: [1, 1, 1, 1], ref: '$a' },
			{ type: 'clip.addSolid', at: 30, duration: 30, track: 'V2', color: [1, 1, 1, 1], ref: '$b' },
			{ type: 'effect.add', target: { clipId: '$a' }, ...shake },
			{ type: 'effect.add', target: { clipId: '$b' }, ...shake },
			{ type: 'transition.add', clipId: '$a', edge: 'in', effectId: 'jasper.smooth-slide', duration: 10 },
		]);
		// The renderer is a test double: a clip's master is green on the left half, the transition's span blue on the right
		const bakes = app.jasper.services.layerBake as LayerBakeService;
		const dir = tempAppdir('jasper-span-bakes-');
		vi.spyOn(bakes, 'unavailableReason').mockReturnValue(null);
		vi.spyOn(bakes, 'environment').mockResolvedValue({
			bundleId: 'b1',
			animejs: '4.5.0',
			remotion: '4.0.499',
			browser: 'test',
			gl: 'swangle',
		});
		vi.spyOn(bakes, 'ensureBake').mockImplementation(async (plan) => {
			const path = join(dir, `${plan.key}.mov`);
			const span = !!plan.doc.videoTracks[0]?.transitions?.length;
			const box = span ? 'x=640:y=0:w=640:h=720:color=blue' : 'x=0:y=0:w=640:h=720:color=lime';
			const r = spawnSync(TEST_FFMPEG, [
				...['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black@0:s=1280x720:r=30,format=rgba'],
				...['-vf', `drawbox=${box}@1:t=fill:replace=1`, '-frames:v', String(plan.frames)],
				...['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', path],
			]);
			expect(r.status, String(r.stderr)).toBe(0);
			return { key: plan.key, path, still: false, rect: null, frames: plan.frames, width: 1280, height: 720 };
		});
		const s = settings(d.seqId);
		const r = await app.inject({
			method: 'POST',
			url: '/api/exports',
			headers: JSON_H,
			payload: {
				envelope: d.envelope(),
				sequenceId: d.seqId,
				settings: { ...s, video: { ...s.video, width: 1280, height: 720 } },
			},
		});
		expect(r.statusCode, r.body).toBe(202);
		const core = coreServices(app);
		const done = await core.queue.wait(r.json().id);
		expect(done.error, JSON.stringify(done.error)).toBeUndefined();
		const file = (await core.exports.outputFile(done.id))!;
		/** Which halves of a file frame hold a picture. */
		const drawn = (frame: number) => {
			const px = spawnSync(TEST_FFMPEG, [
				...['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${frame}),scale=2:1:flags=area`],
				...['-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'],
			]).stdout;
			return { clip: px[1]! > 100, span: px[5]! > 100 };
		};
		expect([0, 9, 10, 29, 30, 59].map(drawn)).toEqual([
			{ clip: false, span: true },
			{ clip: false, span: true },
			{ clip: true, span: false },
			{ clip: true, span: false },
			{ clip: true, span: false },
			{ clip: true, span: false },
		]);
	});
});
