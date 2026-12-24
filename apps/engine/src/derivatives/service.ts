// Derivatives (ARCHITECTURE §9.4, S04 §7): keyframe index, poster, filmstrip sprite + index, waveform peaks,
// proxies, playback audio. Content-addressed under `<appdir>/cache/<fingerprintHex>/<kind>-<paramsHash>.<ext>` (S04:CA-001),
// so the same file in several projects shares artifacts, and a job whose artifact exists completes at once.
import { createHash } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
	DERIVATIVE_KINDS,
	type DerivativeKind,
	type DerivativeStatus,
	type EngineJob,
	type JobKind,
	type PeaksHeader,
	type PlaybackAudioHeader,
	type SpriteIndex,
} from '@jasper/api';
import { needsPlaybackAudio } from '@jasper/project';
import type { Broadcaster } from '../events/broadcaster.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { type JobContext, JobError, type JobPriority } from '../jobs/types.ts';
import { alphaDecoder } from '../media/alpha.ts';
import { fingerprintHex } from '../media/fingerprint.ts';
import type { MediaRecord, MediaRegistry } from '../media/registry.ts';
import { audioEncodeArgs, type EncoderService, videoEncodeArgs } from '../tools/encoders.ts';
import { type Ffmpeg, sec, selfCheck } from '../tools/ffmpeg.ts';
import { atomicWriteJson, exists } from '../tools/fs.ts';
import type { SpawnOptions } from '../tools/process.ts';
import { PEAKS_PER_SECOND, PEAKS_SAMPLE_RATE, planarBytes, reducePeaksFromChild } from './peaks.ts';
import { needsScrubCopy, SCRUB_PARAMS, scrubArgs, scrubBytes, scrubEncoder } from './scrub.ts';
import { keyframeTimes, sparseDecode, takesInputBsf, videoIndex } from './video-index.ts';

/** Generator versions: bumping one invalidates only that artifact kind (S04:CA-002). */
const GENERATOR_VERSIONS: Record<DerivativeKind, number> = {
	keyframes: 1,
	poster: 1,
	sprite: 1,
	// v2: streams are keyed by the container stream index (S01 `channels.streamIndex`), not the audio ordinal.
	peaks: 2,
	'proxy-720': 1,
	'proxy-540': 1,
	'playback-audio': 1,
	scrub: 1,
};

const SPRITE_TILE_WIDTH = 160;
const SPRITE_COLUMNS = 10;
const SPRITE_TILES_PER_SHEET = 100;
const POSTER_WIDTH = 320;

const JOB_KIND: Record<DerivativeKind, JobKind> = {
	keyframes: 'keyframes',
	poster: 'poster',
	sprite: 'sprite',
	peaks: 'peaks',
	'proxy-720': 'proxy',
	'proxy-540': 'proxy',
	'playback-audio': 'playback-audio',
	scrub: 'scrub',
};
const SLOTS: Record<DerivativeKind, number> = {
	keyframes: 1,
	poster: 1,
	sprite: 1,
	peaks: 1,
	'proxy-720': 4,
	'proxy-540': 4,
	'playback-audio': 1,
	scrub: 1,
};
const TITLES: Record<DerivativeKind, string> = {
	keyframes: 'Keyframe index',
	poster: 'Poster frame',
	sprite: 'Thumbnails',
	peaks: 'Waveform',
	'proxy-720': 'Proxy 720p',
	'proxy-540': 'Proxy 540p',
	'playback-audio': 'Playback audio',
	scrub: 'Scrubbing copy',
};

/** What `alphaProxy` needs from a media record. */
type AlphaSource = Pick<MediaRecord, 'kind' | 'probe'>;

type DerivativeJobInput = { mediaKey: string; kind: DerivativeKind };

type ArtifactPaths = {
	/** The file whose existence marks the artifact complete (JSON header / index / media file). */
	main: string;
	/** Directory with sheets/streams (sprite, peaks). */
	dir: string | null;
	hash: string;
};

/**
 * Proxies of sources with an alpha channel keep it: VP9 `yuva420p` in WebM, which Chromium plays with
 * transparency (H.264 has no alpha: an MP4 proxy of a ProRes 4444 overlay would hide the footage under it).
 */
const ALPHA_PROXY_ENCODER = 'libvpx-vp9';

