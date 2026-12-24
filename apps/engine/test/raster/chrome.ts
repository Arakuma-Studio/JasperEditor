// The raster oracle: pictures and character boxes of clips as Chrome makes them with the product's layer components, to
// compare with what jasper-raster draws.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MediaHandle, RenderSnapshot, RenderVisualClip } from '@jasper/project';
import { decodePng, type Rgba8 } from '@jasper/testkit';
import { bundleForBrowser, findChrome } from '@jasper/testkit/browser';
import { chromium } from '@playwright/test';
import { FontCatalogService } from '../../src/fonts/catalog.ts';

export type OracleCase = {
	name: string;
	clip: Pick<RenderVisualClip, 'clipId' | 'kind' | 'duration' | 'source' | 'intrinsicBox'>;
	fonts: RenderSnapshot['fonts'];
	/** Clip-local frame and content time (flicks). */
	local?: number;
	content?: number;
	/** What `clip` shows, its document in a `data:` URL. */
	media?: MediaHandle;
};

export type Cells = ([left: number, width: number, top: number, height: number] | null)[];

export type ChromeOracle = {
	page: import('@playwright/test').Page;
	/** Straight-alpha RGBA of `rect` (layer px). */
	picture(c: OracleCase, rect: [number, number, number, number]): Promise<Rgba8>;
	cells(c: OracleCase): Promise<Cells>;
	close(): Promise<void>;
};

/** Room for what a layer draws left of and above its box. */
const MARGIN = 512;
const SIZE = { width: 2560, height: 1600 };

export async function startChromeOracle(args: string[] = []): Promise<ChromeOracle> {
	const chrome = findChrome();
	if (!chrome) throw new Error('Chrome was not found (JASPER_BROWSER_EXECUTABLE)');
	const catalog = new FontCatalogService({});
	const script = await bundleForBrowser(
		join(
			dirname(fileURLToPath(import.meta.url)),
			'../../../../packages/compositions/test/raster-oracle/page.tsx',
		),
	);
	const server = createServer((req, res) => {
		const url = decodeURIComponent((req.url ?? '/').split('?')[0]!);
		if (url === '/page.js') return res.end(script);
		if (url.startsWith('/fonts/')) {
			const file = catalog.filePath(url.slice('/fonts/'.length));
			return file ? res.end(readFileSync(file)) : res.writeHead(404).end();
		}
		res.setHeader('content-type', 'text/html;charset=utf-8');
		res.end(
			'<!doctype html><style>html,body{margin:0;background:transparent}</style><div id="root"></div><script src="/page.js"></script>',
		);
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const browser = await chromium.launch({
		executablePath: chrome,
		args: ['--force-color-profile=srgb', '--disable-lcd-text', '--font-render-hinting=none', ...args],
	});
	const page = await browser.newPage({ viewport: SIZE });
	const errors: string[] = [];
	page.on('pageerror', (e) => errors.push(e.message));
	page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
	await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
	const cdp = await page.context().newCDPSession(page);
	await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
	const show = async (c: OracleCase) => {
		// biome-ignore lint/suspicious/noExplicitAny: the page's own object
		await page.evaluate(([k, m]) => (window as any).oracle.show(k, m), [c, MARGIN] as const);
		if (errors.length) throw new Error(`${c.name}: ${errors.splice(0).join('; ')}`);
	};
	return {
		page,
		async picture(c, [x, y, width, height]) {
			await show(c);
			const shot = await cdp.send('Page.captureScreenshot', {
				format: 'png',
				clip: { x: x + MARGIN, y: y + MARGIN, width, height, scale: 1 },
				fromSurface: true,
				optimizeForSpeed: true,
			});
			return decodePng(Buffer.from(shot.data, 'base64'));
		},
		async cells(c) {
			await show(c);
			// biome-ignore lint/suspicious/noExplicitAny: the page's own object
			return page.evaluate((m) => (window as any).oracle.cells(m), MARGIN);
		},
		async close() {
			await browser.close();
			server.close();
		},
	};
}
