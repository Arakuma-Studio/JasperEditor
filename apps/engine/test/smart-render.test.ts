import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RenderPlan } from '@jasper/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analysePackets, misplacedFrame, type SmartPiece } from '../src/export/smart.ts';
import { coreServices } from '../src/tools/services.ts';
import { frameCodes } from './frame-codes.ts';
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
	app = await makeApp();
}, 180_000);
afterAll(closeApps);

describe('GOP analysis and the copy/render split (pure)', () => {
	it('finds closed GOPs; an open GOP (leading pictures) is not a copy start', () => {
		// decode order: I0 P3 B1 B2 | I4 P7 B5 B6 | I8(open: B shows 7 before it) …
		const pk = (pts: number, key = false) => ({ pts, dts: pts, key });
		const packets = [
			pk(0, true),
			pk(3),
			pk(1),
			pk(2),
			pk(4, true),
			pk(7),
			pk(5),
			pk(6),
			pk(9, true),
			pk(8),
			pk(10),
		];
		const a = analysePackets(packets, 1 / 30);
		expect(a.times).toHaveLength(11);
		expect(a.gopStarts).toEqual([0, 4]);
		expect(a.allIntra).toBe(false);
		expect(analysePackets([pk(0, true), pk(1, true)], 1).allIntra).toBe(true);
	});

	it('finds copied B-frames timed in decode order in a joined file', () => {
		const fps = { num: 30, den: 1 };
		const file = (pts: number[]) =>
			analysePackets(
				pts.map((p, i) => ({ pts: p, dts: i, key: i === 0 })),
				1 / 30,
			);
		const source = file([0, 3, 1, 2]);
		const pieces: SmartPiece[] = [
			{ kind: 'render', start: 10, end: 12 },
			{ kind: 'copy', start: 12, end: 16, mediaId: 'm', sourceFrame: 0 },
		];
		expect(misplacedFrame(file([0, 1, 2, 5, 3, 4]), pieces, () => source, fps)).toBeNull();
		expect(misplacedFrame(file([0, 1, 2, 3, 4, 5]), pieces, () => source, fps)).toBe(3);
	});
});

/** framemd5 lines (decoded picture hashes) of frames [from, to) of a file's video. */
function frameHashes(file: string, from: number, to: number): string[] {
	const out = execFileSync('ffmpeg', [
		...['-v', 'error', '-i', file, '-map', '0:v:0'],
		...['-vf', `select=between(n\\,${from}\\,${to - 1}),setpts=N/30/TB`, '-f', 'framemd5', '-'],
	]).toString();
	return out
		.split('\n')
		.filter((l) => l && !l.startsWith('#'))
		.map((l) => l.split(',').pop()!.trim());
}

const settings = (seqId: string, extra: Record<string, unknown> = {}) => ({
	sequenceId: seqId,
	range: { type: 'entire' },
	container: 'mp4',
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
	engine: 'auto',
	...extra,
});

async function plan(d: DocBuilder, s: Record<string, unknown>): Promise<RenderPlan> {
	const r = await app.inject({
		method: 'POST',
		url: '/api/exports/plan',
		headers: JSON_H,
		payload: { envelope: d.envelope(), sequenceId: d.seqId, settings: s },
	});
	expect(r.statusCode, r.body).toBe(200);
	return r.json() as RenderPlan;
}

async function exportFile(
	d: DocBuilder,
	s: Record<string, unknown>,
): Promise<{ file: string; result: Record<string, unknown> }> {
	const start = await app.inject({
		method: 'POST',
		url: '/api/exports',
		headers: JSON_H,
		payload: { envelope: d.envelope(), sequenceId: d.seqId, settings: s },
	});
	expect(start.statusCode, start.body).toBe(202);
	const done = await coreServices(app).queue.wait(start.json().id);
	expect(done.error, JSON.stringify(done.error)).toBeUndefined();
	return {
		file: (await coreServices(app).exports.outputFile(start.json().id))!,
		result: done.result as Record<string, unknown>,
	};
}