function paramsFor(kind: DerivativeKind, proxyEncoder?: string | null, alpha = false) {
	// Proxies made by another encoder than libx264 get their own cache key (D-13); libx264 proxies keep the
	// historical key so existing caches stay valid.
	const enc = alpha
		? { enc: ALPHA_PROXY_ENCODER, alpha: 'yuva420p' }
		: proxyEncoder && proxyEncoder !== 'libx264'
			? { enc: proxyEncoder }
			: {};
	switch (kind) {
		case 'poster':
			return { width: POSTER_WIDTH, at: 0.1 };
		case 'sprite':
			return { tileWidth: SPRITE_TILE_WIDTH, columns: SPRITE_COLUMNS, perSheet: SPRITE_TILES_PER_SHEET };
		case 'peaks':
			return { pps: PEAKS_PER_SECOND, rate: PEAKS_SAMPLE_RATE };
		case 'proxy-720':
			return { height: 720, gop: 15, crf: 23, ...enc };
		case 'proxy-540':
			return { height: 540, gop: 15, crf: 26, ...enc };
		case 'playback-audio':
			return { codec: PLAYBACK_AUDIO_CODEC, format: 'wav' };
		case 'scrub':
			return SCRUB_PARAMS;
		default:
			return {};
	}
}

function paramsHash(kind: DerivativeKind, proxyEncoder?: string | null, alpha = false): string {
	return createHash('sha256')
		.update(JSON.stringify({ kind, v: GENERATOR_VERSIONS[kind], p: paramsFor(kind, proxyEncoder, alpha) }))
		.digest('hex')
		.slice(0, 12);
}

/** pp-wma-preview: the playback audio is 32-bit float PCM in WAV (RF64 past 4 GiB), see `playbackAudio`. */
const PLAYBACK_AUDIO_CODEC = 'pcm_f32le';

type KindSource = Pick<MediaRecord, 'kind' | 'hasAudio' | 'container' | 'probe'> &
	Partial<Pick<MediaRecord, 'vector' | 'lottie' | 'browserPlayable'>>;

/** Which derivative kinds make sense for a media record. */
function applicableKinds(r: KindSource): DerivativeKind[] {
	// imports: vector stills and Lottie animations are drawn by the composition (posters come from the client).
	if (r.vector || r.lottie) return [];
	// pp-wma-preview: audio the browser cannot decode (WMA, AC-3, ALAC…) gets a playback copy for previews.
	const playback = needsPlaybackAudio(r) ? (['playback-audio'] as const) : [];
	switch (r.kind) {
		case 'video':
			return [
				'keyframes',
				'poster',
				'sprite',
				...(r.hasAudio ? (['peaks'] as const) : []),
				'proxy-720',
				'proxy-540',
				...(r.browserPlayable !== 'no' && !r.probe.hasAlpha ? (['scrub'] as const) : []),
				...playback,
			];
		case 'animated-image':
			return ['poster', 'sprite'];
		case 'image':
			return ['poster'];
		case 'audio':
			return ['peaks', ...playback];
		default:
			return [];
	}
}

/** Kinds queued automatically after registration (S04:IN-011, ARCHITECTURE §9.4). */
function autoKinds(r: KindSource & Pick<MediaRecord, 'browserPlayable'>): DerivativeKind[] {
	if (r.kind !== 'video') return applicableKinds(r);
	return [
		'keyframes',
		'poster',
		...(r.hasAudio ? (['peaks'] as const) : []),
		...(needsPlaybackAudio(r) ? (['playback-audio'] as const) : []),
		'sprite',
		...(r.browserPlayable === 'no' ? (['proxy-720'] as const) : []),
	];
}

export class DerivativeService {
	private readonly failures = new Map<string, string>();

	constructor(
		private readonly deps: {
			cacheDir: string;
			ff: Ffmpeg;
			encoders: EncoderService;
			queue: JobQueue;
			registry: MediaRegistry;
			broadcaster: Broadcaster;
		},
	) {}

	/** Registers the job runners for keyframes/poster/sprite/peaks/proxy/playback audio. */
	registerRunners(): void {
		const runner = (ctx: JobContext) => this.run(ctx);
		for (const k of ['keyframes', 'poster', 'sprite', 'peaks', 'proxy', 'playback-audio', 'scrub'] as const)
			this.deps.queue.registerRunner(k, runner);
	}

	/** The proxy encoder choice (null: no usable video encoder). */
	private proxyChoice() {
		return this.deps.encoders.select({ purpose: 'proxy' });
	}

	/**
	 * True when the proxies of this media are VP9 WebM with alpha instead of the regular MP4: a video with
	 * an alpha channel, on a build that has libvpx-vp9.
	 */
	private alphaProxy(r: AlphaSource | null | undefined): boolean {
		return !!r && r.kind === 'video' && r.probe.hasAlpha && this.deps.encoders.has(ALPHA_PROXY_ENCODER);
	}

	private hashOf(kind: DerivativeKind, alpha = false): string {
		const proxy = kind.startsWith('proxy-');
		return paramsHash(kind, proxy ? (this.proxyChoice()?.encoder ?? null) : null, proxy && alpha);
	}

