// Pictures that are not videos: stills, and texts, captions and shapes drawn by the engine's rasteriser (the pixels an
// export draws). Loaded once, kept as textures within a budget.
import { type RasterPictureReply, readRasterPictures } from '@jasper/api';
import type { BakeRequest } from '@jasper/frame-program';
import type { FxPixels } from '@jasper/project';
import { type Measured, type RasterPayload, RasterRefusal, type Scene, scenesOf } from '@jasper/raster';
import { NotReady } from './assets.ts';
import { type Executor, straight } from './gl/executor.ts';
import type { Tex } from './gl/textures.ts';

/** Most pictures and pixels of one request to the rasteriser (the route's limits, halved: the answer comes sooner). */
const DRAW_ITEMS = 128;
const DRAW_PIXELS = 24 * 1024 * 1024;
const MEASURE_ITEMS = 1024;

export type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

async function post(fetcher: Fetch, path: string, body: unknown): Promise<Response> {
	const res = await fetcher(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (res.ok) return res;
	const e = (await res.json().catch(() => null)) as { error?: { message?: string }; message?: string } | null;
	throw new Error(e?.error?.message ?? e?.message ?? `${path}: HTTP ${res.status}`);
}

type Entry = { tex: Tex | null; error: string | null; used: number };

/** Textures by key, the least used dropped first. */
class Shelf {
	readonly map = new Map<string, Entry>();
	private bytes = 0;
	private clock = 0;

	constructor(
		private readonly x: Executor,
		private readonly budget: number,
	) {}

	/** Undefined = never asked for. */
	get(key: string): Entry | undefined {
		const e = this.map.get(key);
		if (e) e.used = ++this.clock;
		return e;
	}

	ask(key: string): Entry {
		const e: Entry = { tex: null, error: null, used: ++this.clock };
		this.map.set(key, e);
		return e;
	}

	put(e: Entry, w: number, h: number, px: Uint8Array | ImageBitmap): void {
		const { gl, textures } = this.x;
		const t = textures.take(w, h, gl.RGBA8, { mips: true });
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, t.t);
		if (px instanceof Uint8Array)
			gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
		else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
		e.tex = t;
		this.bytes += t.bytes;
	}

	/** Makes room. Never while a frame is being drawn. */
	tidy(): void {
		if (this.bytes <= this.budget) return;
		const all = [...this.map].filter(([, e]) => e.tex).sort((a, b) => a[1].used - b[1].used);
		for (const [key, e] of all) {
			if (this.bytes <= this.budget * 0.8) break;
			this.bytes -= e.tex!.bytes;
			this.x.textures.give(e.tex!);
			this.map.delete(key);
		}
	}

	clear(): void {
		for (const e of this.map.values()) if (e.tex) this.x.textures.give(e.tex);
		this.map.clear();
		this.bytes = 0;
	}
}

export class Stills {
	private readonly shelf: Shelf;

	constructor(
		x: Executor,
		private readonly fetcher: Fetch,
		private readonly on: { ready(): void },
		budget: number,
	) {
		this.shelf = new Shelf(x, budget);
	}

	/** The picture of a URL; null = not here yet (it is being loaded). */
	get(url: string): Tex | null {
		const e = this.shelf.get(url);
		if (e) return e.tex;
		const fresh = this.shelf.ask(url);
		void this.load(url, fresh).finally(() => this.on.ready());
		return null;
	}

	error(url: string): string | null {
		return this.shelf.map.get(url)?.error ?? null;
	}

	private async load(url: string, e: Entry): Promise<void> {
		try {
			const res = await this.fetcher(url);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			// Upright, sRGB, premultiplied: what the contract asks of a still, and what browsers do by default.
			const b = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'premultiply' });
			this.shelf.put(e, b.width, b.height, b);
			b.close();
		} catch (err) {
			e.error = `a picture could not be loaded: ${(err as Error)?.message ?? err}`;
		}
	}

	tidy(): void {
		this.shelf.tidy();
	}
}

/** Texts, captions and shapes. */
export class Drawings {
	private readonly shelf: Shelf;
	/** Requests by key: which scene each frame shows. */
	private readonly scenes = new Map<string, { scenes: Scene[]; at: number[] }>();
	private queue: { key: string; entry: Entry; scene: Scene; scale: number; rect: BakeRequest['rect'] }[] = [];
	private sending = 0;
	private measuring: {
		body: { scene: Scene; pieces?: [number, number][][] };
		done(m: Measured): void;
		fail(e: unknown): void;
	}[] = [];
	private readonly sizes = new Map<string, Promise<Measured>>();

