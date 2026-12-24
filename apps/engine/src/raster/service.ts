// Pictures of text, captions and shapes without a browser (docs/wp-notes/raster.md): plans what clips need, draws it with
// jasper-raster, and keeps it in memory and on disk under names that only depend on what the pictures show.
import { availableParallelism } from 'node:os';
import { textSelectorExpressionHost } from '@jasper/expressions';
import type { BakePlanner, BakeRequest } from '@jasper/frame-program';
import type { MediaHandle, RenderSnapshot, RenderVisualClip } from '@jasper/project';
import {
	type Box4,
	filesOf,
	isDrawnMedia,
	type Measured,
	type MeasureScene,
	type PdfScene,
	payloadFiles,
	type RasterFrame,
	type RasterPayload,
	type RasterPicture,
	RasterRefusal,
	type RasterRefused,
	rasterKey,
	rasterPicture,
	rectAround,
	type Scene,
	sceneKey,
	scenesOf,
} from '@jasper/raster';
import { resolveRasterBinary } from './binary.ts';
import type { RasterFonts } from './fonts.ts';
import type { HelperRefusal } from './helper.ts';
import { lottieFrames } from './lottie.ts';
import { pdfPages } from './pdf.ts';
import { type DrawItem, type FontFiles, RasterProcess, RasterUnavailable } from './process.ts';

/** A drawn picture: premultiplied RGBA8, row 0 on top. */
export type Picture = { width: number; height: number; pixels: Buffer };
export type Refused = { refused: { code: string; detail: string } };
/** `rect`: the part of the layer it shows, in whole layer pixels; `scale`: picture pixels per layer pixel. */
export type PictureRequest = { rect: Box4; scale: number; scene: Scene };
/** One request of an animated clip as pictures: frame `i` shows `pictures[at[i]]`. */
export type Expanded = { pictures: { key: string; scene: Scene }[]; at: number[] };

/** A planner of baked pictures that has measured every text of a snapshot. */
export type RasterPlanner = BakePlanner & {
	/** What the rasteriser does not draw, by clip: another producer has to. */
	refused: ReadonlyMap<string, RasterRefused>;
	/** Fonts of this computer that draw letters the document's fonts lack, by clip: elsewhere they look different. */
	installed: ReadonlyMap<string, readonly string[]>;
	/** Files of every font the pictures use. */
	fonts: FontFiles;
};

type Options = {
	fonts: RasterFonts;
	/** The file that holds the picture or the animation of a drawn media. */
	document?(media: MediaHandle): Promise<string | null>;
	/** Folder of finished pictures; null = keep them in memory only. */
	cacheDir: string | null;
	binary?: string;
	threads?: number;
	/** Bytes of pictures kept in memory. */
	memory?: number;
	log?(message: string): void;
};

/** Scenes the process draws itself. */
type Plain = Exclude<Scene, { type: 'lottie' | 'pdf' }>;

const MEMORY = 256 * 1024 * 1024;
const MEASURES = 20_000;
/** Work for one message: enough to keep the threads busy, small enough that something urgent gets its turn. */
const BATCH = 256;

const fontsOf = (scenes: Iterable<Scene>) => {
	const out = new Set<string>();
	for (const s of scenes) for (const f of filesOf(s)) out.add(f);
	return out;
};
/** Clips of a snapshot and of the sequences nested in it. */
function* clipsOf(doc: RenderSnapshot): Generator<{ clip: RenderVisualClip; doc: RenderSnapshot }> {
	for (const t of doc.videoTracks)
		for (const clip of t.clips) {
			yield { clip, doc };
			if ('nest' in clip.source) yield* clipsOf(clip.source.nest.snapshot);
		}
}

