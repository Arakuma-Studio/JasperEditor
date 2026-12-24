// Engine core services (WP-2F) and their wiring. Route plugins (including WP-2G `mg` and WP-2H `agent`)
// reach them through `coreServices(app)`; the hooks for other packages are `registerCapabilityProvider`,
// `registerMgMasterProvider` and `queue.registerRunner`.
import { join } from 'node:path';
import type { EngineJob } from '@jasper/api';
import { ENV } from '@jasper/config';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resolveAudioBinary } from '../audio/native/binary.ts';
import { UrlSigner } from '../auth/signed-url.ts';
import { CacheService } from '../cache/service.ts';
import { type EngineConfig, isLoopbackHost } from '../context.ts';
import { DerivativeService } from '../derivatives/service.ts';
import { Broadcaster } from '../events/broadcaster.ts';
import { loadedDocument } from '../export/documents.ts';
import { GpuRenderService } from '../export/gpu-render/service.ts';
import type { NativeExtension } from '../export/native-ext.ts';
import type { PlanCapabilities } from '../export/planner.ts';
import { ExportService, type MgMasterProvider } from '../export/service.ts';
import { FontCatalogService } from '../fonts/catalog.ts';
import { FontLibrary } from '../fonts/library.ts';
import { HeadlessTextMeasurer, headlessTextMeasureEnabled } from '../fonts/text-measure.ts';
import { IdleWork } from '../idle/service.ts';
import { JobQueue } from '../jobs/queue.ts';
import { FileHashCache } from '../layer-bake/key.ts';
import { MEDIA_KEY_RE } from '../media/fingerprint.ts';
import { MediaRegistry } from '../media/registry.ts';
import { MediaService } from '../media/service.ts';
import { prerenderKey } from '../mg-bundles/service.ts';
import { LeaseManager } from '../projects/leases.ts';
import { RecoveryJournal } from '../projects/recovery.ts';
import { ProjectStoreFs } from '../projects/store.ts';
import { RasterFonts } from '../raster/fonts.ts';
import { drawnDocument } from '../raster/media.ts';
import { RasterService } from '../raster/service.ts';
import { baseManifest } from '../remote-assets/manifest.ts';
import { RemoteAssetService } from '../remote-assets/service.ts';
import { RemotionService } from '../remotion/service.ts';
import { UploadService } from '../uploads/service.ts';
import { WebCaptureService } from '../web-capture/service.ts';
import { captureBrowser } from '../web-capture/shell.ts';
import { ShellDownload } from '../web-capture/shell-download.ts';
import { type CapabilityProvider, CapabilityService } from './capabilities.ts';
import { EncoderService } from './encoders.ts';
import { Ffmpeg, resolveBinaries, selfCheck } from './ffmpeg.ts';
import { findVendorDir, resolveRemotionBinaries } from './lgpl.ts';

export type CoreServices = {
	config: EngineConfig;
	broadcaster: Broadcaster;
	queue: JobQueue;
	ffmpeg: Ffmpeg;
	/** Encoder inventory + selection (ARCHITECTURE D-13). */
	encoders: EncoderService;
	signer: UrlSigner;
	registry: MediaRegistry;
	media: MediaService;
	derivatives: DerivativeService;
	uploads: UploadService;
	leases: LeaseManager;
	projects: ProjectStoreFs;
	/** Per-session crash-recovery journals (S01:PER-021, AC-18, D-39). */
	recovery: RecoveryJournal;
	fonts: FontCatalogService;
	/** wp fonts: the user font library (`<appdir>/fonts`), part of `fonts`' catalog. */
	fontLibrary: FontLibrary;
	/** social-comment §7.8: remote platform fonts / emoji (download, cache, network policy). */
	remoteAssets: RemoteAssetService;
	remotion: RemotionService;
	/** Frames of web pages (graphics bundles, HTML compositions, baked layers): docs/wp-notes/web-capture.md. */
	webCapture: WebCaptureService;
	/** Texts, captions and shapes without a browser: docs/wp-notes/raster.md. */
	raster: RasterService;
	/** Frame programs on the GPU: docs/wp-notes/gpu-render.md. */
	gpu: GpuRenderService;
	/** spec 13 SH-004: measures text boxes of headless transactions in the render browser. */
	textMeasurer: HeadlessTextMeasurer;
	exports: ExportService;
	capabilities: CapabilityService;
	/** M3 (wp-m3-cachegc): the cache registry and garbage collector (S04 §7.5). */
	cache: CacheService;
	/** Renders made in advance while nobody waits for anything: docs/wp-notes/idle-work.md. */
	idle: IdleWork;
	/** Absolute engine origin (`http://127.0.0.1:<port>`) for signed URLs handed to headless renderers. */
	origin(): string;
	/** WP-2G: contribute to `GET /api/capabilities` (e.g. `render.fframes`). */
	registerCapabilityProvider(fn: CapabilityProvider): () => void;
	/** WP-2G: motion-graphic masters for native exports. */
	registerMgMasterProvider(fn: MgMasterProvider | null): void;
	/** M2 (ARCHITECTURE §19.6): native export extensions (colour LUTs, MG pre-renders, warp stage). */
	registerNativeExtension(ext: NativeExtension): () => void;
	/** Starts the queue (journal recovery) and timers; called from the server's onReady hook. */
	start(): void;
	/** Graceful stop (S04:ENG-004): running jobs become `interrupted`, the journal is flushed. */
	stop(): Promise<void>;
};

