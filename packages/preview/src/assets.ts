// Files the planner itself reads: LUTs and colour configurations, 3D models, panoramas, and pictures a simulation or a
// solid text needs as numbers. Asked while a frame is planned: what is not here yet stops the plan (`NotReady`) and the
// frame is planned again when it is.
import type { PlanAssets } from '@jasper/frame-program';
import {
	type ColorAsset,
	decodeHdrAsync,
	FX_PIXELS_MAX,
	type FxPixels,
	HDR_MAX_OUTPUT_SIDE,
	OcioConfig,
	parseColorAsset,
	parseModel,
	sniffModelFormat,
} from '@jasper/project';
import type { Fetch } from './pictures.ts';

/** A frame cannot be planned before something is loaded or measured. */
export class NotReady extends Error {}

/** Pictures read back or loaded at most (a panorama is up to 134 MB). */
const KEEP = 48;

export class Assets {
	private readonly known = new Map<string, { value: unknown; done: boolean }>();

	constructor(
		private readonly fetcher: Fetch,
		private readonly url: (mediaId: string) => string | null,
		private readonly baked: NonNullable<PlanAssets['baked']>,
		private readonly on: { ready(): void; error(message: string): void },
	) {}

	/** The value of `key`, made once; null = it failed. */
	private get<T>(mediaId: string, kind: string, make: (res: Response) => Promise<T>): T | null {
		const url = this.url(mediaId);
		if (!url) return null;
		const key = `${kind}:${url}`;
		let e = this.known.get(key);
		if (!e) {
			const fresh = { value: null as unknown, done: false };
			e = fresh;
			this.known.set(key, e);
			if (this.known.size > KEEP) this.known.delete(this.known.keys().next().value!);
			void this.fetcher(url)
				.then((res) => {
					if (!res.ok) throw new Error(`HTTP ${res.status}`);
					return make(res);
				})
				.then((v) => {
					fresh.value = v;
				})
				.catch((err) => this.on.error(`a ${kind} could not be read: ${(err as Error)?.message ?? err}`))
				.finally(() => {
					fresh.done = true;
					this.on.ready();
				});
		}
		if (!e.done) throw new NotReady(kind);
		return e.value as T | null;
	}

	private color(mediaId: string): ColorAsset | null {
		return this.get(mediaId, 'colour file', async (r) => parseColorAsset(await r.text()));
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
		pixels: (id) =>
			this.get(id, 'picture', async (r) => {
				const b = await createImageBitmap(await r.blob());
				return pixelsOf(b, Math.min(1, FX_PIXELS_MAX / Math.max(b.width, b.height)), id);
			}),
		model: (id) =>
			this.get(id, '3D model', async (r) => {
				const bytes = new Uint8Array(await r.arrayBuffer());
				const model = parseModel(bytes, sniffModelFormat(bytes));
				const textures = await Promise.all(
					model.primitives.map(async ({ material: { texture } }, i) => {
						if (!texture) return null;
						const blob = new Blob([texture.bytes as BlobPart], { type: texture.mime });
						const b = await createImageBitmap(blob, { premultiplyAlpha: 'none' }).catch(() => null);
						return b && pixelsOf(b, 1, `${id}#${i}`);
					}),
				);
				return { model, textures };
			}),
		panorama: (id) =>
			this.get(id, 'panorama', async (r) =>
				decodeHdrAsync(
					new Uint8Array(await r.arrayBuffer()),
					HDR_MAX_OUTPUT_SIDE,
					() => new Promise((done) => setTimeout(done)),
				),
			),
		baked: (request, index) => this.baked(request, index),
	};
}

function pixelsOf(b: ImageBitmap, scale: number, id: string): FxPixels {
	const width = Math.max(1, Math.round(b.width * scale));
	const height = Math.max(1, Math.round(b.height * scale));
	const c = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!;
	c.drawImage(b, 0, 0, width, height);
	b.close();
	const { data } = c.getImageData(0, 0, width, height);
	return { width, height, data, key: `${id}#${width}x${height}` };
}
