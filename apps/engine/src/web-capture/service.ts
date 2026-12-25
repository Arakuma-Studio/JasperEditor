// Fast capture of web content (docs/wp-notes/web-capture.md): the wanted frames of a page as pictures in a frame store.
//
// The missing frames are cut into short chunks; each lane (one warm browser with one page) takes the next chunk, so
// lanes that meet a still stretch help with the busy one. A lane asks the page for each frame and takes a picture only
// when Chrome redrew something. Pictures go to worker threads (box, premultiply, compress) and into the store, which
// later captures of the same page complete.
import { type ChildProcess, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rm, stat } from 'node:fs/promises';
import { availableParallelism, freemem } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from '@jasper/project';
import { JobError } from '../jobs/types.ts';
import { joinProRes, proResSink, type SinkOptions, serveHtmlPage, splitFrames } from '../mg-bundles/html.ts';
import { serveBundleForMeasuring } from '../mg-bundles/text-measure.ts';
import { BrowserPool, type PooledBrowser } from '../remotion/browser-pool.ts';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { atomicWriteJson } from '../tools/fs.ts';
import { BrowserGoneError } from './cdp.ts';
import { PageDriver, PageError, type PageProgram } from './driver.ts';
import { FrameExtractor, type FrameExtractorOptions } from './offthread.ts';
import { PicturePacker } from './pack.ts';
import { type CaptureBrowser, launchShell, type ShellOptions } from './shell.ts';
import { htmlProgram, remotionProgram } from './sources.ts';
import { FrameStore, readPicture, type StoredPicture } from './store.ts';

/** Bumped when the same page would give other pixels (driver, reset, colour): part of every key. */
export const WEB_CAPTURE_VERSION = 2;

export type CaptureSource =
	| {
			kind: 'remotion';
			/** The bundle's directory and what identifies its content. */
			dir: string;
			/** Where the bundle is served already: at one address browsers keep its compiled scripts (half of a page load). */
			url?: string;
			contentHash: string;
			compositionId: string;
			inputProps: Record<string, unknown>;
			/** Stands for `inputProps` in the key when they hold what does not change the picture (signed URLs). */
			keyProps?: unknown;
	  }
	| { kind: 'html'; dir: string; contentHash: string; entry: string; query: string };

export type FrameSpan = { start: number; end: number };

export type CaptureRequest = {
	source: CaptureSource;
	width: number;
	height: number;
	fps: { num: number; den: number };
	/** Length of the composition at `fps`. */
	frameCount: number;
	/** Frames wanted now; the store keeps the ones of earlier requests. */
	spans: readonly FrameSpan[];
};

export type CaptureOptions = {
	signal?: AbortSignal;
	/** Pages at once at most (a job's CPU slots); the engine's own bound applies too. */
	lanes?: number;
	/** Nobody waits for it: its browsers run at the lowest CPU priority. */
	idle?: boolean;
	onProgress?(done: number, total: number): void;
	/** A wanted frame can be read from the file `path`: the frames of the store first, then each one captured. */
	onFrame?(frame: number, picture: StoredPicture, path: string): void;
	log?(line: string): void;
};

export type CaptureResult = {
	key: string;
	/** Directory of the frame store. */
	dir: string;
	/** Frames that were missing, pictures Chrome made for them, and distinct pictures of the store now. */
	captured: number;
	pictures: number;
	distinct: number;
	/** `controlled`: only changed frames were captured; `every-frame`: no such signal in this browser or page. */
	mode: 'controlled' | 'every-frame';
};

export type WebCaptureOptions = {
	/** Parent of the stores (`<dir>/<key>`). */
	dir: string;
	/** The browser of the captures; null = none on this computer. */
	browser(): Promise<ShellOptions | null>;
	/** Pages of all captures together (default: half the cores, at most 8). */
	maxLanes?: number;
	timeoutMs?: number;
	/** Video frames for the pages of Remotion compositions; none = a page with such a video fails. */
	frames?: FrameExtractorOptions;
	/** A store is about to be used (cache bookkeeping). */
	onUse?(dir: string): void;
	log?(line: string): void;
};