export class RasterService {
	private process: RasterProcess | null = null;
	private readonly pictures = new Map<string, Picture>();
	private bytes = 0;
	private readonly lottie = lottieFrames();
	private readonly pdf = pdfPages();
	private readonly sizes = new Map<string, Measured | Refused>();
	private readonly drawing = new Map<string, Promise<Picture | Refused>>();
	private waiting: {
		scene: Scene;
		pieces?: [number, number][][];
		key: string;
		resolve(m: Measured | Refused): void;
		reject(e: unknown): void;
	}[] = [];

	constructor(private readonly o: Options) {}

	/** Why nothing can be drawn, or null. */
	unavailable(): string | null {
		if (this.o.binary) return null;
		const b = resolveRasterBinary();
		return b.path === null ? b.reason : null;
	}

	/** The drawing process, once it runs. */
	get pid(): number | null {
		return this.process?.pid ?? null;
	}

	private get raster(): RasterProcess {
		if (this.process) return this.process;
		const found = this.o.binary ? { path: this.o.binary } : resolveRasterBinary();
		if (found.path === null) throw new RasterUnavailable(found.reason);
		this.process = new RasterProcess({
			binary: found.path,
			threads: this.o.threads ?? Math.min(12, Math.max(1, availableParallelism() - 1)),
			...(this.o.log ? { log: this.o.log } : {}),
		});
		return this.process;
	}

	/** Sizes of a scene. Everything asked in the same turn goes in one message. */
	size(scene: Scene, pieces?: [number, number][][]): Promise<Measured | Refused> {
		const key = JSON.stringify([this.o.fonts.changes, scene, pieces]);
		const hit = this.sizes.get(key);
		if (hit) return Promise.resolve(hit);
		if (scene.type === 'pdf')
			return this.page(scene, null).then((p) => {
				const { width, height } = scene;
				if (p && 'refused' in p) return p;
				return { ink: [0, 0, width, height], width, height, lines: [], cells: [], metrics: [] };
			});
		return new Promise((resolve, reject) => {
			if (!this.waiting.length) setImmediate(() => void this.measureWaiting());
			this.waiting.push({ scene, ...(pieces ? { pieces } : {}), key, resolve, reject });
		});
	}

	/** The same for planning: a scene that cannot be drawn is an error with its code. */
	readonly measure: MeasureScene = async (scene, pieces) => {
		const m = await this.size(scene, pieces);
		if ('refused' in m) throw new RasterRefusal(m.refused.code, m.refused.detail);
		return m;
	};

	/** The part of the layer a scene paints. */
	async cover(scene: Scene): Promise<Box4 | Refused> {
		const m = await this.size(scene);
		return 'refused' in m ? m : rectAround([m]);
	}

	/** Finds the fonts of scenes: `draw` needs them. */
	load(scenes: Iterable<Scene>): Promise<FontFiles> {
		return this.o.fonts.load(fontsOf(scenes));
	}

	private async measureWaiting(): Promise<void> {
		const list = this.waiting;
		this.waiting = [];
		try {
			const fonts = await this.o.fonts.load(fontsOf(list.map((w) => w.scene)));
			for (let i = 0; i < list.length; i += 4 * BATCH) {
				const part = list.slice(i, i + 4 * BATCH);
				const scenes = await this.drawable(part.map((w) => w.scene));
				const items = part.flatMap(({ pieces }, k) => {
					const scene = scenes[k]!;
					return 'refused' in scene ? [] : [{ scene, ...(pieces ? { pieces } : {}) }];
				});
				const got = (await this.raster.measure(items, { fonts, urgent: list.length < BATCH }))[
					Symbol.iterator
				]();
				part.forEach((w, k) => {
					const scene = scenes[k]!;
					const m = 'refused' in scene ? scene : (got.next().value as Measured | Refused);
					if (!('refused' in m) || m.refused.code !== 'font-missing') this.remember(w.key, m);
					w.resolve(m);
				});
			}
		} catch (e) {
			for (const w of list) w.reject(e);
		}
	}

