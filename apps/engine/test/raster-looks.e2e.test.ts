// Every factory look and title template without a browser's text: letters by jasper-raster, the look by the frame program (in
// a plain WebGL2 executor), against a Remotion still of the same document, which is what the Program monitor draws.
//   REMOTION_E2E=1 pnpm exec vitest run apps/engine/test/raster-looks.e2e.test.ts
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BakeRequest, encodeRange, planRange } from '@jasper/frame-program';
import {
	buildRenderSnapshot,
	FACTORY_LOOKS,
	FACTORY_TEMPLATES,
	type FxPixels,
	type RenderSnapshot,
} from '@jasper/project';
import type { Rgba8 } from '@jasper/testkit';
import { bundleForBrowser, findChrome, SWIFTSHADER_ARGS } from '@jasper/testkit/browser';
import { decodePng } from '@jasper/testkit/png';
import { type Browser, chromium, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RunningEngine, startEngine } from '../src/index.ts';
import type { RasterService } from '../src/raster/service.ts';
import { resolveNativeBinary } from '../src/tools/native-binary.ts';
import { coreServices } from '../src/tools/services.ts';
import { DocBuilder, tempAppdir } from './helpers.ts';
import { compare } from './raster/draw.ts';

const enabled = process.env.REMOTION_E2E === '1' && resolveNativeBinary('raster').path !== null;
const EXECUTOR = '../../../packages/compositions/test/frame-program-gl/entry.ts';
const BACKDROP = { type: 'clip.addSolid', at: 0, duration: 150, track: 'V1', color: [0.12, 0.14, 0.2, 1] };
/** Its lines leave from the middle of the letters' alpha: one faint edge pixel moves all of them by up to a pixel. */
const FLOORS: Record<string, number> = { 'look.manga-impact': 0.9 };
/** A bevel traced from slightly other edge pixels has other facets, and polished metal shows them. */
const SOLID = 0.94;

/** A title whose letters rise. */
function lookOn(lookId: string): DocBuilder {
	const d = new DocBuilder('hd-720p-30');
	const style = { sizePx: 140, fill: [1, 1, 1, 1], align: 'center', weight: 700 };
	const { refs } = d.tx([
		BACKDROP,
		{
			type: 'clip.addText',
			at: 0,
			duration: 60,
			track: 'V2',
			content: { text: 'LEVEL UP', style },
			box: { width: 900, height: 220, autoSize: 'none' },
			ref: '$t',
		},
		{ type: 'look.apply', clipIds: ['$t'], lookId, seed: 4242 },
		{ type: 'textAnimator.add', clipId: '$t', properties: ['position'], ref: '$a' },
	]);
	const target = ['clip', refs.$t!, 'textAnimators', refs.$a!, 'properties', 'position'];
	d.tx([
		{ type: 'keyframe.add', target, at: { frames: 0 }, value: [0, -40] },
		{ type: 'keyframe.add', target, at: { frames: 59 }, value: [0, 30] },
	]);
	return d;
}

function template(templateId: string): DocBuilder {
	const d = new DocBuilder('hd-720p-30');
	d.tx([BACKDROP, { type: 'title.insertTemplate', templateId, at: 0 }]);
	return d;
}