/** Frames a lane takes at a time. */
const CHUNK_FRAMES = 8;
/** Lanes a capture starts with: one for so many frames. More join when the page turns out to be slow. */
const FRAMES_PER_LANE = 80;
/** Pictures of one lane waiting for the workers and the disk (an uncompressed 4K picture is 33 MB). */
const PICTURES_PER_LANE = 3;
/** After this many frames in a row without a change a picture is taken anyway and compared. */
const AUDIT_FRAMES = 120;
/** Browsers lost during one capture before it fails. */
const MAX_LOSSES = 3;
/** Frames `read` prepares ahead of the one being written, and pictures it keeps. */
const READ_AHEAD = 4;
/** ProRes encoders of one master, and the frames that keep one more of them busy. */
const MAX_ENCODERS = 4;
const FRAMES_PER_ENCODER = 60;
const LANE_BYTES = 400 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 60_000;
const IDLE_NICE = 19;

const cancelled = () => new JobError('JOB_CANCELLED', 'Cancelled');

/** Sorted, disjoint spans inside `[0, frameCount)`. */
export function normaliseSpans(spans: readonly FrameSpan[], frameCount: number): FrameSpan[] {
	const out: FrameSpan[] = [];
	for (const s of [...spans].sort((a, b) => a.start - b.start)) {
		const start = Math.max(0, Math.floor(s.start));
		const end = Math.min(frameCount, Math.ceil(s.end));
		if (!(end > start)) continue;
		const last = out.at(-1);
		if (last && start <= last.end) last.end = Math.max(last.end, end);
		else out.push({ start, end });
	}
	return out;
}

export class WebCaptureService {
	private readonly pool: BrowserPool<CaptureBrowser>;
	private packer: PicturePacker | null = null;
	private readonly frames: FrameExtractor | null;
	/** Captures of a key run one after the other: the second finds the first one's frames. */
	private readonly busy = new Map<string, Promise<unknown>>();
	private readonly products = new Map<string, Promise<string>>();
	private readonly maxLanes: number;
	private lanes = 0;
	private readonly waiting: (() => void)[] = [];

	constructor(private readonly o: WebCaptureOptions) {
		this.maxLanes = Math.max(1, o.maxLanes ?? Math.min(8, Math.floor(availableParallelism() / 2)));
		this.frames = o.frames ? new FrameExtractor(o.frames) : null;
		this.pool = new BrowserPool<CaptureBrowser>({
			healthy: (b) => b.cdp.send('Browser.getVersion').then(() => true),
			reset: async (b) => {
				if (b.cdp.closed) throw new BrowserGoneError('The capture browser is gone');
			},
			dispose: (b) => b.cdp.close(),
			maxIdle: this.maxLanes,
			idleMs: 60_000,
			maxUses: 50,
			...(o.log ? { log: o.log } : {}),
		});
	}

	/** Identity of the store a request reads and completes; null when no browser can capture. */
	async keyOf(req: CaptureRequest): Promise<string | null> {
		const browser = await this.o.browser();
		return browser && this.key(req, browser);
	}

	/** The store of a request's page as it is on disk. */
	async stored(req: CaptureRequest): Promise<FrameStore | null> {
		const key = await this.keyOf(req);
		return key ? FrameStore.load(join(this.o.dir, key)) : null;
	}

	/**
	 * Captures the frames of `req.spans` that its store does not have yet. Fails with a `JobError`: the page's own
	 * (`HTML_*`, `MG_RENDER_FAILED`), `JOB_CANCELLED`, or `WEB_CAPTURE_UNAVAILABLE`. What was captured before a failure
	 * stays in the store.
	 */
	async capture(req: CaptureRequest, o: CaptureOptions = {}): Promise<CaptureResult> {
		const browser = await this.o.browser();
		if (!browser)
			throw new JobError(
				'WEB_CAPTURE_UNAVAILABLE',
				'No browser on this computer can capture web content',
				false,
			);
		const key = await this.key(req, browser);
		for (;;) {
			const running = this.busy.get(key);
			if (!running) break;
			await Promise.race([running.catch(() => undefined), aborted(o.signal)]);
			if (o.signal?.aborted) throw cancelled();
		}
		const run = this.run(key, req, browser, o);
		this.busy.set(key, run);
		try {
			return await run;
		} finally {
			this.busy.delete(key);
		}
	}