	/** Artifact paths; pass the media record (`r`) for proxies so alpha sources resolve to their WebM. */
	paths(fingerprint: string, kind: DerivativeKind, r?: AlphaSource | null): ArtifactPaths {
		const alpha = kind.startsWith('proxy-') && this.alphaProxy(r);
		const hash = this.hashOf(kind, alpha);
		const base = join(this.deps.cacheDir, fingerprintHex(fingerprint));
		switch (kind) {
			case 'keyframes':
				return { main: join(base, `keyframes-${hash}.json`), dir: null, hash };
			case 'poster':
				return { main: join(base, `poster-${hash}.jpg`), dir: null, hash };
			case 'sprite':
				return { main: join(base, `sprite-${hash}.json`), dir: join(base, `sprite-${hash}`), hash };
			case 'peaks':
				return { main: join(base, `peaks-${hash}.json`), dir: join(base, `peaks-${hash}`), hash };
			case 'playback-audio':
				return {
					main: join(base, `playback-audio-${hash}.json`),
					dir: join(base, `playback-audio-${hash}`),
					hash,
				};
			default:
				return { main: join(base, `${kind}-${hash}.${alpha ? 'webm' : 'mp4'}`), dir: null, hash };
		}
	}

	/** Public URL of an artifact (the params hash is the cache-busting query, S04:MS-002). */
	url(mediaKey: string, kind: DerivativeKind): string {
		const h = this.hashOf(kind, this.alphaProxy(this.deps.registry.get(mediaKey)));
		const k = encodeURIComponent(mediaKey);
		switch (kind) {
			case 'keyframes':
				return `/media/${k}/keyframes.json?v=${h}`;
			case 'poster':
				return `/media/${k}/poster.jpg?v=${h}`;
			case 'sprite':
				return `/media/${k}/sprite.json?v=${h}`;
			case 'peaks':
				return `/media/${k}/peaks.json?v=${h}`;
			case 'proxy-720':
				return `/media/${k}/proxy/720?v=${h}`;
			case 'proxy-540':
				return `/media/${k}/proxy/540?v=${h}`;
			case 'playback-audio':
				return `/media/${k}/playback-audio.json?v=${h}`;
			case 'scrub':
				return `/media/${k}/scrub?v=${h}`;
		}
	}

	private dedupeKey(r: MediaRecord, kind: DerivativeKind): string {
		const fp = fingerprintHex(r.fingerprint);
		return kind.startsWith('proxy-') ? `proxy:${kind.slice(6)}:${fp}` : `${kind}:${fp}`;
	}

	async isReady(r: MediaRecord, kind: DerivativeKind): Promise<boolean> {
		return exists(this.paths(r.fingerprint, kind, r).main);
	}

	/** Per-kind status for `GET /api/media/:key` (S01:LIFE-050 shape). */
	async status(r: MediaRecord): Promise<Record<DerivativeKind, DerivativeStatus>> {
		const out = {} as Record<DerivativeKind, DerivativeStatus>;
		const dedupeKeys = new Set(DERIVATIVE_KINDS.map((kind) => this.dedupeKey(r, kind)));
		const active = this.deps.queue.list({ active: true, dedupeKeys });
		for (const kind of DERIVATIVE_KINDS) {
			if (await this.isReady(r, kind)) {
				out[kind] = { state: 'ready', progress: 1, url: this.url(r.mediaKey, kind) };
				continue;
			}
			const job = active.find((j) => j.dedupeKey === this.dedupeKey(r, kind));
			if (job) {
				out[kind] = {
					state: job.state === 'queued' ? 'queued' : 'running',
					progress: job.progress ?? 0,
					jobId: job.id,
				};
				continue;
			}
			const err = this.failures.get(this.dedupeKey(r, kind));
			out[kind] = err ? { state: 'failed', progress: 0, error: err } : { state: 'none', progress: 0 };
		}
		return out;
	}

	/** Queues derivative jobs (deduplicated; artifacts that exist complete immediately, S04:JB-014). */
	request(
		r: MediaRecord,
		kinds: readonly DerivativeKind[],
		opts: { priority?: JobPriority; origin?: EngineJob['origin']; projectId?: string } = {},
	): EngineJob[] {
		const applicable = new Set(applicableKinds(r));
		const jobs: EngineJob[] = [];
		for (const kind of kinds) {
			if (!applicable.has(kind)) continue;
			// The playback audio is interactive: until it exists a preview of the media is silent.
			const priority =
				opts.priority ??
				(kind === 'sprite' || kind === 'scrub' || kind.startsWith('proxy-')
					? ('background' as const)
					: ('interactive' as const));
			jobs.push(
				this.deps.queue.submit({
					kind: JOB_KIND[kind],
					title: `${TITLES[kind]} – ${r.originalName}`,
					priority,
					cpuSlots: SLOTS[kind],
					origin: opts.origin ?? { type: 'system' },
					assetId: r.mediaKey,
					...(opts.projectId ? { projectId: opts.projectId } : {}),
					dedupeKey: this.dedupeKey(r, kind),
					input: { mediaKey: r.mediaKey, kind } satisfies DerivativeJobInput,
				}),
			);
		}
		return jobs;
	}

