// Draws oracle cases with jasper-raster, and compares pictures.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RenderSnapshot, RenderVisualClip } from '@jasper/project';
import { type RasterPicture, type Scene, scenesOf } from '@jasper/raster';
import type { Rgba8 } from '@jasper/testkit';
import { FontCatalogService } from '../../src/fonts/catalog.ts';
import { FileHashCache } from '../../src/layer-bake/key.ts';
import { RasterFonts } from '../../src/raster/fonts.ts';
import { RasterService } from '../../src/raster/service.ts';
import { tempAppdir } from '../temp.ts';
import type { OracleCase } from './chrome.ts';

export const FPS = { num: 30, den: 1 };

export function startRaster(cacheDir: string | null = null): RasterService & { fonts: RasterFonts } {
	const fonts = new RasterFonts(new FontCatalogService({}), new FileHashCache());
	const dir = tempAppdir();
	const document = async ({ url }: { url: string }) => {
		const file = join(dir, createHash('sha256').update(url).digest('hex'));
		writeFileSync(file, Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
		return file;
	};
	const raster = new RasterService({ fonts, document, cacheDir, threads: 2, log: (m) => console.error(m) });
	return Object.assign(raster, { fonts });
}

/** A case as the render snapshot has it. */
export const clipOf = (c: OracleCase) =>
	({
		start: 0,
		sourceIn: 0,
		speed: { rate: 1, reverse: false },
		transform: null,
		opacity: { value: 100, keyframes: [] },
		masks: [],
		effects: [],
		...c.clip,
	}) as unknown as RenderVisualClip;

export async function pictureOf(raster: RasterService, c: OracleCase): Promise<RasterPicture> {
	const p = await raster.picture(clipOf(c), {
		fonts: c.fonts,
		settings: { fps: FPS, width: 2560, height: 1600 } as RenderSnapshot['settings'],
		media: c.media ? { m: c.media } : {},
	});
	if ('refused' in p) throw new Error(`${c.name}: refused ${p.refused} (${p.detail})`);
	return p;
}

/** The case's frame, drawn over `rect` (default: what the clip says it covers). */
export async function drawCase(
	raster: ReturnType<typeof startRaster>,
	c: OracleCase,
	rect?: [number, number, number, number],
): Promise<{ picture: RasterPicture; image: Rgba8; scene: Scene }> {
	const picture = await pictureOf(raster, c);
	const frame = { local: c.local ?? 0, content: c.content ?? 0 };
	const scene = scenesOf(picture.payload, [frame], 1).scenes[0]!;
	await raster.load([scene]);
	const r = await raster.draw({ rect: rect ?? picture.rect, scale: 1, scene });
	if ('refused' in r) throw new Error(`${c.name}: refused ${r.refused.code} (${r.refused.detail})`);
	return { picture, scene, image: { width: r.width, height: r.height, data: r.pixels } };
}

export type Difference = { max: number; mean: number; over: number; ssim: number };

/** Differences where either picture has ink. `chrome` has straight alpha, `ours` premultiplied. */
export function compare(chrome: Rgba8, ours: Rgba8): Difference {
	const n = chrome.width * chrome.height;
	const grey = [new Float64Array(n), new Float64Array(n)];
	let max = 0;
	let sum = 0;
	let ink = 0;
	let over = 0;
	for (let i = 0; i < n; i++) {
		const a = chrome.data[i * 4 + 3]!;
		const b = ours.data[i * 4 + 3]!;
		let worst = Math.abs(a - b);
		let [ga, gb] = [110 * (1 - a / 255), 110 * (1 - b / 255)];
		for (let c = 0; c < 3; c++) {
			const pa = (chrome.data[i * 4 + c]! * a) / 255;
			const pb = ours.data[i * 4 + c]!;
			worst = Math.max(worst, Math.abs(pa - pb));
			ga += pa / 3;
			gb += pb / 3;
		}
		grey[0]![i] = ga;
		grey[1]![i] = gb;
		if (!a && !b) continue;
		ink++;
		max = Math.max(max, worst);
		sum += worst;
		if (worst > 16) over++;
	}
	return {
		max: Math.round(max),
		mean: sum / Math.max(1, ink),
		over: over / Math.max(1, ink),
		ssim: ssim(grey[0]!, grey[1]!, chrome.width, chrome.height),
	};
}

/** Mean SSIM over 8 × 8 blocks that are not empty in both. */
function ssim(a: Float64Array, b: Float64Array, w: number, h: number): number {
	let total = 0;
	let blocks = 0;
	for (let y = 0; y + 8 <= h; y += 4)
		for (let x = 0; x + 8 <= w; x += 4) {
			let [sa, sb, saa, sbb, sab] = [0, 0, 0, 0, 0];
			for (let j = 0; j < 8; j++)
				for (let i = 0; i < 8; i++) {
					const k = (y + j) * w + x + i;
					const [p, q] = [a[k]!, b[k]!];
					sa += p;
					sb += q;
					saa += p * p;
					sbb += q * q;
					sab += p * q;
				}
			const [ma, mb] = [sa / 64, sb / 64];
			const [va, vb, cov] = [saa / 64 - ma * ma, sbb / 64 - mb * mb, sab / 64 - ma * mb];
			if (va < 1e-6 && vb < 1e-6) continue;
			total +=
				((2 * ma * mb + 6.5025) * (2 * cov + 58.5225)) / ((ma * ma + mb * mb + 6.5025) * (va + vb + 58.5225));
			blocks++;
		}
	return blocks ? total / blocks : 1;
}
