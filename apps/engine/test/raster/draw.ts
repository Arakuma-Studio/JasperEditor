// Draws oracle cases with jasper-raster, and compares pictures.
import {
	type Measured,
	type RasterContext,
	type RasterPayload,
	rasterPayload,
	type Scene,
} from '@jasper/raster';
import type { Rgba8 } from '@jasper/testkit';
import { FontCatalogService } from '../../src/fonts/catalog.ts';
import { resolveRasterBinary } from '../../src/raster/binary.ts';
import { RasterProcess } from '../../src/raster/process.ts';
import type { OracleCase } from './chrome.ts';

const catalog = new FontCatalogService({});

export function sceneOf(c: OracleCase): Scene {
	const p = rasterPayload(c.clip as Parameters<typeof rasterPayload>[0], { fonts: c.fonts } as RasterContext);
	if ('refused' in p) throw new Error(`${c.name}: refused ${p.refused} (${p.detail})`);
	return (p as Extract<RasterPayload, { kind: 'still' }>).scene;
}

/** The files of a scene's fonts. */
function filesOf(scene: Scene): Record<string, string> {
	const names = 'fonts' in scene ? scene.fonts : [];
	return Object.fromEntries(
		names.flatMap((name) => {
			const m = /^fallback:(\d+):(\w+)$/.exec(name);
			const ref = m
				? catalog.resolve('Source Sans 3', Number(m[1]), m[2] === 'italic')!.url.slice('/fonts/'.length)
				: name;
			const file = catalog.filePath(ref);
			return file ? [[name, file]] : [];
		}),
	);
}

export function startRaster(): RasterProcess {
	const bin = resolveRasterBinary();
	if (bin.path === null) throw new Error(bin.reason);
	return new RasterProcess({ binary: bin.path, threads: 2, log: (m) => console.error(m) });
}

export async function measureScene(
	raster: RasterProcess,
	scene: Scene,
	pieces?: [number, number][][],
): Promise<Measured> {
	const [m] = await raster.measure([{ scene, ...(pieces ? { pieces } : {}) }], { fonts: filesOf(scene) });
	if (!m || 'refused' in m) throw new Error(`refused: ${JSON.stringify(m)}`);
	return m;
}

export async function drawScene(
	raster: RasterProcess,
	scene: Scene,
	[x, y, width, height]: [number, number, number, number],
): Promise<Rgba8> {
	let out: Rgba8 | undefined;
	await raster.draw(
		[{ width, height, x, y, scale: 1, scene }],
		(_, r) => {
			if ('refused' in r) throw new Error(`refused: ${r.refused.code} ${r.refused.detail}`);
			out = { width, height, data: r.pixels };
		},
		{ fonts: filesOf(scene) },
	);
	return out!;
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