	/**
	 * S04:CA-004 (M3, wp-m3-cachegc): the automatic artifacts of a media that are missing — never made, or removed by
	 * the cache GC — are queued again (failed ones stay failed until retried). Returns the jobs queued.
	 */
	regenerateMissing(
		r: MediaRecord,
		status: Readonly<Record<DerivativeKind, DerivativeStatus>>,
		projectId?: string,
	): EngineJob[] {
		const missing = autoKinds(r).filter((k) => status[k]?.state === 'none');
		return missing.length ? this.request(r, missing, projectId ? { projectId } : {}) : [];
	}

	private readonly scrubless = new Set<string>();

	/**
	 * Starts the next scrubbing copy some of these media lack: one at a time, never beyond `budget` bytes of them. The
	 * client asks again when it is idle.
	 */
	async nextScrub(
		keys: readonly string[],
		budget: number | null,
	): Promise<{ state: 'working' | 'done' | 'full' | 'unavailable'; jobs: EngineJob[] }> {
		const { queue, registry, ff, cacheDir } = this.deps;
		if (!scrubEncoder(this.deps.encoders)) return { state: 'unavailable', jobs: [] };
		const active = queue.list({ active: true }).filter((j) => j.dedupeKey?.startsWith('scrub:'));
		if (active.length) return { state: 'working', jobs: active };
		for (const key of keys) {
			const r = registry.get(key);
			if (!r || this.scrubless.has(r.fingerprint) || this.failures.has(this.dedupeKey(r, 'scrub'))) continue;
			if (await this.isReady(r, 'scrub')) continue;
			const src = await registry.resolvePath(key);
			if (!src) continue;
			if (!(await needsScrubCopy(ff, r, src).catch(() => false))) {
				this.scrubless.add(r.fingerprint);
				continue;
			}
			if (budget !== null && (await scrubBytes(cacheDir)) >= budget) return { state: 'full', jobs: [] };
			return { state: 'working', jobs: this.request(r, ['scrub']) };
		}
		return { state: 'done', jobs: [] };
	}

	private async scrub(ctx: JobContext, r: MediaRecord, src: string, p: ArtifactPaths): Promise<void> {
		const tmp = this.tmpName(p.main);
		ctx.addPartial(tmp);
		const { ff, encoders } = this.deps;
		const tries = await scrubArgs(ff, encoders, r, src, tmp);
		if (!tries.length) throw new JobError('ENCODER_UNAVAILABLE', 'No hardware video encoder', false);
		const dur = r.durationSec ?? 0;
		for (const [i, args] of tries.entries()) {
			try {
				await ff.run(args, {
					signal: ctx.signal,
					onSpawn: ctx.trackChild,
					nice: 19,
					onProgress: (pr) => dur > 0 && ctx.progress(pr.outTimeUs / 1e6 / dur),
				});
				break;
			} catch (e) {
				if (ctx.signal.aborted || i === tries.length - 1) throw e;
			}
		}
		await rename(tmp, p.main);
	}

	/** IN-011 follow-up jobs after registration. */
	autoQueue(r: MediaRecord, projectId?: string): EngineJob[] {
		return this.request(r, autoKinds(r), { ...(projectId ? { projectId } : {}) });
	}

