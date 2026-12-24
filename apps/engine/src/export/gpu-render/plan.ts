// The frame programs of a piece of a sequence as messages for jasper-render (docs/wp-notes/gpu-render.md). Runs on a
// planning thread: it only gets what the piece draws, measures its texts through the engine's rasteriser, and answers
// with bytes the engine passes on, or with what no frame program can draw.
import {
	bindSnapshotExpressions,
	loadExpressionEngine,
	textSelectorExpressionHost,
} from '@jasper/expressions';
import {
	type BakePlanner,
	type BakeRequest,
	prepareRange,
	RangeWriter,
	type Refusal,
	type VideoFacts,
} from '@jasper/frame-program';
import {
	canonicalJson,
	hash128,
	type MediaHandle,
	type RenderSnapshot,
	type RenderVisualClip,
} from '@jasper/project';
import { isDrawnMedia, type Measured, RasterRefusal, rasterPicture, type Scene } from '@jasper/raster';
import { expandBake, planRaster } from '../../raster/planner.ts';
import type { FontFiles } from '../../raster/process.ts';
import type { Picture, Refused } from '../../raster/service.ts';
import type { BakedMessage, FrameBake } from '../../web-capture/baked.ts';
import type { CaptureRequest } from '../../web-capture/service.ts';
import { Assets } from './assets.ts';
import { KIND, message, withJob } from './protocol.ts';

export type PlanRequest = {
	/** Number of the job the messages are for. */
	job: number;
	/** Only what these frames draw (`snapshotOfRanges`). */
	snapshot: RenderSnapshot;
	/** Output pixels per sequence pixel. */
	scale: number;
	/** Bits per channel between passes. */
	depth: 8 | 16;
	/** The background is left out: the picture keeps its transparency. */
	transparent: boolean;
	/** Pieces that follow each other, every frame of them; or single frames. */
	frames: readonly { start: number; end: number }[] | readonly number[];
	/** By media id. */
	facts: Record<string, VideoFacts>;
	/** Files the planner may read itself (colour tables, pictures, models, panoramas), by media id. */
	assets: Record<string, string>;
};

/** A web page's frames the piece shows: the engine captures them before the piece is drawn. */
export type PageBake = {
	bake: FrameBake;
	/** `source.dir` is the media id of the bundle: the engine knows its folder. */
	page: Omit<CaptureRequest, 'spans'>;
};

export type PlanResult = {
	fonts: FontFiles;
	/** The first message: what the engine adds (captured pages) goes after it. */
	head: Uint8Array;
	/** The other messages: of the first `pieces` pieces, or of the single frames without a refusal. */
	data: Uint8Array;
	pieces: number;
	pages: PageBake[];
	/**
	 * What no program can draw. Of pieces: in the one after the first `pieces`, where planning stopped. Of single
	 * frames: in `refusedFrames`.
	 */
	refused: Refusal[];
	refusedFrames: number[];
	/** Of listed frames: those equal to the one listed before them, which is the only one drawn. */
	copies: Record<number, number>;
};

export type MeasureItem = { scene: Scene; pieces?: [number, number][][] };
export type PlanHost = {
	measure(items: MeasureItem[]): Promise<(Measured | { refused: { code: string; detail: string } })[]>;
	fonts(names: string[]): Promise<{ files: FontFiles; ids: Record<string, string> }>;
	/** The name in scenes of the file of a vector picture; null = it is offline. */
	drawnFile(media: MediaHandle): Promise<string | null>;
	/** Frames of animations as the SVGs jasper-raster draws. */
	plainScenes(scenes: Scene[]): Promise<(Scene | Refused)[]>;
	/** Pictures of a request only the engine can draw, in a file jasper-render reads. */
	storedBake(bake: BakeRequest): Promise<BakedMessage | Refused>;
	/** One picture of a request, premultiplied; null = it cannot be drawn. */
	bakePicture(o: { bake: BakeRequest; index: number }): Promise<Picture | null>;
	/** A picture file, or its bytes, as straight RGBA no longer than `side`; null = it cannot be read. */
	decodePicture(o: { from: string | Uint8Array; side: number }): Promise<Picture | null>;
};

export const HOST_CALLS = [
	'measure',
	'fonts',
	'drawnFile',
	'plainScenes',
	'storedBake',
	'bakePicture',
	'decodePicture',
] as const satisfies readonly (keyof PlanHost)[];

/** Refusals named in an answer. */
const NAMED = 100;

/** Asks for everything measured in the same turn at once. */
function measurer(host: PlanHost) {
	let waiting: { item: MeasureItem; done(m: Measured): void; fail(e: unknown): void }[] = [];
	const flush = async () => {
		const list = waiting;
		waiting = [];
		try {
			const got = await host.measure(list.map((w) => w.item));
			list.forEach((w, i) => {
				const m = got[i]!;
				if ('refused' in m) w.fail(new RasterRefusal(m.refused.code, m.refused.detail));
				else w.done(m);
			});
		} catch (e) {
			for (const w of list) w.fail(e);
		}
	};
	return (scene: Scene, pieces?: [number, number][][]) =>
		new Promise<Measured>((done, fail) => {
			if (!waiting.length) setImmediate(() => void flush());
			waiting.push({ item: { scene, ...(pieces ? { pieces } : {}) }, done, fail });
		});
}

/** The page of a composition clip, or null. */
function pageOf(clip: RenderVisualClip, fps: { num: number; den: number }): PageBake['page'] | null {
	const c = 'composition' in clip.source ? clip.source.composition : null;
	if (!c?.bundle || !c.info) return null;
	const { hash, html } = c.bundle;
	return {
		source: html
			? { kind: 'html', dir: c.mediaId, contentHash: hash, ...html }
			: {
					kind: 'remotion',
					dir: c.mediaId,
					contentHash: hash,
					compositionId: c.compositionId,
					inputProps: c.props as Record<string, unknown>,
				},
		width: c.canvas.width,
		height: c.canvas.height,
		fps,
		frameCount: Math.max(1, Math.round((c.info.durationInFrames * fps.num) / fps.den / c.info.fps)),
	};
}

