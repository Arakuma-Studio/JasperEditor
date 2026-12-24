// Vector files and animations of the rasteriser: from a clip of a project to its picture, and what it leaves to the browser.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildRenderSnapshot, interpretMediaHandle, type MediaHandle } from '@jasper/project';
import { afterAll, describe, expect, it } from 'vitest';
import type { RasterService } from '../src/raster/service.ts';
import { resolveNativeBinary } from '../src/tools/native-binary.ts';
import { closeApps, DocBuilder, makeApp, register, tempAppdir } from './helpers.ts';
import type { OracleCase } from './raster/chrome.ts';
import { drawCase, startRaster } from './raster/draw.ts';
import { animation, lottieCase, media, pdf, pdfCase, svgCase } from './raster/media-cases.ts';

const bytes = (c: OracleCase) => Buffer.from(c.media!.url.split(',')[1]!, 'base64');

describe.skipIf(resolveNativeBinary('raster').path === null)(
	'vector files and animations of the rasteriser',
	() => {
		const raster = startRaster();
		afterAll(() => raster.close());
		afterAll(closeApps);

		it('answers the clips of a project whose media the engine knows', async () => {
			const app = await makeApp();
			const dir = tempAppdir();
			const d = new DocBuilder();
			const handles: Record<string, MediaHandle | null> = {};
			for (const [i, [name, c]] of [
				['logo.svg', media[0]!] as const,
				['page.pdf', media[1]!] as const,
				['ring.json', media[2]!] as const,
			].entries()) {
				writeFileSync(join(dir, name), bytes(c));
				const m = await register(app, join(dir, name));
				const id = d.addMedia(m);
				handles[id] = interpretMediaHandle(d.doc.media[id]!, {
					url: `/media/${m.mediaKey}`,
					kind: m.kind,
				} as MediaHandle);
				d.tx([{ type: 'clip.place', source: { mediaId: id }, at: i * 300, tracks: { video: 'V1' } }]);
			}
			const snap = buildRenderSnapshot(d.doc, d.seqId, {
				resolveMedia: (a) => handles[a.id] ?? null,
				resolveFont: () => null,
			});
			const planner = await (app.jasper.services.raster as RasterService).planner(snap);
			const clips = snap.videoTracks.flatMap((t) => t.clips);
			expect(clips.map((c) => planner.picture(c))).toMatchObject([
				{ producer: 'vector' },
				{ producer: 'vector' },
				{ producer: 'lottie' },
			]);
		});

		it('names a file by what is in it', async () => {
			const file = async (c: OracleCase) => {
				const { scene } = await drawCase(raster, c);
				return 'file' in scene ? scene.file : null;
			};
			const [logo] = media as [OracleCase];
			const other = svgCase('other', bytes(logo).toString().replace('#ffe040', '#00e040'));
			expect(await file({ ...logo, name: 'twin' })).toBe(await file(logo));
			expect(await file(other)).not.toBe(await file(logo));
		});

		it.each([
			[
				'letters of an SVG',
				svgCase('a', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><text y="8">a</text></svg>'),
				'svg-feature',
			],
			[
				'a file that is no SVG',
				svgCase('b', '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>'),
				'svg-unreadable',
			],
			[
				'letters of a PDF',
				pdfCase(
					'c',
					pdf(
						'BT /F 20 Tf (a) Tj ET',
						'/Font << /F << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>',
					),
				),
				'pdf-feature',
			],
			['a file that is no PDF', pdfCase('d', 'not a pdf'), 'media-failed'],
			[
				'the expressions of an animation',
				lottieCase('e', animation({ x: 'var $bm_rt = time * 90;' }), 1),
				'lottie-feature',
			],
			['a file that is no animation', lottieCase('f', [], 1), 'media-failed'],
		])('leaves %s to the browser', async (_, c, code) => {
			await expect(drawCase(raster, c)).rejects.toThrow(`refused ${code}`);
		});
	},
);