	/**
	 * Frames `span` of a page as ProRes 4444, encoded as the pages' masters are, while they are captured: up to
	 * `encoders` at a time write a part each beside `out` (every ProRes frame stands alone), joined losslessly.
	 */
	async master(
		ff: Ffmpeg,
		req: Omit<CaptureRequest, 'spans'>,
		span: FrameSpan,
		out: string,
		o: Omit<CaptureOptions, 'onProgress' | 'onFrame'> & {
			encoders?: number;
			trackChild?(c: ChildProcess): void;
			/** Frames that are captured, and those that are encoded as well. */
			onProgress?(captured: number, encoded: number, total: number): void;
		} = {},
	): Promise<void> {
		const total = span.end - span.start;
		const stop = new AbortController();
		const signal = o.signal ? AbortSignal.any([o.signal, stop.signal]) : stop.signal;
		const frames = new ArrivingFrames();
		// (one listener for all frames: a race with the signal for each would keep their pixels as long as the job)
		signal.addEventListener('abort', () => frames.end(cancelled()), { once: true });
		let captured = 0;
		let encoded = 0;
		const report = () => o.onProgress?.(captured, encoded, total);
		const capture = this.capture(
			{ ...req, spans: [span] },
			{
				signal,
				...(o.lanes ? { lanes: o.lanes } : {}),
				...(o.idle ? { idle: true } : {}),
				...(o.log ? { log: o.log } : {}),
				onFrame(frame, picture, path) {
					frames.arrived(frame, { picture, path });
					captured++;
					report();
				},
			},
		).then(
			() => frames.end(new JobError('MG_RENDER_FAILED', 'A frame was not captured', true)),
			(e: Error) => {
				frames.end(e);
				throw e;
			},
		);
		const encode = this.encode(ff, frames, req, span, out, {
			encoders: o.encoders ?? 1,
			signal,
			...(o.idle ? { nice: IDLE_NICE } : {}),
			...(o.trackChild ? { trackChild: o.trackChild } : {}),
			onFrame() {
				encoded++;
				report();
			},
		});
		try {
			await Promise.all([capture, encode]);
		} catch (e) {
			stop.abort();
			await Promise.allSettled([capture, encode]);
			throw o.signal?.aborted ? cancelled() : e;
		}
	}

	private async encode(
		ff: Ffmpeg,
		frames: ArrivingFrames,
		{ width, height, fps }: Omit<CaptureRequest, 'spans'>,
		range: FrameSpan,
		out: string,
		o: SinkOptions & { encoders: number; signal: AbortSignal; onFrame(): void },
	): Promise<void> {
		const count = range.end - range.start;
		const parts = splitFrames(
			range.start,
			count,
			Math.min(o.encoders, MAX_ENCODERS, Math.ceil(count / FRAMES_PER_ENCODER)),
		).map((part, i) => {
			const file = `${out}.${i}.mov`;
			return { ...part, file, sink: proResSink(ff, { rate: fps, raw: { width, height } }, file, o) };
		});
		try {
			await Promise.all(
				parts.map(async ({ start, count, sink }) => {
					for await (const frame of this.read(frames, start, count, { width, height })) {
						if (o.signal.aborted) throw cancelled();
						await sink.write(frame);
						o.onFrame();
					}
					await sink.end();
				}),
			);
			await joinProRes(
				ff,
				parts.map((p) => p.file),
				out,
				o,
			);
		} catch (e) {
			for (const p of parts) {
				p.sink.kill();
				await rm(p.file, { force: true }).catch(() => undefined);
			}
			throw e;
		}
	}

	/**
	 * Frames `[start, start + count)` in order as they arrive, as RGBA with straight alpha. The buffer of a picture that
	 * lasts several frames is the same one each time.
	 */
	private async *read(
		frames: ArrivingFrames,
		start: number,
		count: number,
		{ width, height }: { width: number; height: number },
	): AsyncGenerator<Uint8Array> {
		/** The last pictures, by digest. */
		const pictures = new Map<string, Promise<Uint8Array>>();
		const pixels = async (frame: number): Promise<Uint8Array> => {
			const { picture, path } = await frames.get(frame);
			let p = pictures.get(picture.digest);
			if (!p) {
				p = readPicture(path, picture).then((packed) => this.workers().straight(packed, width, height));
				p.catch(() => undefined);
				pictures.set(picture.digest, p);
				if (pictures.size > READ_AHEAD) pictures.delete(pictures.keys().next().value!);
			}
			return p;
		};
		const ahead: Promise<Uint8Array>[] = [];
		for (let f = start; f < start + count; f++) {
			while (ahead.length < Math.min(READ_AHEAD, start + count - f)) {
				const p = pixels(f + ahead.length);
				p.catch(() => undefined);
				ahead.push(p);
			}
			yield await ahead.shift()!;
		}
	}

