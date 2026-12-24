// Fast capture of web content (docs/wp-notes/web-capture.md): what does not need a browser. The pages are in
// web-capture-pages.test.ts.
import { appendFile, readFile, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { CborSplitter, type CdpValue, decodeCbor, encodeCbor } from '../src/web-capture/cdp.ts';
import { PicturePacker } from '../src/web-capture/pack.ts';
import { normaliseSpans } from '../src/web-capture/service.ts';
import { decodeIndex, encodeIndex, FrameStore, NO_PICTURE } from '../src/web-capture/store.ts';
import { tempAppdir } from './helpers.ts';

const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v));

describe('the debugging pipe', () => {
	it('reads back any message, however the pipe cuts it, and refuses damaged ones without hanging', () => {
		const messages = fc.array(fc.dictionary(fc.string(), fc.jsonValue() as fc.Arbitrary<CdpValue>), {
			minLength: 1,
			maxLength: 4,
		});
		fc.assert(
			fc.property(messages, fc.integer({ min: 1, max: 50 }), (list, cut) => {
				const bytes = Buffer.concat(list.map(encodeCbor));
				const splitter = new CborSplitter();
				const got: Buffer[] = [];
				for (let i = 0; i < bytes.length; i += cut) got.push(...splitter.push(bytes.subarray(i, i + cut)));
				expect(got.map((b) => plain(decodeCbor(b)))).toEqual(plain(list));
			}),
			{ numRuns: 150 },
		);
		fc.assert(
			fc.property(fc.uint8Array({ maxLength: 200 }), (junk) => {
				try {
					decodeCbor(Buffer.from(junk));
				} catch (e) {
					expect(e).toBeInstanceOf(Error);
				}
			}),
		);
	});
});

/** A PNG whose row `y` uses filter `filters[y % n]`. */
function png(px: Uint8Array, w: number, h: number, filters: readonly number[], bpp = 4): Buffer {
	const stride = w * bpp;
	const raw = Buffer.alloc((stride + 1) * h);
	const at = (y: number, i: number) => (y < 0 || i < 0 ? 0 : px[y * stride + i]!);
	for (let y = 0; y < h; y++) {
		const f = filters[y % filters.length]!;
		raw[y * (stride + 1)] = f;
		for (let i = 0; i < stride; i++) {
			const [a, b, c] = [at(y, i - bpp), at(y - 1, i), i < bpp ? 0 : at(y - 1, i - bpp)];
			const p = a + b - c;
			const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
			const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			raw[y * (stride + 1) + 1 + i] = at(y, i) - [0, a, b, (a + b) >> 1, paeth][f]!;
		}
	}
	const chunk = (type: string, data: Buffer) => {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(data.length, 0);
		head.write(type, 4, 'latin1');
		return Buffer.concat([head, data, Buffer.alloc(4)]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(w, 0);
	ihdr.writeUInt32BE(h, 4);
	ihdr.set([8, bpp === 4 ? 6 : 2, 0, 0, 0], 8);
	const z = deflateSync(raw);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', z.subarray(0, z.length >> 1)),
		chunk('IDAT', z.subarray(z.length >> 1)),
		chunk('IEND', Buffer.alloc(0)),
	]);
}

describe('stored pictures', () => {
	const packer = new PicturePacker(1);
	afterAll(() => packer.close());

	it('gives back the premultiplied bytes Chrome had, for every colour and alpha, and only the painted box', async () => {
		// Column = premultiplied value c, row = alpha a: Skia divides by alpha for the PNG (c <= a).
		const w = 256;
		const h = 256;
		const px = new Uint8Array((w + 3) * (h + 5) * 4);
		for (let a = 0; a < h; a++)
			for (let c = 0; c <= a; c++) {
				const o = ((a + 2) * (w + 3) + c + 1) * 4;
				const v = a ? Math.round((c * 255) / a) : 0;
				px.set([v, a ? Math.round((((c * 7) % (a + 1)) * 255) / a) : 0, v, a], o);
			}
		const dir = join(tempAppdir(), 'one');
		const shape = { width: w + 3, height: h + 5, fps: { num: 30, den: 1 }, frameCount: 1 };
		const store = await FrameStore.open(dir, shape);
		const n = await store.add(
			'0'.repeat(32),
			await packer.pack(png(px, w + 3, h + 5, [0, 1, 2, 3, 4]), w + 3, h + 5),
		);
		// (the row of alpha 0 is empty: the box begins at alpha 1)
		const p = store.index.pictures[n]!;
		expect(p).toMatchObject({ x: 1, y: 3, w: 256, h: 255 });
		const got = await store.pixels(n);
		let wrong = 0;
		for (let a = 1; a < h; a++)
			for (let c = 0; c <= a; c++) {
				const o = ((a - 1) * p.w + c) * 4;
				if (got[o] !== c || got[o + 1] !== (c * 7) % (a + 1) || got[o + 2] !== c || got[o + 3] !== a) wrong++;
			}
		expect(wrong).toBe(0);
		await store.close();
	});

	it('takes pictures without alpha, empty ones, and refuses what is not a picture of the page', async () => {
		const rgb = new Uint8Array(5 * 4 * 3).map((_, i) => i * 3);
		const opaque = await packer.pack(png(rgb, 5, 4, [4, 2], 3), 5, 4);
		expect(opaque).toMatchObject({ x: 0, y: 0, w: 5, h: 4 });
		expect(await packer.pack(png(new Uint8Array(80), 5, 4, [2]), 5, 4)).toMatchObject({ w: 0, h: 0 });
		await expect(packer.pack(png(rgb, 5, 4, [0], 3), 6, 4)).rejects.toThrow(/5x4, not 6x4/);
		await expect(packer.pack(Buffer.from('<html>'), 5, 4)).rejects.toThrow(/not a PNG/);
	});
});

