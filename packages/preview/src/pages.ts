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
import type { Executor } from './gl/executor.ts';
import type { Tex } from './gl/textures.ts';
import { type Entry, type Fetch, post, Shelf } from './shelf.ts';

/** Pages of a request, and pixels: a moment of playback, so that the next answer is on its way meanwhile. */
const ITEMS = 16;
const PIXELS = 32 * 1024 * 1024;
/** While the playhead is dragged: pictures away from the right one that may stand in for it, and requests worth waiting for. */
const REACH = 90;
const FRESH = 12;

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
	private queue: { page: Page; picture: number; entry: Entry; key: string }[] = [];
	/** The playhead is dragged: what was asked last is loaded first, and what it has left behind not at all. */
	hurried = false;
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

	/** What a clip shows, once the engine has said which frames of its page are captured. */
	async picture(
		clip: RenderVisualClip,
		doc: Pick<RenderSnapshot, 'settings'>,
	): Promise<BakePicture | { refused: string }> {
		const { fps } = doc.settings;
		const p = this.pageOf(clip, fps);
		if (!p) return { refused: 'its files are missing' };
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
		const frames = p.frames ?? [];
		const last = frames.length - 1;
		const at = (content: number) => Math.max(0, Math.min(last, compositionFrameAt(content, fps)));
		const from = clip.start - (clip.headHandle ?? 0);
		const to = clip.start + clip.duration + (clip.tailHandle ?? 0);
		for (let f = from; f < to; f++)
			if (!(frames[at(clipPictureTime(clip, f, fps))]! >= 0)) return { refused: 'not captured yet' };
		const { width, height } = p.page;
		return {
			producer: 'html',
			payload: { page: p, pictureAt: (content: number) => frames[at(content)]! } satisfies Payload,
			rect: [0, 0, width, height],
			animated: true,
			scale: 1,
		};
	}

	/** More may have been captured: asked again. */
	refresh(): void {
		this.pages = new Map();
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
			this.queue.push({ page, picture, entry: e, key });
		}
		return e;
	}

	get(b: BakeRequest, index: number): Tex | null {
		return this.entry(b, index).tex;
	}

	/** The picture on the shelf that comes closest. */
	near(b: BakeRequest, index: number): Tex | null {
		const { page, pictureAt } = b.payload as Payload;
		const picture = pictureAt(b.frames![index]!.content);
		for (let i = 1; i <= REACH; i++)
			for (const n of [picture - i, picture + i]) {
				const tex = this.shelf.map.get(`${page.key}:${n}`)?.tex;
				if (tex) return tex;
			}
		return null;
	}

	error(b: BakeRequest, index: number): string | null {
		return this.entry(b, index).error;
	}

	private send(): void {
		while (this.queue.length && this.sending < 2) {
			if (this.hurried)
				for (const q of this.queue.splice(0, Math.max(0, this.queue.length - FRESH)))
					this.shelf.forget(q.key);
			const next = this.hurried ? [...this.queue].reverse() : this.queue;
			const { page } = next[0]!;
			const most = Math.max(1, Math.min(ITEMS, Math.floor(PIXELS / (page.page.width * page.page.height))));
			const part = next.filter((q) => q.page === page).slice(0, most);
			this.queue = this.queue.filter((q) => !part.includes(q));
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