/** What the editor says about its playhead (`playhead.changed`). */
const PlayheadSchema = z.object({
	sequenceId: z.string().optional().catch(undefined),
	frame: z.number().optional().catch(undefined),
});

type CoreServiceOptions = {
	jsonBodyLimit: number;
	env?: Record<string, string | undefined>;
	/** Packaged resources folder (ffmpeg under `<dir>/bin` or `<dir>/ffmpeg-lgpl`, D-13). */
	resourcesDir?: string | null;
	totalSlots?: number;
	log?(msg: string): void;
};

export async function createCoreServices(
	config: EngineConfig,
	opts: CoreServiceOptions,
): Promise<CoreServices> {
	const env = opts.env ?? process.env;
	const paths = config.paths;
	const broadcaster = new Broadcaster();
	// Packaged desktop builds: the Electron main passes JASPER_RESOURCES_DIR; a utilityProcess also has
	// `process.resourcesPath`.
	const resourcesDir =
		opts.resourcesDir ??
		env.JASPER_RESOURCES_DIR ??
		(opts.env
			? null
			: 'resourcesPath' in process && typeof process.resourcesPath === 'string'
				? process.resourcesPath
				: null);
	// D-13: one LGPL directory (vendor in dev, <resources>/ffmpeg-lgpl packaged) serves both paths.
	const vendorDir = findVendorDir({ env });
	const bins = resolveBinaries({ env, resourcesDir, vendorDir });
	opts.log?.(`[ffmpeg] ${bins.ffmpeg ?? 'not found'} (${bins.source})`);
	const audio = resolveAudioBinary({ env, resourcesPath: resourcesDir });
	opts.log?.(`[audio] ${audio.path ?? `the JavaScript engine (${audio.reason})`}`);
	const ffmpeg = new Ffmpeg({
		...bins,
		audio: { binary: audio.path, cacheDir: join(paths.cacheDir, 'audio-pcm') },
	});
	const check = await selfCheck(bins);
	const encoders = await EncoderService.create({
		ffmpeg: bins.ffmpeg,
		encoders: check.encoders,
		hwaccels: check.hwaccels,
		license: check.license,
		env,
	});
	const signer = new UrlSigner(config.token ?? undefined);
	const queue = new JobQueue({
		journalPath: paths.jobsJournal,
		tmpDir: paths.tmpDir,
		logDir: join(paths.logsDir, 'jobs'),
		broadcaster,
		...(opts.totalSlots ? { totalSlots: opts.totalSlots } : {}),
		onError: (e) => opts.log?.(`[jobs] ${(e as Error).message}`),
	});
	const registry = await MediaRegistry.open(paths.mediaIndex);
	const derivatives = new DerivativeService({
		cacheDir: paths.cacheDir,
		ff: ffmpeg,
		encoders,
		queue,
		registry,
		broadcaster,
	});
	const media = new MediaService({
		mediaDir: paths.mediaDir,
		ff: ffmpeg,
		queue,
		registry,
		derivatives,
		broadcaster,
		exposePaths: true,
	});
	const uploadDependencies = {
		dir: join(paths.mediaDir, '.uploads'),
		media,
		onError: (error: unknown) =>
			opts.log?.(`[uploads] sweep failed: ${error instanceof Error ? error.message : String(error)}`),
	};
	const uploads = new UploadService(uploadDependencies);
	const leases = new LeaseManager();
	const projects = new ProjectStoreFs({ paths, leases, appVersion: config.version });
	const recovery = new RecoveryJournal({
		paths,
		leases,
		saved: async (projectId) => {
			const g = await projects.get(projectId).catch(() => null);
			return g ? { revision: g.revision, document: g.envelope.document } : null;
		},
	});
	const fontLibrary = await FontLibrary.open(paths.fontsDir, {
		onChange: (revision) => broadcaster.publish('fonts.changed', { revision }),
		log: opts.log,
	});
	const remoteBase = baseManifest(env);
	if (remoteBase.error) opts.log?.(`[remote-assets] base manifest ignored: ${remoteBase.error}`);
	const remoteAssets = new RemoteAssetService({
		manifest: remoteBase.manifest,
		dir: paths.remoteAssetsDir,
		overridePath: paths.remoteManifestOverride,
		settingsPath: paths.networkSettings,
		onChanged: (e) => broadcaster.publish('remoteAssets.changed', e),
	});
	const fonts = new FontCatalogService(env, fontLibrary, remoteAssets);
	const remotion = new RemotionService({
		bundleCacheDir: paths.remotionBundleDir,
		usageLog: join(paths.logsDir, 'remotion-usage.jsonl'),
		env,
		binaries: resolveRemotionBinaries({ env, resourcesDir, vendorDir, strict: !config.dev }),
		log: opts.log,
	});
	await remotion.init(!config.dev);
	const textMeasurer = new HeadlessTextMeasurer({
		remotion,
		fonts,
		enabled: headlessTextMeasureEnabled(env),
		log: opts.log,
	});
	const capabilities = new CapabilityService({
		config,
		selfCheck: check,
		ffmpegSource: bins.source,
		encoders,
		remotion,
		fonts,
		broadcaster,
		jsonBodyLimit: opts.jsonBodyLimit,
	});
	const origin = () => `http://127.0.0.1:${config.port}`;
	const hashes = new FileHashCache();
	const drawn = {
		cacheDir: paths.cacheDir,
		hashes,
		resolvePath: async (key: string) => (MEDIA_KEY_RE.test(key) ? registry.resolvePath(key) : null),
	};
	const raster = new RasterService({
		fonts: new RasterFonts(fonts, hashes),
		document: (media) => drawnDocument(drawn, media),
		cacheDir: join(paths.cacheDir, 'raster'),
		log: (m) => opts.log?.(m),
	});
	const captureShell = (gl: string) =>
		captureBrowser({ appdir: config.appdir, fallback: remotion.browserExecutable(), gl }, env);
	const shellDownload = new ShellDownload({
		dir: join(config.appdir, 'browsers'),
		tmpDir: paths.tmpDir,
		queue,
		allowed: async () => (await remoteAssets.settings.get()).captureBrowser !== false,
		onChange: () => capabilities.changed(),
	});
	capabilities.register(() => ({ render: { webCapture: shellDownload.state(captureShell('default')) } }));
	const webCapture: WebCaptureService = new WebCaptureService({
		dir: paths.mgDir,
		browser: async () => {
			const browser = captureShell(await remotion.renderGl());
			if (!browser?.controlled && !env[ENV.CAPTURE_BROWSER])
				void shellDownload.want().catch((e: Error) => opts.log?.(`[browser] ${e.message}`));
			return browser;
		},
		onUse: (dir) => cache.touch(dir),
		frames: {
			start: () => remotion.startFrameServer(),
			ffmpeg,
			// Only what the page could fetch from the engine itself: the signature is checked as there.
			resolve: async (src) => {
				const own = `${origin()}/`;
				if (!src.startsWith(own) || !signer.verify(src.slice(own.length - 1))) return null;
				const [, folder, key, file, ...rest] = new URL(src).pathname.split('/').map(decodeURIComponent);
				if (folder === 'media' && key && file === undefined) return registry.resolvePath(key);
				if (folder !== 'mg' || !/^[0-9a-f]{40}$/.test(key ?? '') || file !== 'master.mov' || rest.length)
					return null;
				return join(paths.mgDir, key!, file);
			},
			...(opts.log ? { log: opts.log } : {}),
		},
		...(opts.log ? { log: opts.log } : {}),
	});
	const gpu = new GpuRenderService({
		raster,
		webCapture,
		ffmpeg: bins.ffmpeg,
		rasterCache: join(paths.cacheDir, 'raster'),
		env,
		log: (l) => opts.log?.(`[gpu] ${l}`),
	});
	const exportsSvc: ExportService = new ExportService({
		rendersDir: paths.rendersDir,
		ff: ffmpeg,
		encoders,
		queue,
		registry,
		fonts,
		remotion,
		broadcaster,
		signer,
		origin,
		localMode: config.dev || isLoopbackHost(config.host),
		gpu,
		capabilities: async (): Promise<PlanCapabilities> => {
			const caps = await capabilities.get();
			return {
				native: caps.render.native,
				remotionLocal: caps.render.remotionLocal,
				fframes: caps.render.fframes,
				mgMasters: exportsSvc.hasMgMasterProvider,
				...(check.decoders.length ? { decoders: check.decoders } : {}),
				// TL-124: probed once by the Remotion service and cached; awaited only when the browser must draw GL.
				webgl: () => remotion.probeWebgl(),
				webglKnown: () => remotion.webglStatus,
				gpu: await gpu.state(),
			};
		},
	});
	const cache = new CacheService({
		appdir: config.appdir,
		paths,
		queue,
		projects,
		leases,
		broadcaster,
		renderKey: prerenderKey,
		exposePaths: config.dev || isLoopbackHost(config.host),
		...(env.JASPER_CACHE_AUTO_GC !== undefined ? { autoTimers: env.JASPER_CACHE_AUTO_GC !== '0' } : {}),
		onSettings: () => void idle.switched().catch(() => undefined),
		log: opts.log,
	});
	exportsSvc.cache = cache;
	const idle: IdleWork = new IdleWork({
		load: async (projectId) => {
			if (!leases.get(projectId)) return null;
			const { envelope, revision } = await projects.get(projectId);
			return { document: loadedDocument(envelope), revision };
		},
		enabled: async () => env[ENV.IDLE_RENDER] !== '0' && (await cache.settings()).idleRendering,
		submit: (job) => {
			const { id } = queue.submit(job);
			return { id, ended: queue.wait(id) };
		},
		cancel: (id) => void queue.cancel(id),
		foreground: () => queue.foreground,
		...(opts.log ? { log: opts.log } : {}),
	});
	idle.register(exportsSvc.ahead.source);
	idle.register(exportsSvc.soundAhead.source);
	const offIdle = [
		leases.onChange((c) => (c.kind === 'acquired' ? idle.opened(c.projectId) : idle.closed(c.projectId))),
		projects.onChange((c) => {
			if (c.kind === 'deleted') idle.closed(c.projectId);
			else if (leases.get(c.projectId)) idle.opened(c.projectId);
		}),
		broadcaster.subscribe((e) => {
			if (e.type === 'playhead.changed') {
				const at = PlayheadSchema.safeParse(e.payload);
				if (at.success && e.projectId) idle.playhead(e.projectId, at.data);
			} else if (e.type === 'job.created' || e.type === 'job.finished') {
				if ((e.payload as EngineJob).priority !== 'background') idle.check();
			}
		}),
	];
	cache.registerRunners();
	media.registerRunners();
	derivatives.registerRunners();
	exportsSvc.registerRunners();

	let started = false;
	return {
		config,
		broadcaster,
		queue,
		ffmpeg,
		encoders,
		signer,
		registry,
		media,
		derivatives,
		uploads,
		leases,
		projects,
		recovery,
		fonts,
		fontLibrary,
		remoteAssets,
		remotion,
		webCapture,
		raster,
		gpu,
		textMeasurer,
		exports: exportsSvc,
		capabilities,
		cache,
		idle,
		origin,
		registerCapabilityProvider: (fn) => capabilities.register(fn),
		registerNativeExtension: (ext) => exportsSvc.registerNativeExtension(ext),
		registerMgMasterProvider: (fn) => {
			exportsSvc.registerMgMasterProvider(fn);
			capabilities.changed();
		},
		start() {
			if (started) return;
			started = true;
			queue.start();
			// (planning asks for its answer: the process starts before the first export)
			void gpu.state();
			uploads.start();
			void exportsSvc.sweepRequests().catch(() => {});
			void cache.start().catch((e) => opts.log?.(`[cache] start failed: ${(e as Error).message}`));
		},
		async stop() {
			for (const off of offIdle) off();
			idle.stop();
			uploads.stop();
			await remoteAssets.flush().catch(() => undefined);
			await queue.shutdown();
			await cache.stop();
			gpu.close();
			raster.close();
			await webCapture.stop();
			await textMeasurer.close();
			// The warm render browsers (export-performance §16) after the measurer gave its browser back.
			await remotion.stop();
		},
	};
}

/** Typed access to the core services from any route plugin. */
export function coreServices(app: FastifyInstance): CoreServices {
	const s = app.jasper.services.core as CoreServices | undefined;
	if (!s) throw new Error('Engine core services are not initialized');
	return s;
}