	constructor(
		private readonly x: Executor,
		private readonly fetcher: Fetch,
		private readonly on: { ready(): void },
		budget: number,
	) {
		this.shelf = new Shelf(x, budget);
	}

	/** Sizes of a scene; everything asked in one turn goes in one request. */
	readonly measure = (scene: Scene, pieces?: [number, number][][]): Promise<Measured> => {
		const key = JSON.stringify([scene, pieces]);
		let p = this.sizes.get(key);
		if (p) return p;
		p = new Promise<Measured>((done, fail) => {
			if (!this.measuring.length) setTimeout(() => void this.sendMeasures());
			this.measuring.push({ body: { scene, ...(pieces ? { pieces } : {}) }, done, fail });
		});
		// A refusal stays; a failed request may be asked again.
		p.catch((e) => {
			if (!(e instanceof RasterRefusal)) this.sizes.delete(key);
		});
		this.sizes.set(key, p);
		return p;
	};

	private async sendMeasures(): Promise<void> {
		const all = this.measuring;
		this.measuring = [];
		for (let i = 0; i < all.length; i += MEASURE_ITEMS) {
			const part = all.slice(i, i + MEASURE_ITEMS);
			try {
				const res = await post(this.fetcher, '/api/raster/measure', { items: part.map((m) => m.body) });
				const { items } = (await res.json()) as {
					items: (Measured | { refused: { code: string; detail: string } })[];
				};
				part.forEach((m, k) => {
					const got = items[k]!;
					if ('refused' in got) m.fail(new RasterRefusal(got.refused.code, got.refused.detail));
					else m.done(got);
				});
			} catch (e) {
				for (const m of part) m.fail(e);
			}
		}
	}

	private entry(b: BakeRequest, index: number): Entry {
		let s = this.scenes.get(b.key);
		if (!s) {
			s = scenesOf(b.payload as RasterPayload, b.frames, b.scale);
			this.scenes.set(b.key, s);
			if (this.scenes.size > 2000) this.scenes.delete(this.scenes.keys().next().value!);
		}
		const n = s.at[index] ?? 0;
		const key = `${b.key}:${n}`;
		let e = this.shelf.get(key);
		if (!e) {
			e = this.shelf.ask(key);
			if (!this.queue.length) queueMicrotask(() => void this.send());
			this.queue.push({ key, entry: e, scene: s.scenes[n]!, scale: b.scale, rect: b.rect });
		}
		return e;
	}

	/** Picture `index` of a request; null = not here yet (it is being drawn). */
	get(b: BakeRequest, index: number): Tex | null {
		return this.entry(b, index).tex;
	}

	/** The same as numbers, straight; throws while it is not here, null = it cannot be drawn. */
	pixels(b: BakeRequest, index: number): FxPixels | null {
		const e = this.entry(b, index);
		if (e.error) return null;
		if (!e.tex) throw new NotReady('a drawing');
		const { w: width, h: height } = e.tex;
		const data = straight(this.x.read(e.tex));
		return { width, height, data, key: `${b.key}:${index}` };
	}

	error(b: BakeRequest, index: number): string | null {
		return this.entry(b, index).error;
	}

	private async send(): Promise<void> {
		while (this.queue.length && this.sending < 2) {
			let pixels = 0;
			let n = 0;
			for (; n < this.queue.length && n < DRAW_ITEMS; n++) {
				const { rect, scale } = this.queue[n]!;
				pixels += Math.ceil(rect[2] * scale) * Math.ceil(rect[3] * scale);
				if (n && pixels > DRAW_PIXELS) break;
			}
			const part = this.queue.splice(0, n);
			this.sending++;
			void this.draw(part).finally(() => {
				this.sending--;
				this.on.ready();
				void this.send();
			});
		}
	}

	private async draw(part: Drawings['queue']): Promise<void> {
		try {
			const res = await post(this.fetcher, '/api/raster/draw', {
				pictures: part.map(({ scene, scale, rect }) => ({ scene, scale, rect })),
			});
			const got: RasterPictureReply[] = readRasterPictures(await res.arrayBuffer());
			part.forEach(({ entry }, i) => {
				const p = got[i];
				if (!p) entry.error = 'the engine sent too few pictures';
				else if ('refused' in p) entry.error = `${p.refused.code}: ${p.refused.detail}`;
				else this.shelf.put(entry, p.width, p.height, p.pixels);
			});
		} catch (e) {
			for (const { entry } of part) entry.error = String((e as Error)?.message ?? e);
		}
	}

	/** Forgets everything: the fonts changed. */
	clear(): void {
		this.shelf.clear();
		this.scenes.clear();
		this.sizes.clear();
	}

	tidy(): void {
		this.shelf.tidy();
	}
}