describe.runIf(enabled)(
	'title looks on letters of the rasteriser (REMOTION_E2E=1)',
	{ timeout: 120_000 },
	() => {
		let engine: RunningEngine;
		let browser: Browser;
		let page: Page;
		beforeAll(async () => {
			const appdir = tempAppdir('jasper-raster-looks-');
			engine = await startEngine({ appdir, port: 0, insecure: true, dev: true, env: { ...process.env } });
			browser = await chromium.launch({ executablePath: findChrome()!, args: SWIFTSHADER_ARGS });
			page = await browser.newPage();
			const here = dirname(fileURLToPath(import.meta.url));
			await page.addScriptTag({ content: await bundleForBrowser(join(here, EXECUTOR)) });
		}, 600_000);
		afterAll(async () => {
			await browser?.close();
			await engine?.stop();
		});

		const snapshotOf = (d: DocBuilder): RenderSnapshot => {
			const { fonts, signer } = coreServices(engine.app);
			return buildRenderSnapshot(d.doc, d.seqId, {
				resolveMedia: () => null,
				resolveFont: (font, weight, italic) => {
					const face = fonts.resolve(font.family, weight, italic);
					return face && signer.signUrl(`http://127.0.0.1:${engine.port}`, face.url);
				},
			});
		};

		async function program(doc: RenderSnapshot, frame: number): Promise<Rgba8> {
			const output = join(tempAppdir('jasper-raster-looks-ref-'), 'still.png');
			const options = { isPreview: false, useProxies: false, transparentBackground: false };
			const { signal } = new AbortController();
			await coreServices(engine.app).remotion.renderStill({
				inputProps: { doc, options },
				output,
				frame,
				signal,
			});
			return decodePng(readFileSync(output));
		}

		async function ours(doc: RenderSnapshot, frame: number): Promise<Rgba8> {
			const raster = engine.app.jasper.services.raster as RasterService;
			const bakes = await raster.planner(doc);
			const drawn = new Map<string, { width: number; height: number; pixels: Uint8Array }[]>();
			const draw = (requests: BakeRequest[]) =>
				raster.bake(requests, (i, frames) => {
					if ('refused' in frames) throw new Error(frames.refused.detail);
					drawn.set(requests[i]!.key, frames);
				});
			// Letters in 3D are traced from their pictures: planning asks for those, then starts again.
			const wanted: BakeRequest[] = [];
			const baked = (request: BakeRequest, index: number): FxPixels | null => {
				const p = drawn.get(request.key)?.[index];
				if (!p) wanted.push(request);
				return p
					? { width: p.width, height: p.height, data: new Uint8ClampedArray(p.pixels), key: request.key }
					: null;
			};
			const plan = () => planRange(doc, { start: frame, end: frame + 1, bakes, assets: { baked } });
			let range = plan();
			if (wanted.length) {
				await draw(wanted);
				range = plan();
			}
			const { sources, unsupported } = range.frames[0]!;
			if (unsupported.length) throw new Error(unsupported.map((u) => `${u.feature}: ${u.detail}`).join('; '));
			const requests = range.tables.bakes;
			await draw(requests);
			const pictures: Record<string, { width: number; height: number; rgba: string }> = {};
			for (const { source, index } of sources) {
				const s = range.tables.sources[source]!;
				if (s.kind !== 'baked') continue;
				const { width, height, pixels } = drawn.get(requests[s.bake]!.key)![index]!;
				pictures[`${source}:${index}`] = { width, height, rgba: Buffer.from(pixels).toString('base64') };
			}
			const bytes = Buffer.from(encodeRange(range)).toString('base64');
			// biome-ignore lint/suspicious/noExplicitAny: the page's own function
			const run = ([b, p]: [string, typeof pictures]) => (globalThis as any).runFrames(b, p);
			const [image] = await page.evaluate(run, [bytes, pictures] as [string, typeof pictures]);
			return { ...range.header, data: new Uint8Array(Buffer.from(image, 'base64')) };
		}

		it.each([
			...FACTORY_LOOKS.map((l) => ({ id: l.libraryId, make: lookOn, frame: 20, floor: 0.985 })),
			...FACTORY_TEMPLATES.map((t) => ({
				id: t.id,
				make: template,
				frame: 45,
				floor: t.category === '3d' ? SOLID : 0.985,
			})),
		])('$id', async ({ id, make, frame, floor }) => {
			const doc = snapshotOf(make(id));
			const d = compare(await program(doc, frame), await ours(doc, frame));
			expect(d.ssim, JSON.stringify(d)).toBeGreaterThan(FLOORS[id] ?? floor);
		});
	},
);