	private workers(): PicturePacker {
		this.packer ??= new PicturePacker(Math.max(2, Math.min(8, Math.floor(availableParallelism() / 3))));
		return this.packer;
	}

	async stop(): Promise<void> {
		await Promise.all([this.pool.stop(), this.packer?.close(), this.frames?.stop()]);
	}

	private async key(req: CaptureRequest, browser: ShellOptions): Promise<string> {
		const { source } = req;
		const material = {
			v: WEB_CAPTURE_VERSION,
			source:
				source.kind === 'html'
					? { kind: 'html', content: source.contentHash, entry: source.entry, query: source.query }
					: {
							kind: 'remotion',
							content: source.contentHash,
							compositionId: source.compositionId,
							props: source.keyProps === undefined ? source.inputProps : source.keyProps,
						},
			size: [req.width, req.height],
			fps: [req.fps.num, req.fps.den],
			frames: req.frameCount,
			// The browser rasterises: another version or back end may round an edge differently.
			browser: [await this.product(browser.executable), browser.controlled, browser.gl],
		};
		return createHash('sha256').update(canonicalJson(material)).digest('hex').slice(0, 40);
	}

	/** The browser's version (its size and time where it does not tell), read once per file. */
	private async product(executable: string): Promise<string> {
		const st = await stat(executable);
		const file = `${st.size}:${Math.round(st.mtimeMs)}`;
		const id = `${executable}|${file}`;
		let p = this.products.get(id);
		if (!p) {
			p = new Promise((resolve) => {
				execFile(executable, ['--version'], { timeout: 10_000 }, (error, stdout) =>
					resolve((!error && /\d+(\.\d+){2,}/.exec(stdout)?.[0]) || file),
				);
			});
			this.products.set(id, p);
		}
		return p;
	}

	private async run(
		key: string,
		req: CaptureRequest,
		browser: ShellOptions,
		o: CaptureOptions,
	): Promise<CaptureResult> {
		const dir = join(this.o.dir, key);
		this.o.onUse?.(dir);
		const store = await FrameStore.open(dir, req);
		const missing: number[] = [];
		for (const s of normaliseSpans(req.spans, req.frameCount))
			for (let f = s.start; f < s.end; f++)
				if (store.has(f)) o.onFrame?.(f, store.index.pictures[store.index.frames[f]!]!, store.file);
				else missing.push(f);
		const result = (pictures: number, every: boolean): CaptureResult => ({
			key,
			dir,
			captured: missing.length,
			pictures,
			distinct: store.index.pictures.length,
			mode: every ? 'every-frame' : 'controlled',
		});
		if (missing.length === 0) return result(0, !browser.controlled);
		if (o.signal?.aborted) throw cancelled();
		const served = await serve(req, (await this.frames?.port()) ?? 0);
		const task = new CaptureTask(store, served.program, missing, !browser.controlled, o, {
			acquire: () =>
				this.pool.acquire({
					key: JSON.stringify([browser, !!o.idle]),
					launch: () => launchShell(browser, o.idle ? IDLE_NICE : 0),
				}),
			pack: (png) => this.workers().pack(png, req.width, req.height),
			timeoutMs: this.o.timeoutMs ?? PAGE_TIMEOUT_MS,
		});
		const onAbort = () => task.cancel();
		o.signal?.addEventListener('abort', onAbort, { once: true });
		const t0 = performance.now();
		let unsaved = null as Error | null;
		try {
			const want = Math.min(o.lanes ?? this.maxLanes, byMemory());
			await this.runLanes(task, Math.max(1, want), o.signal);
		} catch (e) {
			if (o.signal?.aborted) throw cancelled();
			if (e instanceof JobError) throw e;
			if (e instanceof PageError) throw new JobError(e.code, e.message, false, e.detail);
			throw new JobError('MG_RENDER_FAILED', String((e as Error)?.message ?? e).slice(0, 1200), true);
		} finally {
			o.signal?.removeEventListener('abort', onAbort);
			// What was captured before a failure or a cancel is kept.
			await task.settle();
			await store
				.flush()
				.then(() =>
					atomicWriteJson(join(dir, 'meta.json'), {
						kind: 'web-frames',
						lastUsedAt: new Date().toISOString(),
					}),
				)
				.catch((e: Error) => {
					unsaved = e;
				});
			await store.close();
			await served.close();
		}
		if (o.signal?.aborted) throw cancelled();
		if (unsaved) throw new JobError('E_IO', `The captured frames were not written: ${unsaved.message}`, true);
		o.log?.(
			`web-capture: ${missing.length} frame(s) of ${req.width}x${req.height} in ${Math.round(performance.now() - t0)} ms: ${task.pictures} picture(s) taken, ${store.index.pictures.length} distinct in the store${task.every ? ', every frame captured' : ''}; lane time: ${Object.entries(
				task.spent,
			)
				.map(([k, v]) => `${k} ${Math.round(v)} ms`)
				.join(', ')}`,
		);
		return result(task.pictures, task.every);
	}

