// Exports, stills and previews drawn by jasper-render (docs/wp-notes/gpu-render.md): frame programs planned on threads,
// NVDEC, OpenGL and NVENC in one long-lived process. What a frame needs and the renderer lacks is reported by name; the
// caller draws those frames on another path.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Refusal, VideoFacts } from '@jasper/frame-program';
import { assumedVideoColor } from '@jasper/frame-program';
import type { RenderSnapshot } from '@jasper/project';
import type { JobContext } from '../../jobs/types.ts';
import { JobError } from '../../jobs/types.ts';
import type { MediaRecord } from '../../media/registry.ts';
import { clipsOf } from '../../raster/planner.ts';
import type { RasterService } from '../../raster/service.ts';
import type { Ffmpeg } from '../../tools/ffmpeg.ts';
import { resolveNativeBinary } from '../../tools/native-binary.ts';
import { type BakedMessage, bakeFrames } from '../../web-capture/baked.ts';
import { WEB_CAPTURE_VERSION, type WebCaptureService } from '../../web-capture/service.ts';
import type { PlannedExport } from '../planner.ts';
import { snapshotOfRanges } from '../range-renderer.ts';
import { type GpuEncoder, type GpuState, gpuColor, gpuDepth, gpuEncoder } from './eligible.ts';
import { FILE_MEDIA, fileSnapshot } from './file-snapshot.ts';
import { PlanPictures } from './pictures.ts';
import type { PlanRequest, PlanResult } from './plan.ts';
import { PlanPool } from './plan-pool.ts';
import { RenderFailure, type RenderPicture, RenderProcess } from './process.ts';
import { type FileEvent, type Hello, KIND, message, withJob } from './protocol.ts';

/** Runs of an export planned or captured at once. The first `PAGE_LANES` take those with web pages first. */
const LANES = 4;
const PAGE_LANES = 2;
/**
 * What the process may take of the card: ranges drawn at once, textures of each (MB), hardware decoders of each. It
 * needs ≈ 1.5 GB more than its textures; `free` = memory of the card (bytes) a tier asks for. Other programs come and
 * go: when memory runs out the next tier goes on.
 */
const TIERS = [
	{ workers: 2, memory: 1536, decoders: 6, free: 7.5e9 },
	{ workers: 1, memory: 1024, decoders: 4, free: 3.5e9 },
	{ workers: 1, memory: 512, decoders: 2, free: 0 },
];
/** Longest run of pieces in one job: the encoder and the decoders go on over it. */
const RUN_SEC = 30;

export type Piece = { start: number; end: number };
export type RefusedPiece = Piece & { refusals: Refusal[] };
/** How a plan draws its frames. */
type Drawn = Pick<PlanRequest, 'scale' | 'depth' | 'transparent'>;
type Drawing = Pick<PlannedExport, 'snapshot' | 'media' | 'document'>;

type Options = {
	raster: RasterService;
	webCapture: WebCaptureService;
	ff: Ffmpeg;
	/** Finished text pictures (raster cache). */
	rasterCache: string;
	env: Record<string, string | undefined>;
	log?(line: string): void;
};

const reasonOf = (r: Refusal) => (r.detail ? `${r.feature}: ${r.detail}` : r.feature);
/** The reasons of refused pieces, each once. */
export const refusalText = (list: readonly { refusals: readonly Refusal[] }[]): string[] => [
	...new Set(list.flatMap((p) => p.refusals.map(reasonOf))),
];

export class GpuRenderService {
	private process: RenderProcess | null = null;
	private tier = 0;
	private jobs = 0;
	/** Jobs in the process, and those waiting for a place in it. */
	private drawing = 0;
	private readonly waiting: (() => void)[] = [];
	private readonly plans: PlanPool;
	private readonly pictures: PlanPictures;
	private probe: Promise<GpuState> | null = null;
	private last: GpuState = { ready: false, reason: 'the GPU renderer has not started yet' };
	private identity: string | null = null;

