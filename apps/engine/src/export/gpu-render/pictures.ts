// Pictures the planning threads and jasper-render get from the engine: files decoded by FFmpeg, and requests only the
// engine's helpers draw (pages of a PDF), put into files jasper-render reads.
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BakeRequest } from '@jasper/frame-program';
import type { Picture, RasterService, Refused } from '../../raster/service.ts';
import type { Ffmpeg } from '../../tools/ffmpeg.ts';
import type { BakedMessage } from '../../web-capture/baked.ts';

export class PlanPictures {
	private folder: string | null = null;
	private files = 0;

	constructor(
		private readonly raster: RasterService,
		private readonly ff: Ffmpeg,
	) {}

	private get dir(): string {
		this.folder ??= mkdtempSync(join(tmpdir(), 'jasper-gpu-'));
		return this.folder;
	}

	/** Straight RGBA, no longer than `side`; null = it cannot be read. */
	async decode({ from, side }: { from: string | Uint8Array; side: number }): Promise<Picture | null> {
		const name = join(this.dir, `picture-${++this.files}`);
		const input = typeof from === 'string' ? from : `${name}.in`;
		const out = `${name}.pam`;
		try {
			if (typeof from !== 'string') await writeFile(input, from);
			await this.ff.run([
				...['-i', input, '-frames:v', '1'],
				...[
					'-vf',
					`scale=w='min(iw,${side})':h='min(ih,${side})':force_original_aspect_ratio=decrease:flags=area`,
				],
				...['-pix_fmt', 'rgba', '-c:v', 'pam', '-f', 'image2', '-update', '1', out],
			]);
			const bytes = await readFile(out);
			const end = bytes.indexOf('ENDHDR\n') + 7;
			const head = bytes.toString('latin1', 0, end);
			const size = (of: string) => Number(new RegExp(`^${of} (\\d+)$`, 'm').exec(head)?.[1]);
			const [width, height] = [size('WIDTH'), size('HEIGHT')];
			const pixels = bytes.subarray(end);
			return pixels.length === width * height * 4 ? { width, height, pixels } : null;
		} catch {
			return null;
		} finally {
			await rm(out, { force: true });
			if (typeof from !== 'string') await rm(input, { force: true });
		}
	}

	private async draw(bake: BakeRequest): Promise<Picture[] | Refused> {
		let got: Picture[] | Refused = [];
		await this.raster.bake([bake], (_, frames) => {
			got = frames;
		});
		return got;
	}

	/** One picture of a request. */
	async one({ bake, index }: { bake: BakeRequest; index: number }): Promise<Picture | null> {
		const got = await this.draw({ ...bake, frames: bake.frames && [bake.frames[index]!] });
		return 'refused' in got ? null : (got[0] ?? null);
	}

	/** All of them in one file, equal ones once. */
	async stored(bake: BakeRequest): Promise<BakedMessage | Refused> {
		const got = await this.draw(bake);
		if ('refused' in got) return got;
		const path = join(this.dir, `${bake.key}.rgba`);
		const at = new Map<Picture, number>();
		let bytes = 0;
		const pictures = got.map((p, index) => {
			if (!at.has(p)) {
				at.set(p, bytes);
				bytes += p.pixels.length;
			}
			const { width, height, pixels } = p;
			return { index, offset: at.get(p)!, size: pixels.length, codec: 0 as const, x: 0, y: 0, width, height };
		});
		if ((await stat(path).catch(() => null))?.size !== bytes) {
			const part = `${path}.${++this.files}`;
			await writeFile(part, Buffer.concat([...at.keys()].map((p) => p.pixels)));
			await rename(part, path);
		}
		return { key: bake.key, path, pictures };
	}

	close(): void {
		if (this.folder) rmSync(this.folder, { recursive: true, force: true });
		this.folder = null;
	}
}