function whole<T>(x: T | Refused): T {
	if (x && typeof x === 'object' && 'refused' in x) throw new RasterRefusal(x.refused.code, x.refused.detail);
	return x as T;
}

export async function planPiece(req: PlanRequest, host: PlanHost): Promise<PlanResult> {
	// (without the engine they would be drawn as if they had none, and nothing would say so)
	if (req.snapshot.expressions) await loadExpressionEngine();
	const snapshot = bindSnapshotExpressions(req.snapshot);
	const { fps } = snapshot.settings;
	const ids: Record<string, string> = {};
	const fontId = (name: string) => ids[name] ?? null;
	const measure = measurer(host);
	const assets = new Assets(req.assets, host);
	const raster = await planRaster(snapshot, {
		picture: (clip, doc) =>
			rasterPicture(clip, {
				fonts: doc.fonts,
				fps: doc.settings.fps,
				frame: { width: doc.settings.width, height: doc.settings.height },
				measure,
				media: async (id) => {
					const handle = doc.media[id];
					if (!handle || !isDrawnMedia(handle)) return null;
					return { handle, file: await host.drawnFile(handle) };
				},
				expressions: (id) => (doc.expressions ? textSelectorExpressionHost(doc.expressions, id) : null),
			}),
		fonts: {
			load: async (names) => {
				const f = await host.fonts([...names]);
				Object.assign(ids, f.ids);
				return f.files;
			},
			id: fontId,
		},
	});
	const bakes: BakePlanner = {
		...raster,
		picture(clip) {
			const page = pageOf(clip, fps);
			if (!page) return raster.picture(clip);
			const { width, height } = page;
			return { producer: 'html', payload: page, rect: [0, 0, width, height], animated: true, scale: 1 };
		},
		key: (r) =>
			r.producer === 'html'
				? hash128(canonicalJson([{ ...(r.payload as PageBake['page']) }, r.width, r.height, r.frames]))
				: raster.key(r),
		distinct: (payload, frames) =>
			(payload as { source?: unknown }).source ? frames.map((_, i) => i) : raster.distinct!(payload, frames),
	};
	/** What jasper-render draws a request from. What only helpers of the engine read is turned into something it knows. */
	const scenesOf = async (b: BakeRequest): Promise<Uint8Array> => {
		const e = expandBake(b, fontId);
		const types = new Set(e.pictures.map((p) => p.scene.type));
		if (types.has('pdf')) return message(KIND.stored, whole(await host.storedBake(b)));
		if (types.has('lottie')) {
			const plain = await host.plainScenes(e.pictures.map((p) => p.scene));
			e.pictures = e.pictures.map((p, i) => ({ ...p, scene: whole(plain[i]!) }));
		}
		return message(KIND.scenes, { key: b.key, ...e });
	};
	const single = typeof req.frames[0] === 'number' ? (req.frames as readonly number[]) : null;
	const pieces = single
		? [...new Set(single)].sort((a, b) => a - b).map((n) => ({ start: n, end: n + 1 }))
		: (req.frames as readonly { start: number; end: number }[]);
	const range = await assets.settled(() =>
		prepareRange(snapshot, {
			start: pieces[0]!.start,
			end: pieces.at(-1)!.end,
			scale: req.scale,
			depth: req.depth,
			transparent: req.transparent,
			facts: (id) => req.facts[id] ?? null,
			bakes,
			assets: assets.forPlanner,
		}),
	);
	const writer = new RangeWriter(range.tables);
	const head = writer.head(range.header);
	const out: Uint8Array[] = [];
	const refused = new Map<string, Refusal>();
	const refusedFrames: number[] = [];
	const pages: PageBake[] = [];
	const copies: Record<number, number> = {};
	/** The single frame drawn last; null = the one before was refused. */
	let drawn: number | null = null;
	let told = 0;
	let planned = 0;
	for (const { start, end } of pieces) {
		const mine: Uint8Array[] = [];
		const before = refusedFrames.length;
		const records: ReturnType<typeof range.frame>[] = [];
		for (let n = start; n < end; n++) records.push(await assets.settled(() => range.frame(n)));
		for (const f of records) {
			if (!f.unsupported.length) continue;
			refusedFrames.push(f.frame);
			for (const r of f.unsupported)
				if (refused.size < NAMED) refused.set(`${r.clipId}|${r.feature}|${r.detail}`, r);
		}
		if (refusedFrames.length > before) {
			drawn = null;
			if (single) continue;
			break;
		}
		for (; told < range.tables.bakes.length; told++) {
			const b = range.tables.bakes[told]! as BakeRequest;
			if (b.producer === 'html') pages.push({ bake: b, page: b.payload as PageBake['page'] });
			else mine.push(await scenesOf(b));
		}
		for (const f of records) {
			// (single pictures are written one by one: an equal one is drawn once)
			if (single && f.same) {
				if (drawn === null) refusedFrames.push(f.frame);
				else copies[f.frame] = drawn;
				continue;
			}
			drawn = f.frame;
			mine.push(...writer.frame(f));
		}
		out.push(...mine);
		planned++;
	}
	out.push(writer.end());
	return {
		fonts: raster.fonts,
		head: withJob(req.job, [head]),
		data: withJob(req.job, out),
		pieces: planned,
		pages,
		refused: [...refused.values()],
		refusedFrames,
		copies,
	};
}
