import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { sparseDecode, type VideoIndex, videoIndex } from '../src/derivatives/video-index.ts';
import { Ffmpeg } from '../src/tools/ffmpeg.ts';
import { readMp4VideoIndex } from '../src/tools/mp4-index.ts';
import { TEST_FFMPEG, TEST_FFPROBE } from './fixtures.ts';
import { tempAppdir } from './temp.ts';

const dir = tempAppdir('jasper-video-index-');
const file = (n: string) => join(dir, n);

function make(name: string, ...args: string[]): string {
	const out = file(name);
	const src = ['-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=6'];
	const r = spawnSync(TEST_FFMPEG, ['-v', 'error', '-y', ...src, ...args, out], { encoding: 'utf8' });
	if (r.status !== 0) throw new Error(r.stderr);
	return out;
}

const probe = (f: string, ...args: string[]) =>
	spawnSync(TEST_FFPROBE, ['-v', 'error', '-select_streams', 'v:0', ...args, '-of', 'csv=p=0', f], {
		encoding: 'utf8',
		maxBuffer: 1 << 28,
	})
		.stdout.trim()
		.split('\n')
		.map((l) => l.split(','));

let bframes: string;
let intra: string;
beforeAll(() => {
	bframes = make('b.mp4', '-c:v', 'mpeg4', '-bf', '2', '-g', '30');
	intra = make('i.mov', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p');
});

describe('MP4 video index', () => {
	it('gives the times and key flags ffprobe reads from the packets', async () => {
		const faststart = make('f.mp4', '-c:v', 'mpeg4', '-bf', '2', '-g', '12', '-movflags', '+faststart');
		for (const f of [bframes, intra, faststart]) {
			const index = (await readMp4VideoIndex(f))!;
			const packets = probe(f, '-show_entries', 'packet=pts_time,flags');
			expect(index.times.length).toBe(packets.length);
			packets.forEach(([t, flags], i) => {
				expect(index.times[i]).toBeCloseTo(Number(t), 5);
				expect(index.key[i]).toBe(flags!.startsWith('K') ? 1 : 0);
			});
		}
	});

	it('leaves files FFmpeg times or drops differently to ffprobe', async () => {
		const copy = (name: string, args: string[]) => {
			const r = spawnSync(TEST_FFMPEG, ['-v', 'error', '-y', ...args, file(name)], { encoding: 'utf8' });
			if (r.status !== 0) throw new Error(r.stderr);
			return file(name);
		};
		const fragmented = make('frag.mp4', '-c:v', 'mpeg4', '-movflags', 'frag_keyframe+empty_moov');
		const trimmed = copy('trim.mp4', ['-ss', '1.5', '-i', bframes, '-c', 'copy']);
		const truncated = file('cut.mp4');
		const whole = readFileSync(make('cutme.mp4', '-c:v', 'mpeg4', '-movflags', '+faststart'));
		writeFileSync(truncated, whole.subarray(0, whole.length - 2000));
		for (const f of [fragmented, trimmed, truncated]) expect(await readMp4VideoIndex(f)).toBeNull();
	});

	it('never throws or hangs on damaged files', async () => {
		const good = readFileSync(bframes);
		const at = good.indexOf('moov');
		const bad = file('bad.mp4');
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.tuple(fc.nat(good.length - at - 1), fc.nat(255)), { minLength: 1, maxLength: 8 }),
				async (edits) => {
					const b = Buffer.from(good);
					for (const [o, v] of edits) b[at + o] = v;
					writeFileSync(bad, b);
					const index = await readMp4VideoIndex(bad);
					if (index) expect(index.times.length).toBe(index.key.length);
				},
			),
			{ numRuns: 300 },
		);
	});
});

describe('keyframes without decoding', () => {
	it('are the ones the decoder finds, in MP4 and in Matroska', async () => {
		const ff = new Ffmpeg({ ffmpeg: TEST_FFMPEG, ffprobe: TEST_FFPROBE });
		for (const f of [bframes, make('k.mkv', '-c:v', 'mpeg4', '-bf', '2', '-g', '30')]) {
			const decoded = probe(f, '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time');
			const index = (await videoIndex(ff, f))!;
			const keys = Array.from(index.times).filter((_, i) => index.key[i]);
			expect(keys.map((t) => Number(t.toFixed(6))).sort((a, b) => a - b)).toEqual(
				decoded.map(([t]) => Number(t)),
			);
		}
	});
});

describe('sparse filmstrip decode', () => {
	const index = (seconds: number, gop: number): VideoIndex => {
		const times = Array.from({ length: seconds * 30 }, (_, i) => i / 30);
		return { times, key: times.map((_, i) => (i % gop === 0 ? 1 : 0)), allKey: gop === 1 };
	};

	it('decodes keyframes only when they are as dense as the tiles', () => {
		expect(sparseDecode(index(600, 60), 3, 200, true)).toEqual(['-discard:v', 'nokey']);
		expect(sparseDecode(index(600, 240), 3, 200, true)).toBeNull();
		// the last keyframe (40 s) is too early for the last tile (≥ 49.5 s)
		expect(sparseDecode(index(60, 400), 11, 6, true)).toBeNull();
	});

	it('drops the unseen frames of intra-only video only where FFmpeg can', () => {
		expect(sparseDecode(index(10, 1), 1, 10, true)?.[0]).toBe('-bsf:v');
		expect(sparseDecode(index(10, 1), 1, 10, false)).toBeNull();
	});
});
