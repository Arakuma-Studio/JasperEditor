import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { encodePng, rgba8 } from '../../../packages/testkit/src/index.ts';
import { requireTool } from '../../../packages/testkit/src/oracle.ts';
import { compareFrames, noWorse, pictureFailures } from './compare.ts';
import { type DocSequence, pickFrames, pickRanges } from './features.ts';
import { frameFile } from './manifest.ts';
import { comparePictures, compareSound } from './metrics.ts';

const dir = mkdtempSync(join(tmpdir(), 'x100-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A textured picture; `f` changes a pixel's value. */
function picture(f: (v: number, x: number, y: number) => number = (v) => v, w = 320, h = 180) {
	const img = rgba8(w, h);
	for (let y = 0; y < h; y++)
		for (let x = 0; x < w; x++)
			for (let c = 0; c < 4; c++)
				img.data[(y * w + x) * 4 + c] =
					c === 3
						? 255
						: Math.max(0, Math.min(255, f(Math.round(128 + 90 * Math.sin((x * (c + 2)) / 9 + y / 7)), x, y)));
	return img;
}

describe('x100 comparator', () => {
	it('reads the SSIM ffmpeg reads, and nothing where pictures are the same', (ctx) => {
		const ffmpeg = requireTool('ffmpeg', 'x100 comparator', ctx);
		if (!ffmpeg) return;
		const [a, b] = [picture(), picture((v, x, y) => v + ((x * 7 + y * 13) % 23) - 11)];
		writeFileSync(join(dir, 'a.png'), encodePng(a));
		writeFileSync(join(dir, 'b.png'), encodePng(b));
		const planes = 'scale=out_color_matrix=bt709,format=yuv444p';
		const graph = `[0:v]${planes}[a];[1:v]${planes}[b];[a][b]ssim`;
		const r = spawnSync(
			ffmpeg,
			['-i', join(dir, 'a.png'), '-i', join(dir, 'b.png'), '-filter_complex', graph, '-f', 'null', '-'],
			{ encoding: 'utf8' },
		);
		const all = Number(/SSIM .*All:([\d.]+)/.exec(r.stderr)?.[1]);
		const m = comparePictures(a, b);
		expect(m.ssim).toBeCloseTo(all, 4);
		expect(comparePictures(a, a)).toMatchObject({
			ssim: 1,
			max: 0,
			psnr: Number.POSITIVE_INFINITY,
			within3: 1,
		});
		expect(pictureFailures(m, 'exact')).toHaveLength(1);
	});

	it('fails a frame that lacks a subtitle although its whole-frame SSIM is high', () => {
		const flat = () => 90;
		const text = (_: number, x: number, y: number) =>
			y >= 150 && y < 162 && x > 130 && x < 190 && (x >> 2) % 2 ? 255 : 90;
		const m = comparePictures(picture(text), picture(flat));
		expect(m.ssim).toBeGreaterThan(0.95);
		expect(m.worstTile.y).toBeGreaterThanOrEqual(128);
		expect(pictureFailures(m, 'parity').join()).toContain('over 24/255');
	});

	it('takes a known difference for no worse, never a larger one', () => {
		const at = (k: number) =>
			comparePictures(
				picture(),
				picture((v, x) => v + (x % 40 === 0 ? k : 0)),
			);
		expect(noWorse(at(30), at(30))).toBe(true);
		expect(noWorse(at(60), at(30))).toBe(false);
	});

	it('fails a candidate folder that lacks a reference frame', async (ctx) => {
		if (!requireTool('ffmpeg', 'x100 comparator', ctx)) return;
		const [ref, cand] = [mkdtempSync(join(dir, 'ref-')), mkdtempSync(join(dir, 'cand-'))];
		for (const f of [3, 9]) writeFileSync(join(ref, frameFile(f)), encodePng(picture()));
		writeFileSync(join(cand, frameFile(3)), encodePng(picture()));
		const r = await compareFrames({ ref, cand, profile: 'exact', worst: 1 });
		expect(r).toMatchObject({ pass: false, compared: 1, missing: [9] });
	});

	it('finds a delay and a gain in sound', () => {
		const rate = 8000;
		const x = Float32Array.from({ length: rate * 6 }, (_, i) => 0.3 * Math.sin(i ** 1.3 / 50));
		const late = Float32Array.from({ length: x.length }, (_, i) => (x[i - 34] ?? 0) * 0.5);
		const stereo = (m: Float32Array) => Float32Array.from({ length: m.length * 2 }, (_, i) => m[i >> 1]!);
		const m = compareSound(stereo(x), stereo(late), 2, rate);
		expect(m.lag.map((l) => l.samples)).toEqual([34, 34, 34]);
		expect(m.gainDb).toBeCloseTo(-6.02, 1);
		expect(compareSound(stereo(x), stereo(x), 2, rate).peakError).toBe(0);
	});
});

describe('x100 picks', () => {
	const clip = (
		id: string,
		trackId: string,
		kind: string,
		start: number,
		duration: number,
		effects: string[] = [],
	) => ({
		id,
		trackId,
		kind,
		start,
		duration,
		effects: effects.map((effectId) => ({ effectId })),
	});
	const seq: DocSequence = {
		id: 's',
		settings: { width: 16, height: 9, frameRate: { num: 60, den: 1 } },
		videoTracks: [{ id: 'v1' }, { id: 'v2' }, { id: 'off', output: false }],
		clips: Object.fromEntries(
			[
				clip('a', 'v1', 'video', 0, 1000),
				clip('b', 'v1', 'video', 1000, 1000),
				clip('k', 'v2', 'video', 1400, 200, ['jasper.ultra-key']),
				clip('hidden', 'off', 'still', 0, 2000),
			].map((c) => [c.id, c]),
		),
		transitions: {
			t: {
				trackId: 'v1',
				effectId: 'jasper.smooth-slide',
				incomingClipId: 'b',
				duration: 30,
				alignment: 'center',
			},
		},
	};

	it('covers a transition and an effect at every phase, never a hidden track', () => {
		const picks = pickFrames(seq, 20);
		const inside = (from: number, to: number) => picks.filter((p) => p.frame >= from && p.frame < to).length;
		expect(inside(985, 1015)).toBeGreaterThanOrEqual(5);
		expect(inside(1400, 1600)).toBeGreaterThanOrEqual(5);
		expect(picks.some((p) => p.features.includes('layer:still'))).toBe(false);
		expect(pickFrames(seq, 20)).toEqual(picks);
	});

	it('puts a benchmark range where its feature is, inside the sequence', () => {
		const range = pickRanges(seq, 600).find((r) => r.name === 'ultra-key')!;
		expect(range.start).toBeLessThanOrEqual(1400);
		expect(range.end).toBeGreaterThanOrEqual(1600);
		expect(range.end - range.start).toBe(600);
	});
});