	constructor(private readonly o: Options) {
		this.pictures = new PlanPictures(o.raster, o.ff);
		this.plans = new PlanPool(
			{
				measure: (items) => Promise.all(items.map((i) => o.raster.size(i.scene, i.pieces))),
				fonts: (names) => o.raster.fontFiles(names),
				drawnFile: (media) => o.raster.drawnFile(media),
				plainScenes: (scenes) => o.raster.drawable(scenes),
				storedBake: (bake) => this.pictures.stored(bake),
				bakePicture: (of) => this.pictures.one(of),
				decodePicture: (of) => this.pictures.decode(of),
			},
			LANES,
			o.env,
		);
	}

	/** Whether this machine renders on its GPU. Starts the process once; a machine that cannot is not asked again. */
	state(): Promise<GpuState> {
		this.probe ??= this.ask().then((s) => {
			this.last = s;
			if (s.ready) this.plans.warm();
			else this.o.log?.(`not used: ${s.reason}`);
			return s;
		});
		return this.probe;
	}

	/** The last answer, without waiting for one. */
	get known(): GpuState {
		return this.last;
	}

	private async ask(): Promise<GpuState> {
		const no = (reason: string): GpuState => ({ ready: false, reason });
		if (this.o.env.JASPER_GPU_RENDER === '0') return no('it is switched off (JASPER_GPU_RENDER=0)');
		const render = resolveNativeBinary('render', { env: this.o.env });
		if (render.path === null) return no(render.reason);
		const raster = this.o.raster.unavailable();
		if (raster) return no(raster);
		const { ffmpeg } = this.o.ff.bins;
		if (!ffmpeg) return no('ffmpeg is not available');
		try {
			// Any OpenGL device: for tests, and for machines without NVIDIA once they are measured.
			const device = this.o.env.JASPER_GPU_RENDER;
			const forced = device === 'any' || device === 'software' ? device : null;
			this.launch = (tier) => {
				const { workers, memory, decoders } = TIERS[tier]!;
				this.tier = tier;
				this.process?.retire();
				this.process = new RenderProcess({
					binary: render.path!,
					args: [
						...['--device', forced ?? 'nvidia', '--workers', String(workers)],
						...['--memory', this.memory(memory), '--gpu-lanes', String(decoders)],
					],
					env: { JASPER_FFMPEG: ffmpeg },
					...(this.o.log ? { log: this.o.log } : {}),
				});
				return this.process;
			};
			const h = await this.fit();
			if (forced) return { ready: true, h264: null, hevc: null };
			for (const part of ['cuda', 'glNvidia', 'nvdec', 'nvenc'] as const)
				if (!h[part].ok) return no(`${part} is not available on this machine`);
			return { ready: true, h264: h.encoders?.h264 ?? null, hevc: h.encoders?.hevc ?? null };
		} catch (e) {
			return no((e as Error).message);
		}
	}

	private launch: ((tier: number) => RenderProcess) | null = null;

	/** Starts the process with the first tier the free memory of the card allows. */
	private async fit(): Promise<Hello> {
		const h = await this.launch!(0).hello();
		const free = h.gpuMemory?.free ?? Number.POSITIVE_INFINITY;
		const tier = TIERS.findIndex((t) => free >= t.free);
		return tier > 0 ? this.launch!(tier).hello() : h;
	}

	/** The card ran out of memory for `process`: whether another try has better chances. */
	private lower(process: RenderProcess): boolean {
		if (process !== this.process) return true; // (another job has seen to it)
		if (this.tier + 1 >= TIERS.length) return false;
		this.launch!(this.tier + 1);
		this.o.log?.(`out of memory: goes on with ${JSON.stringify(TIERS[this.tier])}`);
		return true;
	}

	/** Runs `work` when the process has a place for another range. */
	private async inPlace<T>(work: (process: RenderProcess) => Promise<T>): Promise<T> {
		while (this.drawing >= TIERS[this.tier]!.workers)
			await new Promise<void>((resolve) => this.waiting.push(resolve));
		this.drawing++;
		try {
			return await work(this.process!);
		} finally {
			this.drawing--;
			// (all of them look again: the tier may have changed)
			for (const w of this.waiting.splice(0)) w();
		}
	}

	private newJob(): number {
		this.jobs = this.jobs >= 0xffff_fffe ? 1 : this.jobs + 1;
		return this.jobs;
	}