	/** A page of a PDF, or only whether it can be drawn. */
	private async page(
		scene: PdfScene,
		picture: { x: number; y: number; scale: number; width: number; height: number } | null,
	): Promise<Uint8Array | null | Refused> {
		const file = (await this.o.fonts.load([scene.file]))[scene.file];
		if (!file) return { refused: { code: 'file-missing', detail: scene.file } };
		return this.pdf.ask({ file, page: scene.page, box: [scene.width, scene.height], picture });
	}

	/** What the process draws: the frames of an animation become SVGs first. */
	private async drawable(scenes: readonly Scene[]): Promise<(Plain | Refused)[]> {
		const frames = new Map<string, Set<number>>();
		for (const s of scenes)
			if (s.type === 'lottie') frames.set(s.file, (frames.get(s.file) ?? new Set()).add(s.frame));
		if (!frames.size && !scenes.some((s) => s.type === 'pdf')) return scenes as Plain[];
		const paths = this.o.fonts.files(frames.keys());
		const svgs = new Map<string, string[] | HelperRefusal>();
		await Promise.all(
			[...frames].map(async ([file, list]) => {
				const path = paths[file];
				const missing = { refused: { code: 'file-missing', detail: file } };
				svgs.set(file, path ? await this.lottie.ask({ file: path, frames: [...list] }) : missing);
			}),
		);
		const at = new Map([...frames].map(([file, list]) => [file, new Map([...list].map((f, i) => [f, i]))]));
		return scenes.map((s) => {
			if (s.type === 'pdf') return { refused: { code: 'unsupported-kind', detail: 'a PDF page' } };
			if (s.type !== 'lottie') return s;
			const got = svgs.get(s.file)!;
			if ('refused' in got) return got;
			return { type: 'svg', source: got[at.get(s.file)!.get(s.frame)!]!, width: s.width, height: s.height };
		});
	}

	private remember(key: string, m: Measured | Refused): void {
		if (this.sizes.size >= MEASURES) this.sizes.delete(this.sizes.keys().next().value!);
		this.sizes.set(key, m);
	}

	/** What a clip needs drawn, or why the rasteriser cannot. */
	picture(
		clip: RenderVisualClip,
		doc: Pick<RenderSnapshot, 'fonts' | 'settings' | 'expressions'> & Partial<Pick<RenderSnapshot, 'media'>>,
	): Promise<RasterPicture | RasterRefused> {
		const { fps, width, height } = doc.settings;
		return rasterPicture(clip, {
			fonts: doc.fonts,
			fps,
			frame: { width, height },
			measure: this.measure,
			media: async (id) => {
				const handle = doc.media?.[id];
				if (!handle || !isDrawnMedia(handle)) return null;
				const path = await this.o.document?.(handle);
				return { handle, file: path ? await this.o.fonts.media(path) : null };
			},
			// Null until the engine is loaded, which binding a snapshot's expressions does.
			expressions: (id) => (doc.expressions ? textSelectorExpressionHost(doc.expressions, id) : null),
		});
	}

	/** Measures the texts, captions and shapes of a snapshot. The planner answers at once from then on. */
	async planner(doc: RenderSnapshot): Promise<RasterPlanner> {
		const found = new Map<RenderVisualClip, RasterPicture | RasterRefused>();
		const refused = new Map<string, RasterRefused>();
		const installed = new Map<string, string[]>();
		await Promise.all(
			[...clipsOf(doc)].map(async ({ clip, doc }) => {
				const s = clip.source;
				const drawn = 'mediaId' in s && isDrawnMedia(doc.media[s.mediaId]);
				if (!('text' in s || 'captions' in s || 'shape' in s || drawn)) return;
				const p = await this.picture(clip, doc);
				found.set(clip, p);
				if ('refused' in p) refused.set(clip.clipId, p);
				else if (p.payload.installed) installed.set(clip.clipId, p.payload.installed);
			}),
		);
		const names = new Set<string>();
		for (const p of found.values()) if ('payload' in p) for (const f of payloadFiles(p.payload)) names.add(f);
		const fonts = await this.o.fonts.load(names);
		return {
			refused,
			installed,
			fonts,
			picture(clip) {
				const p = found.get(clip);
				if (!p) return { refused: `${clip.kind} clips are not drawn by the rasteriser` };
				return 'refused' in p ? { refused: `${p.refused}: ${p.detail}` } : p;
			},
			key: (r) => rasterKey({ ...r, payload: r.payload as RasterPayload }, this.o.fonts.id),
			distinct(payload, frames) {
				const { at } = scenesOf(payload as RasterPayload, frames as RasterFrame[], 1);
				const first = new Map<number, number>();
				return at.map((s, i) => {
					if (!first.has(s)) first.set(s, i);
					return first.get(s)!;
				});
			},
		};
	}

