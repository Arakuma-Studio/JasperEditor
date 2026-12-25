// Exports and stills through jasper-render (docs/wp-notes/gpu-render.md), on OpenGL in software: the same picture and
// tags as today's path, a clip it refuses drawn by that path within the same file, a still, and a renderer that dies.
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExportResultSchema, firstExportSettings } from '@jasper/api';
import { compareVideos } from '@jasper/testkit/oracle';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { resolveNativeBinary } from '../src/tools/native-binary.ts';
import { coreServices } from '../src/tools/services.ts';
import {
	closeApps,
	DocBuilder,
	ensureFixtures,
	fixture,
	JSON_H,
	makeApp,
	ROOT,
	register,
	type TestApp,
	tempAppdir,
} from './helpers.ts';

const built = resolveNativeBinary('render').path !== null && resolveNativeBinary('raster').path !== null;

describe.skipIf(!built)('the GPU renderer', { timeout: 600_000 }, () => {
	let app: TestApp;
	beforeAll(async () => {
		ensureFixtures();
		process.env.JASPER_EXPORT_SEGMENT_CACHE = '0.5-1';
		app = await makeApp({ totalSlots: 8, env: { JASPER_GPU_RENDER: 'software', JASPER_HW_ENCODERS: '0' } });
	}, 180_000);
	afterAll(async () => {
		delete process.env.JASPER_EXPORT_SEGMENT_CACHE;
		await closeApps();
	});

	/** Footage over 4 s, a solid that moves in fractions of a pixel, 60 % opacity; `last`: the clip of the last second. */
	async function doc(last = 'clip-a.mp4') {
		const d = new DocBuilder('hd-1080p-29.97');
		const v = d.addMedia(await register(app, fixture('clip-a.mp4')));
		const end = d.addMedia(await register(app, fixture(last)));
		const r = d.tx([
			...Array.from({ length: 4 }, (_, i) => ({
				type: 'clip.place',
				source: { mediaId: i === 3 ? end : v },
				at: i * 25,
				sourceRange: { in: { sourceFrames: 0 }, out: { sourceFrames: 25 } },
				ref: `$c${i}`,
			})),
			{ type: 'clip.addSolid', at: 0, duration: 100, track: 'V2', color: [0.9, 0.3, 0.1, 1], ref: '$s' },
		]);
		const position = ['clip', r.refs.$s!, 'transform', 'position'];
		d.tx([
			{ type: 'param.set', target: ['clip', r.refs.$s!, 'transform', 'scale'], value: 25 },
			{ type: 'keyframe.add', target: position, at: { sequenceFrame: 0 }, value: [300.4, 260.2] },
			{ type: 'keyframe.add', target: position, at: { sequenceFrame: 99 }, value: [1500.7, 800.9] },
			{ type: 'param.set', target: ['clip', r.refs.$c1!, 'opacity'], value: 60 },
		]);
		return d;
	}

	async function run(
		d: DocBuilder,
		engine: 'auto' | 'native',
		codec: 'prores' | 'h264' = 'prores',
		colorSpace = 'working',
	) {
		const core = coreServices(app);
		const settings = {
			sequenceId: d.seqId,
			range: { type: 'entire' },
			container: codec === 'h264' ? 'mp4' : 'mov',
			engine,
			video: {
				codec,
				colorSpace,
				width: 960,
				height: 540,
				frameRate: { num: 30000, den: 1001 },
				scaling: 'fit',
				quality: { mode: 'crf', value: 20 },
				encoderSpeed: 'balanced',
			},
			audio: { codec: codec === 'h264' ? 'aac' : 'pcm', sampleRate: 48000, channels: 2 },
		};
		const r = await app.inject({
			method: 'POST',
			url: '/api/exports',
			headers: JSON_H,
			payload: { envelope: d.envelope(), sequenceId: d.seqId, settings },
		});
		expect(r.statusCode, r.body).toBe(202);
		const done = await core.queue.wait(r.json().id as string);
		expect(done.error, JSON.stringify(done.error)).toBeUndefined();
		return {
			file: (await core.exports.outputFile(done.id))!,
			result: ExportResultSchema.parse(done.result),
		};
	}

	function same(a: string, b: string, frames: number, least: number) {
		const q = compareVideos(a, b);
		expect(q.frames).toHaveLength(frames);
		for (const [f, v] of q.frames.entries()) expect(v.ssim, `frame ${f}`).toBeGreaterThanOrEqual(least);
	}

	const streams = (file: string) =>
		JSON.parse(
			spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })
				.stdout,
		).streams.map((s: Record<string, unknown>) =>
			Object.fromEntries(
				Object.entries(s).filter(([k]) => !/bit_rate|disposition|tags|extradata|duration|time_base/.test(k)),
			),
		);

	it.each(['prores', 'h264'] as const)(
		'%s: the picture, the tags and the frames of today’s path',
		async (codec) => {
			const d = await doc();
			const old = await run(d, 'native', codec);
			const gpu = await run(d, 'auto', codec);
			expect(gpu.result.renderPath).toBe('gpu');
			expect(gpu.result.frames).toBe(old.result.frames);
			same(old.file, gpu.file, old.result.frames!, codec === 'prores' ? 0.99 : 0.97);
			expect(streams(gpu.file)).toEqual(streams(old.file));
			expect((await run(d, 'auto', codec)).result.reusedFrames).toBe(old.result.frames);
		},
	);

	it('an HDR file in the colours and with the tags of today’s path', async () => {
		const d = await doc();
		const old = await run(d, 'native', 'prores', 'rec2100-pq');
		const gpu = await run(d, 'auto', 'prores', 'rec2100-pq');
		expect(gpu.result.renderPath).toBe('gpu');
		same(old.file, gpu.file, old.result.frames!, 0.99);
		expect(streams(gpu.file)).toEqual(streams(old.file));
	});

	it('a transparent ProRes 4444 keeps straight colours and the transparency of its layers', async () => {
		const d = new DocBuilder('hd-1080p-30');
		const { refs } = d.tx([
			{ type: 'clip.addSolid', at: 0, duration: 15, track: 'V1', color: [0.8, 0.4, 0.2, 1], ref: '$s' },
		]);
		d.tx([
			{ type: 'param.set', target: ['clip', refs.$s!, 'transform', 'scale'], value: 50 },
			{ type: 'param.set', target: ['clip', refs.$s!, 'opacity'], value: 50 },
		]);
		const r = await app.inject({
			method: 'POST',
			url: '/api/exports',
			headers: JSON_H,
			payload: {
				envelope: d.envelope(),
				sequenceId: d.seqId,
				settings: {
					sequenceId: d.seqId,
					range: { type: 'entire' },
					container: 'mov',
					engine: 'auto',
					video: {
						...{ codec: 'prores', proresProfile: '4444', alpha: true, width: 1920, height: 1080 },
						...{ frameRate: { num: 30, den: 1 }, scaling: 'fit', quality: { mode: 'crf', value: 18 } },
						encoderSpeed: 'fast',
					},
				},
			},
		});
		expect(r.statusCode, r.body).toBe(202);
		const { queue, exports } = coreServices(app);
		const done = await queue.wait(r.json().id as string);
		expect(done.result, JSON.stringify(done.error)).toMatchObject({ renderPath: 'gpu', frames: 15 });
		const { stdout } = spawnSync(
			'ffmpeg',
			[
				...['-v', 'error', '-i', (await exports.outputFile(done.id))!, '-frames:v', '1'],
				...['-pix_fmt', 'rgba', '-f', 'rawvideo', '-'],
			],
			{ maxBuffer: 16 << 20 },
		);
		const at = (x: number, y: number) => [...stdout.subarray((y * 1920 + x) * 4, (y * 1920 + x) * 4 + 4)];
		expect(at(20, 20)[3]).toBe(0);
		for (const [i, v] of at(960, 540).entries()) expect(v).toBeCloseTo([204, 102, 51, 128][i]!, -0.6);
	});

	it('a clip it cannot draw takes today’s path within the same file, and is named', async () => {
		const d = await doc('imports-interlaced.mkv');
		const old = await run(d, 'native');
		const gpu = await run(d, 'auto');
		expect(gpu.result.renderPath).toBe('gpu');
		expect(gpu.result.warnings).toEqual([
			expect.objectContaining({
				code: 'GPU_REFUSED',
				message: expect.stringContaining('interlaced footage'),
			}),
		]);
		same(old.file, gpu.file, old.result.frames!, 0.99);
	});

	it('drawings, pages, animations, and the models, panoramas and letters of a 3D scene', async () => {
		const dir = tempAppdir();
		const file = (name: string, bytes: string | Buffer) => {
			writeFileSync(join(dir, name), bytes);
			return join(dir, name);
		};
		const flat = new DocBuilder('hd-1080p-30');
		for (const [i, name] of ['imports-logo.svg', 'imports-doc.pdf', 'imports-anim.json'].entries())
			flat.tx([
				{
					type: 'clip.place',
					source: { mediaId: flat.addMedia(await register(app, fixture(name))) },
					at: i * 10,
					tracks: { video: 'V1' },
					sourceRange: { in: { sourceFrames: 0 }, out: { sourceFrames: 10 } },
				},
			]);
		const deep = new DocBuilder('hd-1080p-30');
		const obj = file('tri.obj', 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
		const model = deep.addMedia(await register(app, obj));
		const head = '#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 4\n';
		const sky = file('sky.hdr', Buffer.concat([Buffer.from(head), Buffer.alloc(4 * 2 * 4, 128)]));
		const environmentMediaId = deep.addMedia(await register(app, sky));
		const { refs } = deep.tx([
			{ type: 'sequence.set3dRenderer', renderer: 'advanced' },
			{ type: 'clip.place', source: { mediaId: model }, at: 0, tracks: { video: 'V1' } },
			{ type: 'clip.addText', at: 0, duration: 10, track: 'V2', content: { text: 'GOLD' }, ref: '$t' },
			{ type: 'clip.set3d', clipIds: ['$t'], enabled: true },
			{ type: 'clip.addLight', at: 0, duration: 10, lightType: 'environment', environmentMediaId },
		]);
		deep.tx([
			{ type: 'threeD.setGeometry', clipIds: [refs.$t!], extrusionDepth: 40 },
			{ type: 'threeD.setSurface', clipIds: [refs.$t!], preset: 'gold' },
		]);
		const cells = [
			...[5, 15, 21, 29].map((frame) => ({ document: 0, sequenceId: flat.seqId, frame })),
			{ document: 1, sequenceId: deep.seqId, frame: 5 },
		];
		const r = await app.inject({
			method: 'POST',
			url: '/api/stills/sheet',
			headers: JSON_H,
			payload: { documents: [flat.envelope(), deep.envelope()], cells, width: 640 },
		});
		expect(r.statusCode, r.body).toBeLessThan(300);
		const done = await coreServices(app).queue.wait(r.json().id as string);
		expect(done.result, JSON.stringify(done.error)).toMatchObject({
			cells: cells.map(({ frame }, index) => ({ index, frame, renderPath: 'gpu' })),
		});
	});

	it('a renderer that dies in the middle of an export is started again', async () => {
		const d = await doc();
		d.tx([{ type: 'clip.addSolid', at: 0, duration: 100, track: 'V3', color: [0.1, 0.2, 0.9, 0.5] }]);
		const { gpu } = coreServices(app);
		const { pieces } = gpu;
		let killed = false;
		onTestFinished(() => {
			gpu.pieces = pieces;
		});
		gpu.pieces = (ctx, planned, list, dir, on) =>
			pieces.call(gpu, ctx, planned, list, dir, {
				...on,
				file: async (p, file) => {
					if (!killed)
						killed = spawnSync('pkill', ['-9', '-P', `${process.pid}`, 'jasper-render']).status === 0;
					return on.file(p, file);
				},
			});
		const r = await run(d, 'auto');
		expect(killed).toBe(true);
		expect(r.result).toMatchObject({ renderPath: 'gpu', frames: 100 });
		expect(r.result.warnings ?? []).toEqual([]);
	});

	it('the chunks an edit changed are drawn in advance, with the settings of the last export', async () => {
		const d = await doc();
		d.tx([{ type: 'clip.addSolid', at: 0, duration: 100, track: 'V3', color: [0.4, 0.2, 0.4, 0.5] }]);
		const { exports, queue } = coreServices(app);
		const ask = () =>
			exports.ahead.source.plan(
				{ projectId: d.doc.projectId, document: d.doc, revision: d.revision, sequenceId: d.seqId, frame: 90 },
				new AbortController().signal,
			);
		const settings = await run(d, 'auto');
		expect(await ask()).toEqual([]);
		d.tx([{ type: 'clip.addSolid', at: 80, duration: 10, track: 'V4', color: [0, 1, 0, 1] }]);
		const tasks = await ask();
		expect(tasks.length).toBeGreaterThan(0);
		expect(tasks.length).toBeLessThan(settings.result.frames! / 15);
		for (const t of tasks) {
			const { state, error } = await queue.wait(queue.submit({ ...t.job, priority: 'background' }).id);
			expect(state, JSON.stringify(error)).toBe('succeeded');
		}
		expect(await ask()).toEqual([]);
		expect((await run(d, 'auto')).result.reusedFrames).toBe(100);
	});

	it('the first export of a project is drawn in advance too, as the dialog asks for it', async () => {
		const d = await doc();
		d.tx([{ type: 'clip.addSolid', at: 0, duration: 50, track: 'V3', color: [0.7, 0.2, 0.1, 0.5] }]);
		const { exports, queue } = coreServices(app);
		const project = { projectId: 'prj_NEVEREXPORTED001', document: d.doc, revision: d.revision };
		const { signal } = new AbortController();
		expect(await exports.ahead.source.plan(project, signal)).toEqual([]); // (no sequence on screen)
		for (const t of await exports.ahead.source.plan({ ...project, sequenceId: d.seqId, frame: 0 }, signal))
			await queue.wait(queue.submit({ ...t.job, priority: 'background' }).id);
		const settings = firstExportSettings(d.doc.sequences[d.seqId]!);
		const r = await app.inject({
			method: 'POST',
			url: '/api/exports',
			headers: JSON_H,
			payload: { envelope: d.envelope(), sequenceId: d.seqId, settings },
		});
		const done = await queue.wait(r.json().id as string);
		expect(done.result, JSON.stringify(done.error)).toMatchObject({ renderPath: 'gpu', reusedFrames: 100 });
	});

	it('draws a still with text', async () => {
		const d = await doc();
		d.tx([{ type: 'clip.addText', at: 0, duration: 50, track: 'V3', content: { text: 'Hello' } }]);
		const core = coreServices(app);
		const r = await app.inject({
			method: 'POST',
			url: '/api/stills',
			headers: JSON_H,
			payload: { envelope: d.envelope(), sequenceId: d.seqId, frame: 20 },
		});
		expect(r.statusCode, r.body).toBeLessThan(300);
		const done = await core.queue.wait(r.json().id as string);
		expect(done.error, JSON.stringify(done.error)).toBeUndefined();
		expect(done.result).toMatchObject({ renderPath: 'gpu', format: 'png' });
		const png = (await core.exports.outputFile(done.id))!;
		// a white letter is in the middle of the frame, over footage without white there
		const { stdout } = spawnSync('ffmpeg', [
			...['-v', 'error', '-i', png, '-vf', 'crop=400:120', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'],
		]);
		expect(stdout).toHaveLength(400 * 120);
		expect(stdout.filter((v) => v > 250).length).toBeGreaterThan(1000);
	});

	it('draws the cells of a sheet, those it refuses on today’s path', async () => {
		const d = await doc('imports-interlaced.mkv');
		const cells = [5, 90, 30, 80, 60].map((frame) => ({ document: 0, sequenceId: d.seqId, frame }));
		const r = await app.inject({
			method: 'POST',
			url: '/api/stills/sheet',
			headers: JSON_H,
			payload: { documents: [d.envelope()], cells, width: 320 },
		});
		expect(r.statusCode, r.body).toBeLessThan(300);
		const done = await coreServices(app).queue.wait(r.json().id as string);
		expect(done.result, JSON.stringify(done.error)).toMatchObject({
			cells: cells.map(({ frame }, index) => ({ index, frame, renderPath: frame < 75 ? 'gpu' : 'native' })),
			warnings: [{ code: 'GPU_REFUSED' }],
		});
	});

	it('renders preview files', async () => {
		const d = await doc();
		const r = await app.inject({
			method: 'POST',
			url: '/api/previews/render?wait=1',
			headers: JSON_H,
			payload: {
				envelope: d.envelope(),
				sequenceId: d.seqId,
				mode: 'all',
				range: { start: 0, end: 50 },
				settings: { format: 'h264-iframe', size: 'half', quality: 'standard' },
			},
		});
		expect(r.json(), r.body).toMatchObject({ state: 'succeeded', result: { frames: 50, skipped: [] } });
		expect(Object.keys(r.json().result.paths)).toEqual(['gpu']);
	});

	// Needs a browser that captures (MG_E2E=1, as the other tests of web pages).
	it.runIf(process.env.MG_E2E === '1')('draws a captured web page, also at half size', async () => {
		const page = await app.inject({
			method: 'POST',
			url: '/api/mg-bundles/import-html',
			headers: JSON_H,
			payload: {
				path: join(ROOT, 'fixtures/html-composition/page.html'),
				width: 1920,
				height: 1080,
				fps: 30,
				query: 'color=%2322aa66',
			},
		});
		expect(page.statusCode, page.body).toBe(200);
		const d = new DocBuilder('hd-1080p-30');
		const mediaId = d.addMedia(page.json());
		d.tx([{ type: 'clip.addComposition', composition: { mediaId, id: 'page' }, at: 0, track: 'V1' }]);
		const { queue, exports } = coreServices(app);
		for (const width of [1920, 960]) {
			const r = await app.inject({
				method: 'POST',
				url: '/api/stills',
				headers: JSON_H,
				payload: { envelope: d.envelope(), sequenceId: d.seqId, frame: 30, width },
			});
			const done = await queue.wait(r.json().id as string);
			expect(done.result, JSON.stringify(done.error)).toMatchObject({ renderPath: 'gpu' });
			const file = (await exports.outputFile(done.id))!;
			const { stdout } = spawnSync(
				'ffmpeg',
				[...['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']],
				{ maxBuffer: 16 << 20 },
			);
			expect(stdout).toHaveLength((width * width * 9 * 3) / 16);
			let green = 0;
			for (let i = 0; i < stdout.length; i += 3)
				if (stdout[i] === 0x22 && stdout[i + 1] === 0xaa && stdout[i + 2] === 0x66) green++;
			// a square of 80 pixels of the sequence
			expect(green).toBeGreaterThan(((78 * width) / 1920) ** 2);
			expect(green).toBeLessThanOrEqual(((80 * width) / 1920) ** 2);
		}
	});
});