	/**
	 * Runs up to `most` lanes of `task`: the first as soon as the engine has a lane free, the others while there is one
	 * and work for it. Settles when every lane ended; fails with the first failure.
	 */
	private async runLanes(task: CaptureTask, most: number, signal: AbortSignal | undefined): Promise<void> {
		const running = new Set<Promise<void>>();
		let failure: { error: unknown } | null = null;
		const start = () => {
			const lane = task
				.lane(grow)
				.catch((error: unknown) => {
					failure ??= { error };
				})
				.finally(() => {
					running.delete(lane);
					this.lanes--;
					this.waiting.shift()?.();
				});
			running.add(lane);
		};
		const grow = () => {
			while (running.size < most && this.lanes < this.maxLanes && task.wants(running.size + 1)) {
				this.lanes++;
				start();
			}
		};
		while (this.lanes >= this.maxLanes) {
			let wake!: () => void;
			const free = new Promise<void>((resolve) => {
				wake = resolve;
			});
			this.waiting.push(wake);
			await Promise.race([free, aborted(signal)]);
			const i = this.waiting.indexOf(wake);
			if (i >= 0) this.waiting.splice(i, 1);
			if (signal?.aborted) {
				if (i < 0) this.waiting.shift()?.();
				throw cancelled();
			}
		}
		this.lanes++;
		start();
		grow();
		while (running.size) await Promise.race(running);
		if (failure) throw (failure as { error: unknown }).error;
	}
}

type ArrivedFrame = { picture: StoredPicture; path: string };

/** The frames of a capture for a reader that may ask for them before they are there. */
class ArrivingFrames {
	private readonly frames = new Map<
		number,
		{ promise: Promise<ArrivedFrame>; resolve(f: ArrivedFrame): void; reject(e: Error): void }
	>();
	private missing: Error | null = null;

	get(frame: number): Promise<ArrivedFrame> {
		return this.slot(frame).promise;
	}

	arrived(frame: number, f: ArrivedFrame): void {
		this.slot(frame).resolve(f);
	}

	/** No more frames come: who waits for one gets `why`. */
	end(why: Error): void {
		this.missing = why;
		for (const s of this.frames.values()) s.reject(why);
	}

	private slot(frame: number) {
		let s = this.frames.get(frame);
		if (!s) {
			let resolve!: (f: ArrivedFrame) => void;
			let reject!: (e: Error) => void;
			const promise = new Promise<ArrivedFrame>((yes, no) => {
				resolve = yes;
				reject = no;
			});
			promise.catch(() => undefined);
			s = { promise, resolve, reject };
			if (this.missing) reject(this.missing);
			this.frames.set(frame, s);
		}
		return s;
	}
}

/** Lanes the free memory holds (half of it is left to the rest of the computer). */
function byMemory(): number {
	const free = process.availableMemory?.() ?? freemem();
	return Math.max(1, Math.floor(free / 2 / LANE_BYTES));
}

function aborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) resolve();
		else signal?.addEventListener('abort', () => resolve(), { once: true });
	});
}

async function serve(
	req: CaptureRequest,
	proxyPort: number,
): Promise<{ program: PageProgram; close(): Promise<void> }> {
	const { source, width, height } = req;
	const fps = req.fps.num / req.fps.den;
	if (source.kind === 'html') {
		const served = await serveHtmlPage(source.dir, source.entry);
		const program = htmlProgram({
			base: served.base,
			entry: source.entry,
			query: source.query,
			width,
			height,
			fps,
			durationInFrames: req.frameCount,
			timeoutMs: 30_000,
		});
		return { program, close: served.close };
	}
	const served = source.url
		? { url: source.url, close: async () => undefined }
		: await serveBundleForMeasuring(source.dir, {
				bootstrap: false,
				immutable: true,
				withholdSourceMaps: true,
			});
	const program = remotionProgram({
		url: served.url,
		compositionId: source.compositionId,
		inputProps: source.inputProps,
		proxyPort,
		width,
		height,
		fps,
		durationInFrames: req.frameCount,
	});
	return { program, close: served.close };
}

type TaskPorts = {
	acquire(): Promise<PooledBrowser<CaptureBrowser>>;
	pack(png: Uint8Array): ReturnType<PicturePacker['pack']>;
	timeoutMs: number;
};

/** One capture: the chunks still to do and what its lanes share. */
class CaptureTask {
	private readonly chunks: number[][] = [];
	private readonly held = new Set<PooledBrowser<CaptureBrowser>>();
	/** Pictures being packed, by digest: a second lane with the same one waits for it. */
	private readonly packing = new Map<string, Promise<number>>();
	private readonly work = new Set<Promise<unknown>>();
	private losses = 0;
	private done = 0;
	private readonly total: number;
	private stopped = false;
	/** Time the lanes spent on their frames, and the last page load. */
	private busyMs = 0;
	private loadMs = 0;
	/** Where the lanes' time went (added up over them): page loads, seeks, pictures, waiting for the packers. */
	readonly spent = { load: 0, seek: 0, picture: 0, pack: 0 };
	/** Pictures Chrome made. */
	pictures = 0;

	constructor(
		private readonly store: FrameStore,
		private readonly program: PageProgram,
		missing: readonly number[],
		/** Every frame is captured: the browser tells no changes, or the page changed without telling. */
		public every: boolean,
		private readonly o: CaptureOptions,
		private readonly ports: TaskPorts,
	) {
		this.total = missing.length;
		for (let i = 0; i < missing.length; i += CHUNK_FRAMES)
			this.chunks.push(missing.slice(i, i + CHUNK_FRAMES));
	}

	/** Ends the lanes at once: their browsers are closed under them. */
	cancel(): void {
		this.stopped = true;
		for (const b of this.held) void b.instance.cdp.close();
	}

	/** Waits for the pictures on their way to the store. */
	async settle(): Promise<void> {
		while (this.work.size) await Promise.allSettled([...this.work]);
	}

	/**
	 * Whether a `count`th lane is worth its page load: there are frames enough for it, or what is left takes the lanes
	 * there are more than twice the time a page took to load.
	 */
	wants(count: number): boolean {
		if (this.stopped || this.chunks.length < count) return false;
		if (count <= Math.ceil(this.total / FRAMES_PER_LANE)) return true;
		if (this.done === 0) return false;
		return (this.chunks.length * CHUNK_FRAMES * (this.busyMs / this.done)) / count > 2 * this.loadMs;
	}

	/** Captures chunks until none is left; `grow` is told whenever one is done. */
	async lane(grow: () => void): Promise<void> {
		while (!this.stopped && this.chunks.length) {
			let browser: PooledBrowser<CaptureBrowser> | null = null;
			try {
				browser = await this.ports.acquire();
				this.held.add(browser);
				if (this.stopped) return;
				await this.drive(browser.instance, grow);
			} catch (e) {
				if (this.stopped) return;
				if (!(e instanceof BrowserGoneError) || ++this.losses > MAX_LOSSES) {
					this.cancel();
					throw e;
				}
				this.o.log?.(`web-capture: ${e.message}; its frames are captured again in another browser`);
				await browser?.instance.cdp.close();
			} finally {
				if (browser) {
					this.held.delete(browser);
					await browser.close();
				}
			}
		}
	}

