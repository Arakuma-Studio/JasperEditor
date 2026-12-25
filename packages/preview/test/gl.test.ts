// @vitest-environment node
// Decoded frames become the RGB of the matrix equation on their exact code values, and opacity is their stored one.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VideoColor } from '@jasper/frame-program';
import { bundleForBrowser, findChrome, SWIFTSHADER_ARGS } from '@jasper/testkit/browser';
import { type Browser, chromium, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const CHROME = findChrome();
const [W, H] = [8, 6];
/** Every code value once somewhere, chroma in the middle of its samples. */
const Y = Uint8Array.from({ length: W * H }, (_, i) => (i * 37 + 16) % 256);
const U = Uint8Array.from({ length: (W * H) / 4 }, (_, i) => 100 + i * 5);
const V = Uint8Array.from({ length: (W * H) / 4 }, (_, i) => 160 - i * 6);
const A = Uint8Array.from({ length: W * H }, (_, i) => (i * 5) % 256);

/** The reference in doubles: bilinear chroma with its samples left of the middle of two rows. */
function expected(color: VideoColor, alpha: boolean): number[] {
	const [kr, kb] = color.matrix === 'bt601' ? [0.299, 0.114] : [0.2126, 0.0722];
	const tv = color.range === 'tv';
	const at = (p: Uint8Array, x: number, y: number) =>
		p[Math.max(0, Math.min(2, y)) * 4 + Math.max(0, Math.min(3, x))]!;
	const chroma = (p: Uint8Array, x: number, y: number) => {
		const [u, v] = [x / 2, (y + 0.5) / 2 - 0.5];
		const [i, j] = [Math.floor(u), Math.floor(v)];
		const mix = (a: number, b: number, k: number) => a + (b - a) * k;
		return mix(
			mix(at(p, i, j), at(p, i + 1, j), u - i),
			mix(at(p, i, j + 1), at(p, i + 1, j + 1), u - i),
			v - j,
		);
	};
	const out: number[] = [];
	for (let y = 0; y < H; y++)
		for (let x = 0; x < W; x++) {
			const l = tv ? (Y[y * W + x]! - 16) / 219 : Y[y * W + x]! / 255;
			const [b, r] = [U, V].map((p) => (chroma(p, x, y) - 128) / (tv ? 224 : 255)) as [number, number];
			const red = l + 2 * (1 - kr) * r;
			const blue = l + 2 * (1 - kb) * b;
			const green = (l - kr * red - kb * blue) / (1 - kr - kb);
			const a = alpha ? A[y * W + x]! / 255 : 1;
			for (const c of [red, green, blue]) out.push(Math.max(0, Math.min(1, c)) * a * 255);
			out.push(a * 255);
		}
	return out;
}

describe.runIf(CHROME)('drawing', () => {
	let browser: Browser;
	let page: Page;
	beforeAll(async () => {
		const script = await bundleForBrowser(join(here, 'gl.entry.ts'));
		browser = await chromium.launch({ executablePath: CHROME!, args: SWIFTSHADER_ARGS });
		page = await browser.newPage();
		await page.addScriptTag({ content: script });
	}, 60_000);
	afterAll(() => browser?.close());

	it.each([
		['BT.709 limited', 'bt709', 'tv', false],
		['BT.601 full', 'bt601', 'pc', false],
		['BT.709 limited with opacity', 'bt709', 'tv', true],
	] as const)('%s', async (_, matrix, range, alpha) => {
		const color: VideoColor = { matrix, range, bitDepth: 8, siting: 'left' } as VideoColor;
		const planes = [Y, U, V, ...(alpha ? [A] : [])].flatMap((p) => [...p]);
		const got = await page.evaluate((a) => globalThis.toPixels(a), { planes, w: W, h: H, alpha, color });
		const want = expected(color, alpha);
		const off = got.map((v, i) => Math.abs(v - want[i]!));
		// (half a code of rounding, and the 8 bits a graphics card gives a colour)
		expect(Math.max(...off)).toBeLessThanOrEqual(0.51);
	});

	it('a stand-in leaves nothing behind when the right picture comes', async () => {
		expect(await page.evaluate(() => globalThis.standInThenRight())).toEqual([
			[255, 0, 0, 255],
			[0, 255, 0, 255],
		]);
	});

	it('a sequence without a background keeps what its frames leave open; any other one is opaque', async () => {
		expect(await page.evaluate(() => globalThis.shown(true))).toEqual([
			[100, 0, 0, 128],
			[0, 0, 0, 0],
		]);
		expect(await page.evaluate(() => globalThis.shown(false))).toEqual([
			[100, 0, 0, 255],
			[0, 0, 0, 255],
		]);
	});
});
