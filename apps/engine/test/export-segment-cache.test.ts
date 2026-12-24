// The export segment cache (docs/wp-notes/export-segment-cache.md) through real exports: an unchanged project renders
// nothing, an edit of one clip renders only the chunks that show it, and the joined file has the exact frames and
// timestamps of an export rendered whole and the same picture, also at the joins.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ExportResultSchema } from '@jasper/api';
import { compareVideos } from '@jasper/testkit/oracle';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { coreServices } from '../src/tools/services.ts';
import {
	closeApps,
	DocBuilder,
	ensureFixtures,
	fixture,
	JSON_H,
	makeApp,
	register,
	type TestApp,
} from './helpers.ts';

let app: TestApp;
beforeAll(async () => {
	ensureFixtures();
	app = await makeApp({ totalSlots: 8 });
}, 180_000);
afterAll(closeApps);
afterEach(() => {
	delete process.env.JASPER_EXPORT_SEGMENT_CACHE;
	delete process.env.JASPER_EXPORT_SEGMENT_SLOTS;
});

/** Six clips of 25 frames on V1, a solid moving across all of them on V2, a tone; at 29.97 fps. */
async function doc() {
	const video = await register(app, fixture('clip-a.mp4'));
	const tone = await register(app, fixture('tone.wav'));
	const d = new DocBuilder('hd-1080p-29.97');
	const v = d.addMedia(video);
	const t = d.addMedia(tone);
	const r = d.tx([
		...Array.from({ length: 6 }, (_, i) => ({
			type: 'clip.place',
			source: { mediaId: v },
			at: i * 25,
			sourceRange: { in: { sourceFrames: i * 4 }, out: { sourceFrames: i * 4 + 25 } },
			ref: `$c${i}`,
		})),
		{ type: 'clip.addSolid', at: 0, duration: 150, track: 'V2', color: [0.9, 0.3, 0.1, 1], ref: '$solid' },
		{
			type: 'clip.place',
			source: { mediaId: t },
			at: 0,
			tracks: { audio: 'A2' },
			sourceRange: { in: { seconds: 0 }, out: { seconds: 5 } },
		},
	]);
	const position = ['clip', r.refs.$solid!, 'transform', 'position'];
	d.tx([
		{ type: 'param.set', target: ['clip', r.refs.$solid!, 'transform', 'scale'], value: 25 },
		{ type: 'keyframe.add', target: position, at: { sequenceFrame: 0 }, value: [300.4, 260.2] },
		{ type: 'keyframe.add', target: position, at: { sequenceFrame: 149 }, value: [1500.7, 800.9] },
	]);
	return { d, clip: (i: number) => r.refs[`$c${i}`]! };
}

/**
 * Exports `d`. `failFrom`: composites fail from that one on; the export then reports how many failed instead of a file.
 */
async function exportOf(d: DocBuilder, cache: string, codec: 'h264' | 'prores', failFrom = Infinity) {
	process.env.JASPER_EXPORT_SEGMENT_CACHE = cache;
	const core = coreServices(app);
	const encoded: string[] = [];
	const ffmpeg = core.ffmpeg.run;
	core.ffmpeg.run = (args, options) => {
		if (/\/picture\.(mp4|mov)$/.test(args.at(-1) ?? '')) encoded.push(args.at(-1)!);
		// (mp4-join.ts joins MP4 and MOV; FFmpeg only what it cannot read)
		if (args.includes('concat')) return Promise.reject(new Error('joined with FFmpeg'));
		if (encoded.length >= failFrom) return Promise.reject(new Error('the encoder broke'));
		return ffmpeg.call(core.ffmpeg, args, options);
	};
	onTestFinished(() => {
		core.ffmpeg.run = ffmpeg;
	});
	const container = codec === 'prores' ? 'mov' : 'mp4';
	const settings = {
		sequenceId: d.seqId,
		range: { type: 'entire' },
		container,
		engine: 'native',
		video: {
			codec,
			width: 640,
			height: 360,
			frameRate: { num: 30000, den: 1001 },
			scaling: 'fit',
			quality: { mode: 'crf', value: 20 },
			encoderSpeed: 'balanced',
		},
		audio: { codec: codec === 'prores' ? 'pcm' : 'aac', sampleRate: 48000, channels: 2 },
	};
	const r = await app.inject({
		method: 'POST',
		url: '/api/exports',
		headers: JSON_H,
		payload: { envelope: d.envelope(), sequenceId: d.seqId, settings },
	});
	expect(r.statusCode, r.body).toBe(202);
	const done = await core.queue.wait(r.json().id as string);
	core.ffmpeg.run = ffmpeg;
	return { done, encoded, core };
}

async function run(d: DocBuilder, cache: string, codec: 'h264' | 'prores' = 'h264') {
	const { done, encoded, core } = await exportOf(d, cache, codec);
	expect(done.error, JSON.stringify(done.error)).toBeUndefined();
	return {
		encoded: encoded.length,
		file: (await core.exports.outputFile(done.id))!,
		result: ExportResultSchema.parse(done.result),
	};
}

