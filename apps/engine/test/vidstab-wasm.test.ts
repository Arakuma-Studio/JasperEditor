import { afterAll, expect, it } from 'vitest';
import { DetectPool, WarpPool } from '../src/processing/proc/vidstab/pool.ts';
import { loadVidstabModule } from '../src/processing/proc/vidstab/wasm.ts';

const pools: (WarpPool | DetectPool)[] = [];
afterAll(async () => {
	await Promise.all(pools.map((pool) => pool.close()));
});

it('moves full-depth RGB pixels by an integer camera translation across worker bands', async () => {
	// A regression can flip either axis, swap channels, truncate to 8 bit, or corrupt rows at band edges.
	const width = 17;
	const height = 11;
	const pixel = (x: number, y: number, channel: number) => 1000 + y * 4000 + x * 101 + channel * 313;
	const input = new Uint16Array(width * height * 3);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++)
			for (let channel = 0; channel < 3; channel++)
				input[(y * width + x) * 3 + channel] = pixel(x, y, channel);
	const output = input.slice();
	const pool = await WarpPool.create(await loadVidstabModule(), 3);
	pools.push(pool);
	await pool.warp(output, width, height, { x: 2, y: -1, alpha: 0, zoom: 0 }, 1);
	for (let y = 0; y < height - 1; y++)
		for (let x = 2; x < width; x++)
			for (let channel = 0; channel < 3; channel++)
				expect(output[(y * width + x) * 3 + channel]).toBe(pixel(x - 2, y + 1, channel));
});

it('detects the same motions in worker chunks as in one pass', async () => {
	const size = { width: 320, height: 180 };
	// a textured plane that pans by a different amount every frame, over three chunks and a part of one
	const frame = (i: number) => {
		const luma = new Uint8Array(size.width * size.height);
		const dx = Math.round(9 * Math.sin(i / 3));
		const dy = Math.round(5 * Math.cos(i / 2));
		for (let y = 0; y < size.height; y++)
			for (let x = 0; x < size.width; x++)
				luma[y * size.width + x] =
					128 +
					60 * Math.sin((x + dx) / 7) * Math.cos((y + dy) / 5) +
					50 * Math.sin((x + dx + 2 * (y + dy)) / 13);
		return luma;
	};
	const module = await loadVidstabModule();
	const detect = async (threads: number) => {
		const pool = await DetectPool.create(module, threads, size, {
			shakiness: 5,
			accuracy: 15,
			stepSize: 4,
			minContrast: 0.2,
		});
		pools.push(pool);
		for (let i = 0; i < 53; i++) await pool.add(frame(i));
		return pool.finish();
	};
	const whole = await detect(1);
	expect(whole).toHaveLength(53);
	expect(whole.slice(1).every((m) => m.length > 0)).toBe(true);
	expect(await detect(3)).toEqual(whole);
});