describe('smart rendering exports (real ffmpeg)', () => {
	it('H.264: copies the closed GOPs of an untouched clip, encodes the frames before them, frame-exact', async () => {
		const coded = await register(app, fixture('frame-code.mp4'));
		const d = new DocBuilder();
		const m = d.addMedia(coded);
		d.tx([
			{
				type: 'clip.place',
				source: { mediaId: m },
				at: 0,
				audio: false,
				sourceRange: { in: { sourceFrames: 10 }, out: { sourceFrames: 64 } },
			},
		]);
		const off = await plan(d, settings(d.seqId));
		expect(off.path).not.toBe('copy');
		expect(off.smart?.reasons.join(' ')).toMatch(/opt-in.*34 of 54/);
		const p = await plan(d, settings(d.seqId, { smartRender: true }));
		expect(p.path, JSON.stringify(p.smart)).toBe('copy');
		expect(p.smart?.used).toBe(true);
		expect(p.smart?.copiedFrames).toBe(34);
		expect(p.segments.map((s) => [s.startFrame, s.endFrame, s.mode])).toEqual([
			[0, 20, 'native'],
			[20, 54, 'copy'],
		]);
		const { file, result } = await exportFile(d, settings(d.seqId, { smartRender: true }));
		expect(result.renderPath).toBe('copy');
		const probe = JSON.parse(
			execFileSync('ffprobe', [
				'-v',
				'error',
				'-count_frames',
				'-show_entries',
				'stream=codec_name,codec_tag_string,nb_read_frames,codec_type',
				'-of',
				'json',
				file,
			]).toString(),
		) as { streams: { codec_type: string; codec_tag_string: string; nb_read_frames: string }[] };
		const v = probe.streams.find((s) => s.codec_type === 'video')!;
		expect(v.codec_tag_string).toBe('avc3');
		expect(Number(v.nb_read_frames)).toBe(54);
		expect(
			probe.streams.some((s) => s.codec_type === 'audio'),
			JSON.stringify(probe),
		).toBe(true);
		expect(spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-']).stderr.toString().trim()).toBe(
			'',
		);
		expect(frameCodes(file, [0, 1, 19, 20, 21, 40, 53])).toEqual([10, 11, 29, 30, 31, 50, 63]);
		expect(frameHashes(file, 20, 54)).toEqual(frameHashes(fixture('frame-code.mp4'), 30, 64));
	}, 300_000);

	it('H.264 with B-frames: every frame of copied and encoded stretches is shown at its own time', async () => {
		const src = join(mkdtempSync(join(tmpdir(), 'smart-bframes-')), 'code-b.mp4');
		execFileSync('ffmpeg', [
			...['-v', 'error', '-y', '-i', fixture('frame-code.mp4'), '-an'],
			...['-c:v', 'libx264', '-g', '16', '-bf', '3', '-x264-params', 'b-adapt=0:b-pyramid=normal:scenecut=0'],
			src,
		]);
		const reg = await register(app, src);
		const d = new DocBuilder();
		const m = d.addMedia(reg);
		// two clips cut off the keyframes (0, 16, 32, 48): encoded, copied, encoded, copied, encoded
		const place = (at: number, from: number, to: number) => ({
			type: 'clip.place',
			source: { mediaId: m },
			at,
			audio: false,
			sourceRange: { in: { sourceFrames: from }, out: { sourceFrames: to } },
		});
		d.tx([place(0, 5, 40), place(35, 11, 55)]);
		const s = settings(d.seqId, { smartRender: true });
		expect((await plan(d, s)).segments.map((x) => [x.startFrame, x.endFrame, x.mode])).toEqual([
			[0, 11, 'native'],
			[11, 27, 'copy'],
			[27, 40, 'native'],
			[40, 72, 'copy'],
			[72, 79, 'native'],
		]);
		const { file } = await exportFile(d, s);
		const shown = JSON.parse(
			execFileSync('ffprobe', [
				...['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'json', file],
			]).toString(),
		) as { frames: { pts_time: string }[] };
		const all = Array.from({ length: 79 }, (_, i) => i);
		expect(shown.frames.map((f) => Math.round(Number(f.pts_time) * 30 * 100) / 100)).toEqual(all);
		expect(frameCodes(file, all)).toEqual(all.map((i) => (i < 35 ? i + 5 : i - 35 + 11)));
	}, 300_000);

	it('ProRes: copies every untouched frame and encodes only the edited stretch', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'smart-prores-'));
		const src = join(dir, 'code-hq.mov');
		execFileSync('ffmpeg', [
			'-v',
			'error',
			'-y',
			'-i',
			fixture('frame-code.mp4'),
			'-c:v',
			'prores_ks',
			'-profile:v',
			'3',
			'-an',
			src,
		]);
		const reg = await register(app, src);
		const d = new DocBuilder();
		const m = d.addMedia(reg);
		const r = d.tx([
			{
				type: 'clip.place',
				source: { mediaId: m },
				at: 0,
				audio: false,
				sourceRange: { in: { sourceFrames: 0 }, out: { sourceFrames: 30 } },
			},
			{
				type: 'clip.place',
				source: { mediaId: m },
				at: 30,
				audio: false,
				sourceRange: { in: { sourceFrames: 30 }, out: { sourceFrames: 50 } },
				ref: '$b',
			},
		]);
		void r;
		const b = Object.values(d.doc.sequences[d.seqId]!.clips).find((c) => c.start === 30)!;
		d.tx([{ type: 'param.set', target: ['clip', b.id, 'opacity'], value: 90 }]);
		const s = settings(d.seqId, {
			container: 'mov',
			video: { ...settings(d.seqId).video, codec: 'prores', proresProfile: 'hq' },
			audio: { codec: 'pcm', sampleRate: 48000, channels: 2 },
		});
		const p = await plan(d, s);
		expect(p.path).toBe('copy');
		expect(p.smart?.copiedFrames).toBe(30);
		const { file } = await exportFile(d, s);
		expect(
			Number(
				execFileSync('ffprobe', [
					'-v',
					'error',
					'-count_frames',
					'-select_streams',
					'v:0',
					'-show_entries',
					'stream=nb_read_frames',
					'-of',
					'csv=p=0',
					file,
				]).toString(),
			),
		).toBe(50);
		expect(frameHashes(file, 0, 30)).toEqual(frameHashes(src, 0, 30));
		expect(frameCodes(file, [35])[0]).toBe(35);
	}, 300_000);

	it('explains why it cannot copy', async () => {
		const coded = await register(app, fixture('frame-code.mp4'));
		const d = new DocBuilder();
		const m = d.addMedia(coded);
		d.tx([{ type: 'clip.place', source: { mediaId: m }, at: 0, audio: false }]);
		const id = d.clipIds()[0]!;
		d.tx([{ type: 'param.set', target: ['clip', id, 'transform', 'scale'], value: 50 }]);
		const p = await plan(d, settings(d.seqId, { smartRender: true }));
		expect(p.path).not.toBe('copy');
		expect(p.smart?.used).toBe(false);
		expect(p.smart?.reasons.join(' ')).toMatch(/untouched/);
		const vp9 = await plan(
			d,
			settings(d.seqId, { container: 'webm', video: { ...settings(d.seqId).video, codec: 'vp9' } }),
		);
		expect(vp9.smart?.reasons.join(' ')).toMatch(/vp9/i);
		const off = await plan(d, settings(d.seqId, { smartRender: false }));
		expect(off.smart?.reasons.join(' ')).toMatch(/off/);
	}, 300_000);
});