function framesOf(file: string): { pts: number; hash: string }[] {
	const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'framemd5', '-'], {
		encoding: 'utf8',
		maxBuffer: 64 << 20,
	});
	expect(r.status, r.stderr).toBe(0);
	return r.stdout
		.split('\n')
		.filter((l) => l && !l.startsWith('#'))
		.map((l) => l.split(',').map((x) => x.trim()))
		.map((x) => ({ pts: Number(x[2]), hash: x.at(-1)! }));
}

function soundOf(file: string): string {
	const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'md5', '-'], {
		encoding: 'utf8',
	});
	expect(r.status, r.stderr).toBe(0);
	return r.stdout;
}

describe('export segment cache', { timeout: 600_000 }, () => {
	it('renders nothing for an unchanged project and only the edited chunks after an edit', async () => {
		const { d, clip } = await doc();
		const first = await run(d, '0.5-2');
		expect(first.encoded).toBeGreaterThan(2);
		expect(first.result.reusedFrames).toBe(0);

		const again = await run(d, '0.5-2');
		expect(again.encoded).toBe(0);
		expect(again.result.reusedFrames).toBe(150);
		expect(framesOf(again.file)).toEqual(framesOf(first.file));

		d.tx([{ type: 'param.set', target: ['clip', clip(4), 'opacity'], value: 40 }]);
		const edited = await run(d, '0.5-2');
		expect(edited.encoded).toBeGreaterThan(0);
		expect(edited.encoded).toBeLessThan(first.encoded);
		// only frames near the clip (100–125) differ; the picture of the edit is the one a whole render gives
		const before = framesOf(first.file);
		const after = framesOf(edited.file);
		for (const [i, f] of after.entries()) if (i < 60) expect(f, `frame ${i}`).toEqual(before[i]);
		const whole = await run(d, '0');
		expect(whole.result.reusedFrames).toBeUndefined();
		expect(soundOf(edited.file)).toBe(soundOf(whole.file));
		const q = compareVideos(whole.file, edited.file);
		expect(q.frames).toHaveLength(150);
		for (const [f, v] of q.frames.entries()) expect(v.ssim, `frame ${f}`).toBeGreaterThanOrEqual(0.98);
	});

	it('H.264 with B-frames: every frame on its own time, a key frame where each chunk starts', async () => {
		const { d } = await doc();
		const { file, result, encoded } = await run(d, '0.5-2');
		expect(result.frames).toBe(150);
		const frames = framesOf(file);
		expect(frames.map((f) => f.pts)).toEqual(Array.from({ length: 150 }, (_, i) => i));
		const r = spawnSync(
			'ffprobe',
			[
				'-v',
				'error',
				'-select_streams',
				'v:0',
				'-show_entries',
				'packet=pts_time,flags',
				'-of',
				'json',
				file,
			],
			{ encoding: 'utf8' },
		);
		const packets = JSON.parse(r.stdout).packets as { pts_time: string; flags: string }[];
		const times = packets.map((p) => Number(p.pts_time)).sort((a, b) => a - b);
		for (const [i, t] of times.entries()) expect(t).toBeCloseTo((i * 1001) / 30000, 5);
		expect(packets[0]!.flags).toContain('K');
		expect(packets.filter((p) => p.flags.includes('K')).length).toBeGreaterThanOrEqual(encoded);
	});

	it('draws a kept chunk again when its bytes changed on the disk', async () => {
		const { d } = await doc();
		d.tx([{ type: 'clip.addSolid', at: 0, duration: 150, track: 'V3', color: [0.7, 0.1, 0.2, 0.5] }]);
		const first = await run(d, '0.5-2');
		const root = join(app.appdir, 'cache', 'export-segments');
		const newest = readdirSync(root)
			.map((k) => join(root, k, 'picture.mp4'))
			.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
		const bytes = readFileSync(newest);
		bytes[bytes.length >> 1]! ^= 0xff;
		writeFileSync(newest, bytes);
		// (the earlier file itself was touched: it is not given out as this export's)
		utimesSync(first.file, 1, 1);
		const again = await run(d, '0.5-2');
		expect(again.encoded).toBe(1);
		expect(framesOf(again.file)).toEqual(framesOf(first.file));
	});

	it('a failed export keeps the chunks it finished', async () => {
		const { d } = await doc();
		// (a sequence of its own: nothing of it is cached yet)
		d.tx([{ type: 'clip.addSolid', at: 0, duration: 150, track: 'V3', color: [0.1, 0.2, 0.9, 0.5] }]);
		process.env.JASPER_EXPORT_SEGMENT_SLOTS = '8'; // one chunk at a time
		const { done } = await exportOf(d, '0.5-2', 'h264', 3);
		expect(done.state).toBe('failed');
		const next = await run(d, '0.5-2');
		expect(next.result.reusedFrames).toBeGreaterThan(0);
		expect(next.result.frames).toBe(150);
	});

	it('ProRes: the joined chunks decode to the frames of an export rendered whole', async () => {
		const { d } = await doc();
		const chunks = await run(d, '0.5-2', 'prores');
		const whole = await run(d, '0', 'prores');
		expect(chunks.encoded).toBeGreaterThan(2);
		expect(framesOf(chunks.file).map((f) => f.hash)).toEqual(framesOf(whole.file).map((f) => f.hash));
	});
});
