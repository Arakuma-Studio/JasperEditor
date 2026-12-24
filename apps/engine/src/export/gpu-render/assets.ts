// Files the planner itself reads: colour tables and configurations, 3D models, panoramas, and pictures a simulation or a
// solid text needs as numbers. They are asked for while a frame is planned: one that is not here yet stops the plan,
// which is made again when it is.
import { readFile } from 'node:fs/promises';
import type { PlanAssets } from '@jasper/frame-program';
import {
	type ColorAsset,
	decodeHdr,
	FX_PIXELS_MAX,
	type FxPixels,
	HDR_MAX_OUTPUT_SIDE,
	OcioConfig,
	parseColorAsset,
	parseModel,
	sniffModelFormat,
} from '@jasper/project';
import type { PlanHost } from './plan.ts';

/** Longest side of a texture of a model. */
const TEXTURE_SIDE = 8192;
/** Values kept by a thread. Engine-store files never change under their name; the pictures of a panorama are large. */
const KEEP = 32;
const kept = new Map<string, Promise<unknown>>();

class NotHere extends Error {
	constructor(readonly coming: Promise<unknown>) {
		super('still loading');
	}
}

export class Assets {
	/** Of this plan: they stay, however many there are. */
	private readonly here = new Map<string, unknown>();

	constructor(
		private readonly files: Record<string, string>,
		private readonly host: Pick<PlanHost, 'bakePicture' | 'decodePicture'>,
	) {}

	/** Runs `plan` until everything it asks for is here. */
	async settled<T>(plan: () => T): Promise<T> {
		for (;;)
			try {
				return plan();
			} catch (e) {
				if (!(e instanceof NotHere)) throw e;
				await e.coming;
			}
	}

	/** The value of `key`, made once; null = it cannot be made. */
	private get<T>(key: string, make: () => Promise<T | null>): T | null {
		if (this.here.has(key)) return this.here.get(key) as T | null;
		let p = kept.get(key);
		if (!p) {
			p = make().catch(() => null);
			kept.set(key, p);
			if (kept.size > KEEP) kept.delete(kept.keys().next().value!);
		}
		throw new NotHere(p.then((v) => this.here.set(key, v)));
	}
	private file<T>(id: string, what: string, make: (path: string) => Promise<T | null>): T | null {
		const path = this.files[id];
		return path ? this.get(`${what} ${path}`, () => make(path)) : null;
	}

	private color(id: string): ColorAsset | null {
		return this.file(id, 'color', async (path) => parseColorAsset(await readFile(path, 'utf8')));
	}

	private async pixels(from: string | Uint8Array, side: number, key: string): Promise<FxPixels | null> {
		const p = await this.host.decodePicture({ from, side });
		return p && { width: p.width, height: p.height, data: new Uint8ClampedArray(p.pixels), key };
	}

	readonly forPlanner: PlanAssets = {
		lut: (id) => {
			const v = this.color(id);
			return v instanceof OcioConfig ? null : v;
		},
		colorConfig: (id) => {
			const v = this.color(id);
			return v instanceof OcioConfig ? v : null;
		},
		pixels: (id) => this.file(id, 'pixels', (path) => this.pixels(path, FX_PIXELS_MAX, path)),
		model: (id) =>
			this.file(id, 'model', async (path) => {
				const bytes = new Uint8Array(await readFile(path));
				const model = parseModel(bytes, sniffModelFormat(bytes));
				const textures = await Promise.all(
					model.primitives.map(({ material: { texture } }, i) =>
						texture ? this.pixels(texture.bytes, TEXTURE_SIDE, `${path}#${i}`) : null,
					),
				);
				return { model, textures };
			}),
		panorama: (id) =>
			this.file(id, 'panorama', async (path) =>
				decodeHdr(new Uint8Array(await readFile(path)), HDR_MAX_OUTPUT_SIDE),
			),
		baked: (bake, index) =>
			this.get(`${bake.key}:${index}`, async () => {
				const p = await this.host.bakePicture({ bake, index });
				if (!p) return null;
				const data = new Uint8ClampedArray(p.pixels);
				for (let i = 0; i < data.length; i += 4) {
					const a = data[i + 3]!;
					if (a && a < 255) for (let c = 0; c < 3; c++) data[i + c] = (data[i + c]! * 255) / a;
				}
				return { width: p.width, height: p.height, data, key: `${bake.key}:${index}` };
			}),
	};
}