	/** The scenes of a baked request with the names their pictures are stored under. */
	expand(r: Pick<BakeRequest, 'width' | 'height' | 'rect' | 'scale' | 'frames' | 'payload'>): Expanded {
		const { scenes, at } = scenesOf(r.payload as RasterPayload, r.frames, r.scale);
		return { pictures: scenes.map((scene) => ({ scene, key: sceneKey(r, scene, this.o.fonts.id) })), at };
	}

	/** Draws baked requests; `on` gets the pictures of each, or why there are none, in any order. */
	async bake(
		requests: readonly BakeRequest[],
		on: (index: number, frames: Picture[] | Refused) => void,
		o: { signal?: AbortSignal } = {},
	): Promise<void> {
		const all = requests.map((r) => this.expand(r));
		await this.load(all.flatMap((e) => e.pictures.map((p) => p.scene)));
		await Promise.all(
			requests.map(async (r, i) => {
				const { pictures, at } = all[i]!;
				const got = await Promise.all(
					pictures.map(({ scene }) =>
						this.draw({ rect: r.rect, scale: r.scale, scene }, { width: r.width, height: r.height, ...o }),
					),
				);
				const bad = got.find((p) => 'refused' in p);
				on(i, bad ? (bad as Refused) : at.map((k) => got[k] as Picture));
			}),
		);
	}

	private queue: {
		key: string;
		item: DrawItem;
		urgent: boolean;
		done(p: Picture | Refused): void;
		fail(e: unknown): void;
	}[] = [];

	/** One picture: from memory, else from the disk cache or drawn. The scene's fonts must be loaded (`load`). */
	async draw(
		{ rect, scale, scene }: PictureRequest,
		o: { width?: number; height?: number; urgent?: boolean; signal?: AbortSignal } = {},
	): Promise<Picture | Refused> {
		const width = o.width ?? Math.max(1, Math.ceil(rect[2] * scale));
		const height = o.height ?? Math.max(1, Math.ceil(rect[3] * scale));
		const key = sceneKey({ width, height, rect, scale }, scene, this.o.fonts.id);
		const hit = this.pictures.get(key);
		if (hit) {
			this.pictures.delete(key);
			this.pictures.set(key, hit);
			return hit;
		}
		o.signal?.throwIfAborted();
		const same = this.drawing.get(key);
		if (same) return same;
		const work = new Promise<Picture | Refused>((done, fail) => {
			if (scene.type === 'pdf') {
				this.page(scene, { x: rect[0], y: rect[1], scale, width, height }).then((p) => {
					if (!p || 'refused' in p)
						return done(p ?? { refused: { code: 'media-failed', detail: scene.file } });
					const drawn = { width, height, pixels: Buffer.from(p.buffer, p.byteOffset, p.byteLength) };
					this.keep(key, drawn);
					done(drawn);
				}, fail);
				return;
			}
			if (!this.queue.length) setImmediate(() => void this.drawQueue());
			const item = { key, width, height, x: rect[0], y: rect[1], scale, scene };
			this.queue.push({ key, item, urgent: !!o.urgent, done, fail });
		}).finally(() => this.drawing.delete(key));
		this.drawing.set(key, work);
		return work;
	}