	private async run(ctx: JobContext) {
		const input = ctx.input as DerivativeJobInput;
		const r = this.deps.registry.get(input.mediaKey);
		if (!r) throw new JobError('ASSET_NOT_FOUND', `Unknown media ${input.mediaKey}`, false);
		const p = this.paths(r.fingerprint, input.kind, r);
		const dk = this.dedupeKey(r, input.kind);
		if (!(await exists(p.main))) {
			const src = await this.deps.registry.resolvePath(r.mediaKey);
			if (!src) throw new JobError('ASSET_NOT_FOUND', `Media ${r.originalName} is offline`, true);
			await mkdir(dirname(p.main), { recursive: true });
			try {
				switch (input.kind) {
					case 'keyframes':
						await this.keyframes(ctx, src, p);
						break;
					case 'poster':
						await this.poster(ctx, r, src, p);
						break;
					case 'sprite':
						await this.sprite(ctx, r, src, p);
						break;
					case 'peaks':
						await this.peaks(ctx, r, src, p);
						break;
					case 'proxy-720':
					case 'proxy-540':
						await this.proxy(ctx, r, src, p, input.kind === 'proxy-720' ? 720 : 540);
						break;
					case 'playback-audio':
						await this.playbackAudio(ctx, r, src, p);
						break;
					case 'scrub':
						await this.scrub(ctx, r, src, p);
						break;
				}
			} catch (e) {
				if (!ctx.signal.aborted) this.failures.set(dk, (e as Error).message.slice(0, 500));
				throw e;
			}
		}
		this.failures.delete(dk);
		const url = this.url(r.mediaKey, input.kind);
		this.deps.broadcaster.publish('derivative.ready', { mediaKey: r.mediaKey, kind: input.kind, url });
		return { mediaKey: r.mediaKey, kind: input.kind, url };
	}

	private tmpName(file: string): string {
		return `${file}.${Date.now().toString(36)}.partial${file.slice(file.lastIndexOf('.'))}`;
	}

	private async keyframes(ctx: JobContext, src: string, p: ArtifactPaths): Promise<void> {
		const opts = { signal: ctx.signal, onSpawn: ctx.trackChild };
		const index = await videoIndex(this.deps.ff, src, opts);
		const times = index ? keyframeTimes(index) : await this.decodedKeyframes(src, opts);
		await atomicWriteJson(p.main, { version: 1, times });
	}