	private memory(mb: number): string {
		const set = Number(this.o.env.JASPER_GPU_MEMORY_MB);
		return String(Number.isFinite(set) && set >= 256 ? Math.floor(set) : mb);
	}

	/** What decides the pixels and the encoded bytes besides the plan and this engine's code. */
	id(): string {
		this.identity ??= (() => {
			const h = createHash('sha256').update(`capture ${WEB_CAPTURE_VERSION}`);
			for (const b of [
				resolveNativeBinary('render', { env: this.o.env }),
				resolveNativeBinary('raster', { env: this.o.env }),
			])
				h.update(b.path ? readFileSync(b.path) : 'none');
			return h.digest('hex').slice(0, 32);
		})();
		return this.identity;
	}

	/**
	 * Draws and encodes pieces of a sequence, each into its own file under `dir`; `done` is told in no order. Returns
	 * the pieces it cannot draw, with the reasons.
	 */
	async pieces(
		ctx: Pick<JobContext, 'signal' | 'log'>,
		planned: Drawing & Pick<PlannedExport, 'output'>,
		pieces: readonly Piece[],
		dir: string,
		on: { file(p: Piece, file: string): Promise<void>; progress?(frames: number): void },
	): Promise<RefusedPiece[]> {
		const { output, snapshot } = planned;
		const encoder = { ...encoderSetup(gpuEncoder(output)), ...(await gpuColor(output, dir)) };
		const { fps } = snapshot.settings;
		const longest = (RUN_SEC * fps.num) / fps.den;
		const queue: Piece[][] = [];
		for (const p of pieces) {
			const run = queue.at(-1);
			if (run && run.at(-1)!.end === p.start && p.end - run[0]!.start <= longest) run.push(p);
			else queue.push([p]);
		}
		const refused: RefusedPiece[] = [];
		const drawn = new Map<number, number>();
		const progress = () => on.progress?.([...drawn.values()].reduce((a, b) => a + b, 0));
		const how: Drawn = {
			scale: output.width / snapshot.settings.width,
			depth: gpuDepth(output),
			transparent: !!output.alpha,
		};
		const again = new Set<number>();
		let stopped: unknown = null;
		if (this.tier && !this.drawing) await this.fit();
		// Capturing a page takes far longer than drawing: runs with pages start first, beside runs without any.
		const pages = snapshot.videoTracks
			.flatMap((t) => t.clips)
			.filter((c) => 'composition' in c.source)
			.map((c) => [c.start, c.start + c.duration] as const);
		const hasPage = (run: readonly Piece[]) =>
			pages.some(([from, to]) => from < run.at(-1)!.end && to > run[0]!.start);
		const take = (page: boolean): Piece[] | undefined => {
			const i = queue.findIndex((r) => hasPage(r) === page);
			return i < 0 ? queue.shift() : queue.splice(i, 1)[0];
		};
		const lane = async (page: boolean) => {
			for (let run = take(page); run && !stopped; run = take(page)) {
				const waiting = new Map(run.map((p) => [p.start, p]));
				const files: Promise<void>[] = [];
				const since = Date.now();
				try {
					const plan = await this.plan(planned, run, how);
					const planMs = Date.now() - since;
					const next = run[plan.pieces];
					if (next) {
						refused.push({ ...next, refusals: plan.refused });
						if (run.length > plan.pieces + 1) queue.unshift(run.slice(plan.pieces + 1));
					}
					const mine = run.slice(0, plan.pieces);
					for (const p of run.slice(plan.pieces)) waiting.delete(p.start);
					if (!mine.length) continue;
					const first = mine[0]!.start;
					const folder = join(dir, `run-${plan.job}`);
					await mkdir(folder, { recursive: true });
					const seconds = await this.run(
						plan,
						planned,
						{
							output: folder,
							cuts: mine.slice(1).map((p) => p.start),
							...encoder,
						},
						{
							onFile: (f: FileEvent) => {
								const p = waiting.get(f.first);
								if (!p || f.frames !== p.end - p.start) return;
								waiting.delete(f.first);
								files.push(on.file(p, f.path));
							},
							onProgress: (n) => {
								drawn.set(first, n);
								progress();
							},
						},
						ctx.signal,
					);
					ctx.log(
						`gpu: frames ${first}-${mine.at(-1)!.end}: planned in ${planMs} ms, drawn in ${Math.round(seconds * 1000)} ms, ${Date.now() - since} ms in all`,
					);
					drawn.set(first, mine.at(-1)!.end - first);
					progress();
					await Promise.all(files);
					if (waiting.size)
						throw new RenderFailure('E_FRAME_COUNT', 'jasper-render left out frames of a range', false);
					await rm(folder, { recursive: true, force: true });
				} catch (e) {
					// (files that are being stored are not this error's)
					const stored = await Promise.allSettled(files);
					const failed = stored.find((f) => f.status === 'rejected');
					if (ctx.signal.aborted || !(e instanceof JobError) || e.code === 'JOB_CANCELLED' || failed) {
						stopped ??= failed ? (failed as PromiseRejectedResult).reason : e;
						return;
					}
					ctx.log(`gpu: frames ${run[0]!.start}-${run.at(-1)!.end}: ${e.code}: ${e.message}`);
					if (e.code === 'E_DISK_FULL') {
						stopped ??= new JobError('DISK_FULL', 'The disk is full writing the export', false);
						return;
					}
					const left = [...waiting.values()];
					// Less memory than thought: again with less. The device or the process failed: once more. The file or the
					// plan: another path.
					if (e instanceof OutOfMemory && e.again && left.length) queue.unshift(left);
					else if (e.retryable && left.length && !again.has(left[0]!.start)) {
						again.add(left[0]!.start);
						queue.unshift(left);
					} else if (left.length > 1) {
						// (only the piece with the fault goes to another path)
						queue.unshift(...left.map((p) => [p]));
						for (const p of left) again.add(p.start);
					} else
						for (const p of left)
							refused.push({ ...p, refusals: [{ clipId: null, feature: e.code, detail: e.message }] });
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(LANES, queue.length) }, (_, i) => lane(i < PAGE_LANES)));
		if (stopped) throw stopped;
		return refused.sort((a, b) => a.start - b.start);
	}