	private async drawQueue(): Promise<void> {
		const asked = this.queue;
		this.queue = [];
		const scenes = await this.drawable(asked.map((q) => q.item.scene)).catch((e) => {
			for (const q of asked) q.fail(e);
		});
		if (!scenes) return;
		const all = asked.flatMap((q, i) => {
			const scene = scenes[i]!;
			if (!('refused' in scene)) return [{ ...q, item: { ...q.item, scene } }];
			q.done(scene);
			return [];
		});
		const fonts = this.o.fonts.files(fontsOf(all.map((q) => q.item.scene)));
		const send = async (part: typeof all, urgent: boolean) => {
			try {
				await this.raster.draw(
					part.map((q) => q.item),
					(k, r) => {
						const q = part[k]!;
						if ('refused' in r) return q.done(r);
						const p = { width: r.width, height: r.height, pixels: r.pixels };
						this.keep(q.key, p);
						q.done(p);
					},
					{ fonts, urgent, ...(this.o.cacheDir ? { cache: this.o.cacheDir } : {}) },
				);
			} catch (e) {
				for (const q of part) q.fail(e);
			}
		};
		await Promise.all(
			[true, false].flatMap((urgent) => {
				const list = all.filter((q) => q.urgent === urgent);
				return Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) =>
					send(list.slice(i * BATCH, (i + 1) * BATCH), urgent),
				);
			}),
		);
	}

	private keep(key: string, p: Picture): void {
		const limit = this.o.memory ?? MEMORY;
		if (p.pixels.length > limit / 4) return;
		this.pictures.set(key, p);
		this.bytes += p.pixels.length;
		for (const [k, old] of this.pictures) {
			if (this.bytes <= limit) break;
			this.pictures.delete(k);
			this.bytes -= old.pixels.length;
		}
	}

	/** Makes every unmoving picture of a sequence at `scale` and stores them, so that nothing waits for one later. */
	async prefetch(
		doc: RenderSnapshot,
		scale: number,
		o: { signal?: AbortSignal } = {},
	): Promise<{ pictures: number; drawn: number; refused: ReadonlyMap<string, RasterRefused> }> {
		const planner = await this.planner(doc);
		const items = new Map<string, DrawItem>();
		for (const { clip } of clipsOf(doc)) {
			const p = planner.picture(clip) as RasterPicture | { refused: string };
			if ('refused' in p || p.animated) continue;
			const { scenes } = scenesOf(p.payload, null, scale);
			const [x, y] = p.rect;
			const width = Math.max(1, Math.ceil(p.rect[2] * scale));
			const height = Math.max(1, Math.ceil(p.rect[3] * scale));
			const key = sceneKey({ width, height, rect: p.rect, scale }, scenes[0]!, this.o.fonts.id);
			if (!this.pictures.has(key)) items.set(key, { key, width, height, x, y, scale, scene: scenes[0]! });
		}
		let drawn = 0;
		const scenes = await this.drawable([...items.values()].map((i) => i.scene));
		const list = [...items.values()].flatMap((item, i) => {
			const scene = scenes[i]!;
			return 'refused' in scene ? [] : [{ ...item, scene }];
		});
		const cache = this.o.cacheDir;
		if (cache)
			await Promise.all(
				Array.from({ length: Math.ceil(list.length / BATCH) }, (_, i) =>
					this.raster.draw(
						list.slice(i * BATCH, (i + 1) * BATCH),
						(_, r) => {
							if ('source' in r && r.source === 'drawn') drawn++;
						},
						{ fonts: planner.fonts, cache, pixels: false, ...o },
					),
				),
			);
		return { pictures: list.length, drawn, refused: planner.refused };
	}

	close(): void {
		this.process?.close();
		this.process = null;
		this.lottie.close();
		this.pdf.close();
		this.pictures.clear();
		this.bytes = 0;
	}
}