	/** Keyframe times of a file whose packets carry none: from the decoded keyframes. */
	private async decodedKeyframes(src: string, opts: SpawnOptions): Promise<number[]> {
		const args = ['-select_streams', 'v:0', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time'];
		const text = await this.deps.ff.probeText([...args, '-of', 'csv=p=0', src], opts);
		return text
			.split('\n')
			.map((l) => Number.parseFloat(l.trim().split(',')[0] ?? ''))
			.filter((t) => Number.isFinite(t))
			.sort((a, b) => a - b);
	}

	private async poster(ctx: JobContext, r: MediaRecord, src: string, p: ArtifactPaths): Promise<void> {
		const at = r.durationSec && r.kind === 'video' ? r.durationSec * 0.1 : 0;
		const tmp = this.tmpName(p.main);
		ctx.addPartial(tmp);
		await this.deps.ff.run(
			[
				...(at > 0 ? ['-ss', sec(at)] : []),
				'-i',
				src,
				'-frames:v',
				'1',
				'-vf',
				`scale=${POSTER_WIDTH}:-2`,
				'-q:v',
				'3',
				'-threads',
				String(ctx.slots),
				'-f',
				'image2',
				tmp,
			],
			{ signal: ctx.signal, onSpawn: ctx.trackChild },
		);
		await rename(tmp, p.main);
	}

	/** The frames a filmstrip shows, when they can be decoded without the others (null: decode everything). */
	private async sparseSprite(src: string, interval: number, tiles: number, opts: SpawnOptions) {
		const index = await videoIndex(this.deps.ff, src, opts);
		if (!index) return null;
		const version = index.allKey ? (await selfCheck(this.deps.ff.bins)).ffmpegVersion : null;
		return sparseDecode(index, interval, tiles, takesInputBsf(version));
	}

	private async sprite(ctx: JobContext, r: MediaRecord, src: string, p: ArtifactPaths): Promise<void> {
		const dur = r.durationSec ?? 0;
		const interval = r.kind === 'animated-image' ? Math.max(dur / 20, 0.05) : Math.max(1, dur / 200); // S04:TH-002/004
		const expected = Math.max(1, Math.round(dur / interval));
		const display = r.display ?? { width: 16, height: 9 };
		const tileHeight = Math.max(2, 2 * Math.round((SPRITE_TILE_WIDTH * display.height) / display.width / 2));
		const rows = SPRITE_TILES_PER_SHEET / SPRITE_COLUMNS;
		const tmpDir = `${p.dir}.${Date.now().toString(36)}.partial`;
		ctx.addPartial(tmpDir);
		await mkdir(tmpDir, { recursive: true });
		const sparse =
			r.kind === 'video'
				? await this.sparseSprite(src, interval, expected, { signal: ctx.signal, onSpawn: ctx.trackChild })
				: null;
		// without the frames nothing refers to, a tile is at most one run of B-frames (≈ 3 frames) early; when the last
		// frame goes, its tile is filled from the one before
		const codec = r.probe.streams.find((s) => s.type === 'video')?.codec;
		const refsOnly = !sparse && (codec === 'h264' || codec === 'hevc');
		await this.deps.ff.run(
			[
				...(sparse ?? (refsOnly ? ['-skip_frame:v', 'noref'] : [])),
				'-i',
				src,
				'-an',
				'-vf',
				`fps=${(1 / interval).toFixed(6)}${refsOnly ? ',tpad=stop=1:stop_mode=clone' : ''},scale=${SPRITE_TILE_WIDTH}:${tileHeight},tile=${SPRITE_COLUMNS}x${rows}`,
				'-q:v',
				'4',
				'-threads',
				String(ctx.slots),
				'-start_number',
				'0',
				'-f',
				'image2',
				join(tmpDir, '%d.jpg'),
			],
			{
				signal: ctx.signal,
				onSpawn: ctx.trackChild,
				nice: 10,
				onProgress: (pr) => dur > 0 && ctx.progress(pr.outTimeUs / 1e6 / dur),
			},
		);
		const sheets = (await readdir(tmpDir)).filter((f) => /^\d+\.jpg$/.test(f)).length;
		const count = Math.min(expected, sheets * SPRITE_TILES_PER_SHEET);
		const tiles: SpriteIndex['tiles'] = [];
		for (let i = 0; i < count; i++) {
			tiles.push({
				sheet: Math.floor(i / SPRITE_TILES_PER_SHEET),
				index: i % SPRITE_TILES_PER_SHEET,
				timeSec: Number((i * interval).toFixed(6)),
			});
		}
		await rm(p.dir!, { recursive: true, force: true });
		await rename(tmpDir, p.dir!);
		const index: SpriteIndex & { version: 1; sheets: number; intervalSec: number } = {
			version: 1,
			tileWidth: SPRITE_TILE_WIDTH,
			tileHeight,
			columns: SPRITE_COLUMNS,
			sheets,
			intervalSec: interval,
			tiles,
		};
		await atomicWriteJson(p.main, index);
	}

	private async peaks(ctx: JobContext, r: MediaRecord, src: string, p: ArtifactPaths): Promise<void> {
		const audio = r.probe.streams.filter((s) => s.type === 'audio');
		if (audio.length === 0) throw new JobError('UNSUPPORTED_MEDIA', 'No audio stream', false);
		const tmpDir = `${p.dir}.${Date.now().toString(36)}.partial`;
		ctx.addPartial(tmpDir);
		await mkdir(tmpDir, { recursive: true });
		const hash = paramsHash('peaks');
		const streams: NonNullable<PeaksHeader['streams']> = [];
		let first: { channels: number; sampleCount: number; durationSec: number } | null = null;
		for (let k = 0; k < audio.length; k++) {
			const st = audio[k]!;
			const channels = Math.min(8, Math.max(1, st.type === 'audio' ? st.channels : 1));
			const child = this.deps.ff.spawnRaw(
				[
					'-i',
					src,
					'-map',
					`0:a:${k}`,
					'-vn',
					'-ac',
					String(channels),
					'-ar',
					String(PEAKS_SAMPLE_RATE),
					'-f',
					'f32le',
					'pipe:1',
				],
				{ signal: ctx.signal, onSpawn: ctx.trackChild },
			);
			const res = await reducePeaksFromChild(
				child,
				channels,
				PEAKS_SAMPLE_RATE / PEAKS_PER_SECOND,
				ctx.signal,
			);
			// Files and `streams[].index` use the container stream index, which is what audio clips store in
			// `channels.streamIndex` (S01:CLP-014), so the timeline finds `peaks/<streamIndex>.bin` directly.
			const streamIndex = st.index;
			await writeFile(join(tmpDir, `${streamIndex}.bin`), planarBytes(res.channels));
			const sampleCount = res.channels[0]?.length ?? 0;
			first ??= { channels, sampleCount, durationSec: res.frames / PEAKS_SAMPLE_RATE };
			streams.push({
				index: streamIndex,
				channels,
				url: `/media/${encodeURIComponent(r.mediaKey)}/peaks/${streamIndex}.bin?v=${hash}`,
			});
			ctx.progress((k + 1) / audio.length);
		}
		await rm(p.dir!, { recursive: true, force: true });
		await rename(tmpDir, p.dir!);
		const header: PeaksHeader & { version: 1; layout: 'planar-f32le' } = {
			version: 1,
			layout: 'planar-f32le',
			peaksPerSecond: PEAKS_PER_SECOND,
			channels: first!.channels,
			sampleCount: first!.sampleCount,
			durationSec: first!.durationSec,
			streams,
		};
		await atomicWriteJson(p.main, header);
	}

	/**
	 * pp-wma-preview: every audio stream of the file decoded by FFmpeg — the decoder the export reads the original with —
	 * into 32-bit float WAV, one file per stream: no resampling, no channel change, no filter, so sample n of the WAV is
	 * sample n of FFmpeg's decode of the original (what the export mixes; float keeps decoder overshoots above 0 dBFS
	 * and every sample of 8…24-bit sources exactly). WAV has no encoder delay or priming, and the browser decodes it in
	 * mediabunny without WebCodecs, sample-accurately at any seek. RF64 past 4 GiB (mediabunny reads it).
	 */
	private async playbackAudio(ctx: JobContext, r: MediaRecord, src: string, p: ArtifactPaths): Promise<void> {
		const audio = r.probe.streams.filter((s) => s.type === 'audio');
		if (audio.length === 0) throw new JobError('UNSUPPORTED_MEDIA', 'No audio stream', false);
		const tmpDir = `${p.dir}.${Date.now().toString(36)}.partial`;
		ctx.addPartial(tmpDir);
		await mkdir(tmpDir, { recursive: true });
		const dur = r.durationSec ?? 0;
		const hash = paramsHash('playback-audio');
		const streams: PlaybackAudioHeader['streams'] = [];
		for (let k = 0; k < audio.length; k++) {
			const st = audio[k]!;
			const file = join(tmpDir, `${st.index}.wav`);
			await this.deps.ff.run(
				[
					'-i',
					src,
					'-map',
					`0:${st.index}`,
					'-vn',
					'-sn',
					'-dn',
					'-map_metadata',
					'-1',
					'-c:a',
					PLAYBACK_AUDIO_CODEC,
					'-rf64',
					'auto',
					'-f',
					'wav',
					file,
				],
				{
					signal: ctx.signal,
					onSpawn: ctx.trackChild,
					nice: 10,
					onProgress: (pr) => {
						if (dur > 0) ctx.progress((k + Math.min(1, pr.outTimeUs / 1e6 / dur)) / audio.length);
					},
				},
			);
			const info = await readWavInfo(file);
			if (!info || info.frames === 0)
				throw new JobError(
					'UNSUPPORTED_MEDIA',
					`FFmpeg decoded no audio from stream ${st.index} (${st.codec}) of ${r.originalName}`,
					false,
				);
			streams.push({
				index: st.index,
				sampleRate: info.sampleRate,
				channels: info.channels,
				frames: info.frames,
				url: `/media/${encodeURIComponent(r.mediaKey)}/playback-audio/${st.index}.wav?v=${hash}`,
			});
			ctx.progress((k + 1) / audio.length);
		}
		await rm(p.dir!, { recursive: true, force: true });
		await rename(tmpDir, p.dir!);
		const header: PlaybackAudioHeader = { version: 1, codec: PLAYBACK_AUDIO_CODEC, streams };
		await atomicWriteJson(p.main, header);
	}

	private async proxy(
		ctx: JobContext,
		r: MediaRecord,
		src: string,
		p: ArtifactPaths,
		height: 720 | 540,
	): Promise<void> {
		const tmp = this.tmpName(p.main);
		ctx.addPartial(tmp);
		const dur = r.durationSec ?? 0;
		const choice = this.proxyChoice();
		if (!choice)
			throw new JobError(
				'ENCODER_UNAVAILABLE',
				'No usable video encoder for proxies (see capabilities)',
				false,
			);
		const vs = r.probe.streams.find((s) => s.type === 'video');
		const srcW = vs?.type === 'video' ? vs.width : (16 * height) / 9;
		const srcH = vs?.type === 'video' ? vs.height : height;
		const outH = Math.min(height, srcH || height);
		const outW = Math.max(2, Math.round(((srcW || outH) * outH) / (srcH || outH) / 2) * 2);
		const rate = vs?.type === 'video' && vs.frameRate ? vs.frameRate : { num: 30, den: 1 };
		// color-mgmt: a signal proxy — R'G'B' of the file kept exactly (YUV with the file's matrix in, BT.709 out) and
		// tagged BT.709, so the browser decodes it without converting colours; the colour input transform does that.
		const srcMatrix = vs?.type === 'video' && /^bt2020/.test(vs.color.matrix) ? 'bt2020' : null;
		const scale = `scale=w=-2:h='min(${height},ih)':flags=bicubic${srcMatrix ? `:in_color_matrix=${srcMatrix}:out_color_matrix=bt709` : ''}`;
		const deinterlace = r.interlaced ? ['yadif'] : [];
		let args: string[];
		if (this.alphaProxy(r)) {
			// Alpha sources: VP9 yuva420p in WebM (see ALPHA_PROXY_ENCODER). WebM alpha inputs need libvpx to
			// decode their alpha; WebM audio is Opus.
			const dec = alphaDecoder(r.probe);
			const opus = this.deps.encoders.has('libopus');
			args = [
				...(dec ? ['-c:v', dec] : []),
				'-i',
				src,
				'-map',
				'0:v:0',
				...(opus ? ['-map', '0:a:0?'] : ['-an']),
				'-vf',
				[...deinterlace, scale, 'format=yuva420p'].join(','),
				'-c:v',
				ALPHA_PROXY_ENCODER,
				'-pix_fmt',
				'yuva420p',
				'-b:v',
				'0',
				'-crf',
				String(height === 720 ? 30 : 34),
				'-deadline',
				'realtime',
				'-cpu-used',
				'8',
				'-row-mt',
				'1',
				'-auto-alt-ref',
				'0',
				'-g',
				'15',
				'-threads',
				String(Math.max(1, ctx.slots)),
				...(opus ? [...audioEncodeArgs('libopus', 128), '-ac', '2', '-ar', '48000'] : []),
				'-f',
				'webm',
				tmp,
			];
		} else {
			const enc = videoEncodeArgs(choice, {
				crf: height === 720 ? 23 : 26,
				speed: height === 720 ? 'balanced' : 'fast',
				width: outW,
				height: outH,
				fps: rate,
				gop: 15,
				realtime: true,
				threads: ctx.slots,
			});
			args = [
				...enc.pre,
				'-i',
				src,
				'-map',
				'0:v:0',
				'-map',
				'0:a:0?',
				'-vf',
				[
					...deinterlace,
					scale,
					'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709',
					...enc.filters,
				].join(','),
				...enc.video,
				...['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'],
				// Proxies are always MP4 (VP9/AV1 in MP4 play in Chromium) with AAC audio.
				...audioEncodeArgs('aac', 128),
				'-ac',
				'2',
				'-ar',
				'48000',
				'-movflags',
				'+faststart',
				'-f',
				'mp4',
				tmp,
			];
		}
		await this.deps.ff.run(args, {
			signal: ctx.signal,
			onSpawn: ctx.trackChild,
			nice: 10,
			onProgress: (pr) => {
				if (dur <= 0) return;
				const done = pr.outTimeUs / 1e6;
				ctx.progress(done / dur, {
					...(pr.speed ? { speed: pr.speed, etaSec: (dur - done) / pr.speed } : {}),
				});
			},
		});
		await rename(tmp, p.main);
	}
}

/**
 * The format and length of a WAV / RF64 file FFmpeg wrote (`fmt ` and `ds64` / `data` chunks in the first 64 KiB);
 * null when it is not one.
 */
async function readWavInfo(
	file: string,
): Promise<{ channels: number; sampleRate: number; bitsPerSample: number; frames: number } | null> {
	const fh = await open(file, 'r');
	try {
		const head = Buffer.alloc(65_536);
		const { bytesRead } = await fh.read(head, 0, head.length, 0);
		const b = head.subarray(0, bytesRead);
		if (b.length < 12) return null;
		const riff = b.toString('latin1', 0, 4);
		if ((riff !== 'RIFF' && riff !== 'RF64') || b.toString('latin1', 8, 12) !== 'WAVE') return null;
		const size = (await fh.stat()).size;
		let pos = 12;
		let fmt: { channels: number; sampleRate: number; bitsPerSample: number; blockAlign: number } | null =
			null;
		let ds64Data: number | null = null;
		while (pos + 8 <= b.length) {
			const id = b.toString('latin1', pos, pos + 4);
			const len = b.readUInt32LE(pos + 4);
			const body = pos + 8;
			if (id === 'fmt ' && body + 16 <= b.length) {
				fmt = {
					channels: b.readUInt16LE(body + 2),
					sampleRate: b.readUInt32LE(body + 4),
					blockAlign: b.readUInt16LE(body + 12),
					bitsPerSample: b.readUInt16LE(body + 14),
				};
			} else if (id === 'ds64' && body + 24 <= b.length) {
				ds64Data = Number(b.readBigUInt64LE(body + 8));
			} else if (id === 'data') {
				if (!fmt || fmt.blockAlign <= 0 || fmt.channels <= 0 || fmt.sampleRate <= 0) return null;
				// RF64 / a streamed header: the data chunk says 0xFFFFFFFF; the ds64 chunk or the file size tell.
				const declared = len === 0xffffffff ? (ds64Data ?? size - body) : len;
				const bytes = Math.max(0, Math.min(declared, size - body));
				return {
					channels: fmt.channels,
					sampleRate: fmt.sampleRate,
					bitsPerSample: fmt.bitsPerSample,
					frames: Math.floor(bytes / fmt.blockAlign),
				};
			}
			pos = body + len + (len & 1);
		}
		return null;
	} finally {
		await fh.close();
	}
}