describe('the frame store', () => {
	const shape = { width: 64, height: 32, fps: { num: 60000, den: 1001 }, frameCount: 5 };
	const picture = (v: number) => ({
		x: 1,
		y: 2,
		w: 2,
		h: 1,
		codec: 0 as const,
		data: new Uint8Array(8).fill(v),
	});

	it('keeps what a finished capture wrote when the next one is cut off, and starts empty after damage', async () => {
		const dir = join(tempAppdir(), 'store');
		const a = await FrameStore.open(dir, shape);
		a.setFrame(3, await a.add('a'.repeat(32), picture(7)));
		a.setFrame(4, await a.add('a'.repeat(32), picture(7)));
		await a.flush();
		await a.close();
		// A later capture died after writing pixels, before its index.
		await appendFile(join(dir, 'pictures.bin'), Buffer.alloc(100, 9));
		const b = await FrameStore.open(dir, shape);
		expect([0, 1, 2, 3, 4].map((f) => b.has(f))).toEqual([false, false, false, true, true]);
		b.setFrame(0, await b.add('b'.repeat(32), picture(8)));
		await b.flush();
		await b.close();
		const c = (await FrameStore.load(dir))!;
		expect([...c.index.frames]).toEqual([1, NO_PICTURE, NO_PICTURE, 0, 0]);
		expect([...(await c.pixels(0))]).toEqual(Array(8).fill(7));
		expect([...(await c.pixels(1))]).toEqual(Array(8).fill(8));
		await truncate(join(dir, 'pictures.bin'), 4);
		expect(await FrameStore.load(dir)).toBeNull();
		expect((await FrameStore.open(dir, shape)).index.pictures).toEqual([]);
	});

	it('refuses an index with any damaged byte that would send a reader outside its files', async () => {
		const dir = join(tempAppdir(), 'store');
		const a = await FrameStore.open(dir, shape);
		a.setFrame(2, await a.add('a'.repeat(32), picture(1)));
		await a.flush();
		await a.close();
		const good = await readFile(join(dir, 'index.bin'));
		expect(encodeIndex(decodeIndex(good))).toEqual(good);
		fc.assert(
			fc.property(fc.nat(good.length - 1), fc.integer({ min: 1, max: 255 }), (at, x) => {
				const bad = Buffer.from(good);
				bad[at]! ^= x;
				let i: ReturnType<typeof decodeIndex>;
				try {
					i = decodeIndex(bad);
				} catch {
					return;
				}
				for (const f of i.frames) expect(f === NO_PICTURE || f < i.pictures.length).toBe(true);
				for (const p of i.pictures) {
					expect(p.offset + p.size).toBeLessThanOrEqual(i.dataBytes);
					expect(p.x + p.w <= i.width && p.y + p.h <= i.height).toBe(true);
				}
			}),
		);
		await writeFile(join(dir, 'index.bin'), good.subarray(0, good.length - 1));
		expect(await FrameStore.load(dir)).toBeNull();
	});
});

it('joins and clips the wanted ranges', () => {
	expect(
		normaliseSpans(
			[
				{ start: 8, end: 12 },
				{ start: -3, end: 2 },
				{ start: 2, end: 4 },
				{ start: 5, end: 5 },
				{ start: Number.NaN, end: 3 },
			],
			10,
		),
	).toEqual([
		{ start: 0, end: 4 },
		{ start: 8, end: 10 },
	]);
});