	/**
	 * A finished picture file of `span`, at the sequence's rate and with exactly its frames, encoded into pieces like the
	 * ones drawn here.
	 */
	encodeFile(
		ctx: Pick<JobContext, 'signal' | 'log'>,
		planned: Drawing & Pick<PlannedExport, 'output'>,
		file: string,
		span: Piece,
		pieces: readonly Piece[],
		dir: string,
		done: (p: Piece, file: string) => Promise<void>,
	): Promise<RefusedPiece[]> {
		const { width, height, fps } = planned.snapshot.settings;
		const stream = {
			...{ index: 0, type: 'video' as const, codec: 'prores', width, height, frameRate: fps },
			...{ pixelAspect: { num: 1, den: 1 }, pixelFormat: 'yuv444p10le', bitDepth: 10 },
			color: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', range: 'tv' as const },
			browserDecodable: false,
		};
		const record = {
			probe: { streams: [stream], variableFrameRate: false },
		} as unknown as MediaRecord;
		return this.pieces(
			ctx,
			{
				...planned,
				snapshot: fileSnapshot(planned.snapshot, span, { width, height }),
				media: { [FILE_MEDIA]: { path: file, record } },
			},
			pieces,
			dir,
			{ file: done },
		);
	}

	/** Single frames as pictures; those it cannot draw, with the reasons. */
	async stills(
		planned: Drawing,
		frames: readonly number[],
		o: { scale: number; format: 'png' | 'rgba'; signal: AbortSignal },
	): Promise<{ pictures: Map<number, RenderPicture>; refused: number[]; refusals: Refusal[] }> {
		const pictures = new Map<number, RenderPicture>();
		const attempt = async () => {
			const plan = await this.plan(planned, frames, { scale: o.scale, depth: 8, transparent: false });
			if (plan.pieces)
				await this.run(
					plan,
					planned,
					{ stills: true, picture: o.format },
					{ onPicture: (p) => void pictures.set(p.frame, p) },
					o.signal,
				);
			for (const [frame, of] of Object.entries(plan.copies)) {
				const p = pictures.get(of);
				if (p) pictures.set(Number(frame), { ...p, frame: Number(frame) });
			}
			return { pictures, refused: plan.refusedFrames, refusals: plan.refused };
		};
		const failed = (e: unknown) => {
			if (o.signal.aborted || !(e instanceof JobError) || e.code === 'JOB_CANCELLED') throw e;
			return e;
		};
		try {
			return await attempt().catch((e) => {
				if (!failed(e).retryable) throw e;
				return attempt();
			});
		} catch (e) {
			const { code, message: detail } = failed(e);
			return { pictures, refused: [...frames], refusals: [{ clipId: null, feature: code, detail }] };
		}
	}

