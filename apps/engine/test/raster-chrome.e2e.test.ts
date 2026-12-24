// The style suite drawn by jasper-raster against the same clips drawn by the product's layer components in Chrome.
//   JASPER_RASTER_ORACLE=1 pnpm exec vitest run apps/engine/test/raster-chrome.e2e.test.ts
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { animations, animators, captions, plainText, shapes, typography } from './raster/cases.ts';
import { type ChromeOracle, startChromeOracle } from './raster/chrome.ts';
import { compare, drawCase, startRaster } from './raster/draw.ts';

/** Chrome puts each slanted letter on a whole pixel; the rasteriser puts it where the layout says. */
const FLOORS: Record<string, number> = { faux: 0.96 };

describe.runIf(process.env.JASPER_RASTER_ORACLE === '1')('jasper-raster against Chrome', () => {
	const raster = startRaster();
	let chrome: ChromeOracle;
	beforeAll(async () => {
		chrome = await startChromeOracle();
	}, 120_000);
	afterAll(async () => {
		raster.close();
		await chrome?.close();
	});

	it.each([...plainText, ...typography, ...captions, ...shapes, ...animations, ...animators])(
		'$name',
		async (c) => {
			const { picture, image } = await drawCase(raster, c);
			const d = compare(await chrome.picture(c, picture.rect), image);
			expect(d.ssim, JSON.stringify(d)).toBeGreaterThan(FLOORS[c.name] ?? 0.985);
		},
	);
});