	private async drive(browser: CaptureBrowser, grow: () => void): Promise<void> {
		let page: PageDriver | null = null;
		/** The page's last picture, and the frames since then that nothing was reported for: theirs, once that is certain. */
		let last: { digest: string; number: Promise<number> } | null = null;
		let unseen: number[] = [];
		let chunk: number[] = [];
		const pictures: Promise<number>[] = [];
		const frames: Promise<void>[] = [];
		const shoot = async (p: PageDriver) => {
			const t = performance.now();
			const png = await p.capture();
			this.spent.picture += performance.now() - t;
			this.pictures++;
			const digest = createHash('sha256').update(png).digest('hex').slice(0, 32);
			const number = this.keep(digest, png);
			pictures.push(number);
			if (pictures.length > PICTURES_PER_LANE) {
				const t = performance.now();
				await pictures.shift();
				this.spent.pack += performance.now() - t;
			}
			return { digest, number };
		};
		const again = (list: number[]) => {
			if (list.length === 0) return;
			this.done -= list.length;
			this.chunks.unshift(list);
		};
		const give = (frame: number, number: Promise<number>) =>
			frames.push(this.track(number.then((n) => this.give(frame, n))));
		const confirm = () => {
			for (const f of unseen) give(f, last!.number);
			unseen = [];
		};
		/** Compares the page with its last picture although nothing was reported; a difference ends the trust in reports. */
		const audit = async (p: PageDriver) => {
			if (!last || unseen.length === 0) return;
			const now = await shoot(p);
			if (now.digest !== last.digest) {
				this.o.log?.('web-capture: the page changed without telling; every frame is captured');
				this.every = true;
				again(unseen);
				unseen = [];
			}
			confirm();
			last = now;
		};
		try {
			for (;;) {
				if (this.stopped) return;
				if (chunk.length === 0) {
					if (this.chunks.length === 0 && page) await audit(page);
					const next = this.chunks.shift();
					if (!next) break;
					chunk = next;
					grow();
				}
				const frame = chunk[0]!;
				if (!page?.reaches(frame)) {
					if (page) await audit(page);
					await page?.close();
					last = null;
					const loading = performance.now();
					page = await PageDriver.open(browser, this.program, { timeoutMs: this.ports.timeoutMs });
					this.loadMs = performance.now() - loading;
					this.spent.load += this.loadMs;
				}
				const t = performance.now();
				const changed = await page.seek(frame);
				this.spent.seek += performance.now() - t;
				if (changed || this.every || !last) {
					const now = await shoot(page);
					confirm();
					last = now;
					give(frame, last.number);
				} else {
					unseen.push(frame);
					if (unseen.length >= AUDIT_FRAMES) await audit(page);
				}
				this.busyMs += performance.now() - t;
				this.done++;
				this.o.onProgress?.(this.done, this.total);
				chunk.shift();
			}
			await Promise.all(frames);
		} catch (e) {
			// (frames nobody has looked at since the last picture are captured again too)
			again(unseen);
			throw e;
		} finally {
			if (chunk.length) this.chunks.unshift(chunk);
			if (!browser.cdp.closed) await page?.close();
		}
	}

	private give(frame: number, picture: number): void {
		this.store.setFrame(frame, picture);
		this.o.onFrame?.(frame, this.store.index.pictures[picture]!, this.store.file);
	}

	/** The number of a picture in the store, packing it when it is new. */
	private keep(digest: string, png: Buffer): Promise<number> {
		// (the store knows a picture before all of it is written)
		let p = this.packing.get(digest);
		if (!p) {
			const known = this.store.pictureOf(digest);
			if (known !== undefined) return Promise.resolve(known);
			p = this.track(this.ports.pack(png).then((packed) => this.store.add(digest, packed)));
			this.packing.set(digest, p);
			void p.finally(() => this.packing.delete(digest)).catch(() => undefined);
		}
		return p;
	}

	private track<T>(p: Promise<T>): Promise<T> {
		this.work.add(p);
		p.finally(() => this.work.delete(p)).catch(() => undefined);
		return p;
	}
}
