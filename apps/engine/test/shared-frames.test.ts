// The picture and frame buffers of the export's kernels are SharedArrayBuffers, which V8 collects late (their size does
// not press the garbage collector): an export that allocates them per graphic or per clip grew the engine by gigabytes.
// They are reused instead (export/shared-frames.ts).
import { Writable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { SharedFrames } from '../src/export/shared-frames.ts';
import { singleTap } from '../src/export/stream/lowered.ts';
import { planTapStream, type TapMember } from '../src/export/stream/tap-plan.ts';
import { streamTaps } from '../src/export/stream/taps.ts';
import { Ffmpeg } from '../src/tools/ffmpeg.ts';
import { TEST_FFMPEG, TEST_FFPROBE } from './helpers.ts';

const S = 64;
const FRAMES = 2;
const ff = new Ffmpeg({ ffmpeg: TEST_FFMPEG, ffprobe: TEST_FFPROBE });

/** A full-frame graphic: even ones red, odd ones blue. */
const graphic = (i: number): TapMember => ({
	clipId: `c${i}`,
	f0: i * FRAMES,
	f1: (i + 1) * FRAMES,
	pictures: [
		{
			w: S,
			h: S,
			inputs: [['-f', 'lavfi', '-i', `color=c=${i % 2 ? 'blue' : 'red'}:s=${S}x${S}:r=1`]],
			filter: '[0:v]format=rgba',
		},
	],
	frames: Array.from({ length: FRAMES }, () => ({
		rect: [0, 0, S, S] as [number, number, number, number],
		opacity: 1,
		level: 0,
		prog: singleTap([1, 0, 0, 0, 1, 0], [0, 0, S, S], 1),
	})),
});

/** Streams `n` graphics and returns, per frame, whether its middle pixel is red or blue. */
async function stream(n: number): Promise<string[]> {
	const seen: string[] = [];
	const sink = new Writable({
		write(c: Buffer, _enc, cb) {
			const p = (S * (S / 2) + S / 2) * 4;
			expect(c.length).toBe(S * S * 4);
			seen.push(c[p]! > 200 && c[p + 2]! < 50 ? 'red' : c[p + 2]! > 200 && c[p]! < 50 ? 'blue' : 'other');
			setImmediate(cb);
		},
	});
	const plan = planTapStream(
		Array.from({ length: n }, (_, i) => graphic(i)),
		S,
		S,
		{ num: 30, den: 1 },
	);
	await streamTaps(ff, plan, sink, { workers: 2, signal: new AbortController().signal });
	return seen;
}

afterEach(() => vi.unstubAllGlobals());

it('an export with many graphics reuses its buffers, and draws each graphic', async () => {
	let allocated = 0;
	vi.stubGlobal(
		'SharedArrayBuffer',
		class extends SharedArrayBuffer {
			constructor(bytes: number) {
				super(bytes);
				allocated++;
			}
		},
	);
	const expected = (n: number) =>
		Array.from({ length: n * FRAMES }, (_, f) => (Math.floor(f / FRAMES) % 2 ? 'blue' : 'red'));
	expect(await stream(24)).toEqual(expected(24));
	expect(allocated).toBeLessThan(24);
	// the next stream starts from the buffers of the one before
	const first = allocated;
	expect(await stream(24)).toEqual(expected(24));
	expect(allocated - first).toBeLessThan(3);
});

it('keeps no more memory than was in use at once', () => {
	const frames = new SharedFrames();
	const a = frames.take(1000);
	const b = frames.take(1000);
	frames.give(a);
	frames.give(b);
	const held = frames.heldBytes;
	const big = frames.take(1_000_000);
	expect(big.byteLength).toBeGreaterThanOrEqual(1_000_000);
	frames.give(big);
	frames.give(big); // twice: ignored
	const after = frames.heldBytes;
	expect(after).toBeLessThanOrEqual(Math.max(held, big.byteLength));
	// a buffer that was lost is not handed out again
	const lost = frames.take(1_000_000);
	frames.lose(lost);
	expect(frames.take(1_000_000)).not.toBe(lost);
});