	private async plan(
		planned: Drawing,
		frames: PlanRequest['frames'],
		how: Drawn,
	): Promise<PlanResult & { job: number }> {
		const spans = frames.map((f) => (typeof f === 'number' ? { start: f, end: f + 1 } : f));
		const snapshot = snapshotOfRanges(planned.snapshot, spans);
		const refusals = unreadable(snapshot, planned.media);
		const job = this.newJob();
		if (refusals.length)
			// (which piece shows it is not worth finding out: a later run is planned without it)
			return spans.length > 1 && typeof frames[0] !== 'number'
				? this.planEach(planned, frames as readonly Piece[], how)
				: {
						...{
							job,
							head: new Uint8Array(),
							data: new Uint8Array(),
							pieces: 0,
							fonts: {},
							pages: [],
							copies: {},
						},
						refused: refusals,
						refusedFrames: spans.map((s) => s.start),
					};
		const { facts, assets } = factsOf(planned);
		const result = await this.plans.plan({
			job,
			snapshot: portable(snapshot),
			...how,
			frames,
			facts,
			assets,
		});
		return { ...result, job };
	}

	/** A run with a clip nothing here can read: its pieces up to the first one that shows it. */
	private async planEach(
		planned: Drawing,
		run: readonly Piece[],
		how: Drawn,
	): Promise<PlanResult & { job: number }> {
		const bad = run.map((p) => unreadable(snapshotOfRanges(planned.snapshot, [p]), planned.media));
		const n = bad.findIndex((r) => r.length > 0);
		if (n <= 0) return this.plan(planned, [run[0]!], how);
		const plan = await this.plan(planned, run.slice(0, n), how);
		return plan.pieces === n ? { ...plan, refused: bad[n]! } : plan;
	}

	/** Seconds the renderer took. */
	private async run(
		plan: PlanResult & { job: number },
		planned: Drawing,
		setup: Record<string, unknown>,
		events: Parameters<RenderProcess['run']>[3],
		signal: AbortSignal,
	): Promise<number> {
		const stored = await this.capture(plan, planned, signal);
		const raster = resolveNativeBinary('raster', { env: this.o.env });
		const draw = async (process: RenderProcess) => {
			try {
				return await process.run(
					plan.job,
					{
						...setup,
						media: factsOf(planned).files,
						...(raster.path
							? { raster: { binary: raster.path, fonts: plan.fonts, cache: this.o.rasterCache } }
							: {}),
					},
					[plan.head, ...stored, plan.data],
					events,
					signal,
				);
			} catch (e) {
				if (!(e instanceof RenderFailure) || e.code !== 'E_GPU_MEMORY') throw e;
				throw new OutOfMemory(e, this.lower(process));
			}
		};
		// (stills have a thread of their own in the process)
		return (await (setup.stills ? draw(this.process!) : this.inPlace(draw))).seconds;
	}

	/** The web pages a plan shows, captured: messages that tell where their pictures are. */
	private async capture(
		plan: PlanResult & { job: number },
		planned: Drawing,
		signal: AbortSignal,
	): Promise<Uint8Array[]> {
		if (!plan.pages.length) return [];
		const out: Uint8Array[] = [];
		await Promise.all(
			plan.pages.map(async ({ bake, page }) => {
				const bundle = planned.media[page.source.dir];
				if (!bundle) throw new JobError('ASSET_NOT_FOUND', `Bundle ${page.source.dir} is offline`, false);
				let failed: Extract<BakedMessage, { error: unknown }> | null = null;
				await bakeFrames(
					this.o.webCapture,
					bake,
					{ ...page, source: { ...page.source, dir: dirname(bundle.path) } },
					(m) => {
						if ('error' in m) failed = m;
						else out.push(message(KIND.stored, m));
					},
					{ signal },
				);
				if (signal.aborted) throw new JobError('JOB_CANCELLED', 'Cancelled');
				if (failed) {
					const { code, message: why } = (failed as Extract<BakedMessage, { error: unknown }>).error;
					throw new JobError(code, why, false);
				}
			}),
		);
		return [withJob(plan.job, out)];
	}

