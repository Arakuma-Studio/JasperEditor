// Web compositions: the pictures the engine's web capture took of their pages, the same ones an export draws. A clip is
// drawn once all of its frames are captured; until then the browser runs the page.
import { type MgPage, type MgPictureIndex, readRasterPictures } from '@jasper/api';
import type { BakePicture, BakeRequest } from '@jasper/frame-program';
import {
	canonicalJson,
	clipPictureTime,
	compositionFrameAt,
	type Rational,
	type RenderSnapshot,
	type RenderVisualClip,
} from '@jasper/project';
import { NotReady } from './assets.ts';
import type { Executor } from './gl/executor.ts';
import type { Tex } from './gl/textures.ts';
import { type Entry, type Fetch, post, Shelf } from './shelf.ts';

/** Pages of a request, and pixels: a moment of playback, so that the next answer is on its way meanwhile. */
const ITEMS = 16;
const PIXELS = 32 * 1024 * 1024;

type Page = {
	key: string;
	page: MgPage;
	/** Picture of each composition frame; -1 = not captured. Undefined = being asked. */
	frames?: readonly number[];
	loading?: Promise<void>;
};

const compositionOf = (c: RenderVisualClip) => ('composition' in c.source ? c.source.composition : null);

export const isPage = (clip: RenderVisualClip) => !!compositionOf(clip);
export const showsPage = (b: Pick<BakeRequest, 'producer'>) => b.producer === 'html';

export class Pages {
	private readonly shelf: Shelf;
	private pages = new Map<string, Page>();
	private queue: { page: Page; picture: number; entry: Entry }[] = [];
	private sending = 0;

	constructor(
		x: Executor,
		private readonly fetcher: Fetch,
		private readonly on: { ready(): void },
		budget: number,
	) {
		this.shelf = new Shelf(x, budget);
	}

	private pageOf(clip: RenderVisualClip, fps: Rational): Page | null {
		const c = compositionOf(clip);
		if (!c?.bundle?.key || !c.info) return null;
		const page: MgPage = {
			mediaKey: c.bundle.key,
			compositionId: c.compositionId,
			props: c.props,
			width: c.canvas.width,
			height: c.canvas.height,
			fps: { num: fps.num, den: fps.den },
		};
		const key = canonicalJson(page);
		let p = this.pages.get(key);
		if (!p) this.pages.set(key, (p = { key, page }));
		return p;
	}

	/** Learns which frames of a clip's page are captured. */
	async load(clip: RenderVisualClip, fps: Rational): Promise<void> {
		const p = this.pageOf(clip, fps);
		if (!p) return;
		p.loading ??= post(this.fetcher, '/api/mg-bundles/pictures/index', p.page)
			.then((r) => r.json() as Promise<MgPictureIndex>)
			.then(
				(r) => {
					p.frames = r.frames;
				},
				() => {
					p.frames = [];
				},
			);
		await p.loading;
	}

	/** More may have been captured: asked again. */
	refresh(): void {
		this.pages = new Map();
	}

	picture(clip: RenderVisualClip, doc: Pick<RenderSnapshot, 'settings'>): BakePicture | { refused: string } {
		const { fps } = doc.settings;
		const p = this.pageOf(clip, fps);
		if (!p) return { refused: 'its files are missing' };
		if (!p.frames) throw new NotReady(clip.clipId);
		const last = p.frames.length - 1;
		const at = (content: number) => Math.max(0, Math.min(last, compositionFrameAt(content, fps)));
		const from = clip.start - (clip.headHandle ?? 0);
		const to = clip.start + clip.duration + (clip.tailHandle ?? 0);
		for (let f = from; f < to; f++)
			if (!(p.frames[at(clipPictureTime(clip, f, fps))]! >= 0)) return { refused: 'not captured yet' };
		const { width, height } = p.page;
		return {
			producer: 'html',
			payload: { page: p, pictureAt: (content: number) => p.frames![at(content)]! } satisfies Payload,
			rect: [0, 0, width, height],
			animated: true,
			scale: 1,
		};
	}

	key(r: Omit<BakeRequest, 'key' | 'clipId'>): string {
		const { page, pictureAt } = r.payload as Payload;
		return `page:${page.key}:${r.frames!.map((f) => pictureAt(f.content)).join()}`;
	}

	/** Undefined = the request is not a page's. */
	distinct(payload: unknown, frames: readonly { content: number }[]): number[] | undefined {
		if (!(payload && typeof payload === 'object' && 'pictureAt' in payload)) return undefined;
		const first = new Map<number, number>();
		return frames.map(({ content }, i) => {
			const n = (payload as Payload).pictureAt(content);
			if (!first.has(n)) first.set(n, i);
			return first.get(n)!;
		});
	}

	private entry(b: BakeRequest, index: number): Entry {
		const { page, pictureAt } = b.payload as Payload;
		const picture = pictureAt(b.frames![index]!.content);
		const key = `${page.key}:${picture}`;
		let e = this.shelf.get(key);
		if (!e) {
			e = this.shelf.ask(key);
			if (!this.queue.length) queueMicrotask(() => this.send());
			this.queue.push({ page, picture, entry: e });
		}
		return e;
	}

	get(b: BakeRequest, index: number): Tex | null {
		return this.entry(b, index).tex;
	}

	error(b: BakeRequest, index: number): string | null {
		return this.entry(b, index).error;
	}

	private send(): void {
		while (this.queue.length && this.sending < 2) {
			const { page } = this.queue[0]!;
			const most = Math.max(1, Math.min(ITEMS, Math.floor(PIXELS / (page.page.width * page.page.height))));
			const part: typeof this.queue = [];
			this.queue = this.queue.filter((q) => q.page !== page || part.length >= most || !part.push(q));
			this.sending++;
			void this.fill(page.page, part).finally(() => {
				this.sending--;
				this.on.ready();
				this.send();
			});
		}
	}

	private async fill(page: MgPage, part: typeof this.queue): Promise<void> {
		try {
			const body = { page, pictures: part.map((q) => q.picture) };
			const res = await post(this.fetcher, '/api/mg-bundles/pictures', body);
			const got = readRasterPictures(await res.arrayBuffer());
			part.forEach(({ entry }, i) => {
				const p = got[i];
				if (!p) entry.error = 'the engine sent too few pictures';
				else if ('refused' in p) entry.error = `${p.refused.code}: ${p.refused.detail}`;
				else this.shelf.put(entry, page.width, page.height, p.pixels, p.rect);
			});
		} catch (e) {
			for (const { entry } of part) entry.error = String((e as Error)?.message ?? e);
		}
	}

	tidy(): void {
		this.shelf.tidy();
	}
}

type Payload = { page: Page; pictureAt(content: number): number };