	close(): void {
		this.plans.close();
		this.pictures.close();
		this.process?.close();
	}
}

/** `again`: the process goes on with less memory, so the same work may fit now. */
class OutOfMemory extends RenderFailure {
	constructor(
		e: RenderFailure,
		readonly again: boolean,
	) {
		super(e.code, e.message, true, e.detail);
	}
}

const encoderSetup = (e: GpuEncoder): Record<string, unknown> => ('ffmpeg' in e ? e : { encoder: e });

/** Media the renderer has no decoder for, by the clips that show them. */
function unreadable(snapshot: RenderSnapshot, media: PlannedExport['media']): Refusal[] {
	const out: Refusal[] = [];
	for (const { clip } of clipsOf(snapshot)) {
		if (!('mediaId' in clip.source)) continue;
		const m = media[clip.source.mediaId];
		const why = !m
			? 'it is offline'
			: m.record.imageSequence
				? 'an image sequence'
				: m.record.layered || m.display
					? 'a layered picture'
					: m.pixel?.deinterlace
						? 'interlaced footage'
						: null;
		if (why) out.push({ clipId: clip.clipId, feature: 'media', detail: why });
	}
	return out;
}

/** What crosses to a planning thread: prepared masters are left out, their pages are captured instead. */
function portable(snapshot: RenderSnapshot): RenderSnapshot {
	const clips = <T extends RenderSnapshot['videoTracks'][number]['clips'][number]>(list: T[]): T[] =>
		list.map((c) => {
			if ('nest' in c.source)
				return { ...c, source: { nest: { ...c.source.nest, snapshot: portable(c.source.nest.snapshot) } } };
			if (!('composition' in c.source) || !c.source.composition.prerender) return c;
			const { prerender: _, ...composition } = c.source.composition;
			return { ...c, source: { composition } };
		});
	return {
		...snapshot,
		audioClips: [],
		videoTracks: snapshot.videoTracks.map((t) => ({ ...t, clips: clips(t.clips) })),
		...(snapshot.matteTracks
			? { matteTracks: snapshot.matteTracks.map((t) => ({ ...t, clips: clips(t.clips) })) }
			: {}),
	};
}

type MediaFacts = {
	facts: Record<string, VideoFacts>;
	/** What the planner may read itself. */
	assets: Record<string, string>;
	files: Record<string, string>;
};
const known = new WeakMap<PlannedExport['media'], MediaFacts>();
function factsOf(p: Drawing): MediaFacts {
	let f = known.get(p.media);
	if (!f) {
		f = { facts: {}, assets: {}, files: {} };
		for (const [id, m] of Object.entries(p.media)) {
			f.files[id] = m.path;
			const kind = p.document.media[id]?.kind;
			if (kind !== 'video' && kind !== 'audio') f.assets[id] = m.path;
			const v = videoFacts(m.record);
			if (v) f.facts[id] = v;
		}
		known.set(p.media, f);
	}
	return f;
}

const MATRICES: Record<string, VideoFacts['color']['matrix']> = {
	bt709: 'bt709',
	smpte170m: 'bt601',
	bt470bg: 'bt601',
	bt2020nc: 'bt2020',
	bt2020c: 'bt2020',
	gbr: 'rgb',
};

function videoFacts(r: MediaRecord): VideoFacts | null {
	const v = r.probe.streams.find((s) => s.type === 'video');
	if (v?.type !== 'video') return null;
	const assumed = assumedVideoColor(v.height);
	return {
		rate: v.frameRate,
		frames: null,
		...(r.probe.variableFrameRate ? { variable: true } : {}),
		color: {
			...assumed,
			matrix: MATRICES[v.color.matrix] ?? assumed.matrix,
			range: v.color.range,
			bitDepth: v.bitDepth,
		},
	};
}
