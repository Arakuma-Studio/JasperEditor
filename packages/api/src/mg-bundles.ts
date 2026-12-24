// Bundles use `/mg/bundles/:key/*`; pre-render masters reuse `/mg/:renderKey/:file`.
import { MG_HTML_QUERY_MAX, MgBundleInfoSchema, MgTextMeasurementSchema } from '@jasper/project';
import { z } from 'zod';
import { RationalSchema } from './common.ts';

/** Error codes of the mg-bundles routes and jobs (S08:MGA-002; each comes with an actionable hint). */
export const MG_BUNDLE_ERROR_CODES = [
	/** The project pins another Remotion version (detail: {found, required}). */
	'MG_REMOTION_VERSION',
	/** `remotion bundle` failed or timed out (detail: {log}). */
	'MG_BUNDLE_FAILED',
	/** Not a Remotion project / not a built bundle / bad zip. */
	'MG_NOT_A_BUNDLE',
	/** The project's node_modules are missing (run the package manager's install). */
	'MG_NOT_INSTALLED',
	/**
	 * Scaffold: `corepack pnpm@<pin> install --ignore-workspace` in the new folder failed (detail: {dir, command,
	 * reason: corepack-missing | spawn | exit, exitCode?, stderr?, stdout?}; the tails are capped at 4000 chars).
	 */
	'MG_INSTALL_FAILED',
	/** Scaffold: that install did not finish in time and was stopped with its processes (detail adds timeoutSeconds). */
	'MG_INSTALL_TIMEOUT',
	/** Metadata (getCompositions) or a pre-render failed in the headless browser. */
	'MG_RENDER_FAILED',
	/** HTML composition: the path is not an `.html` page file (or it is too big to copy). */
	'HTML_NOT_A_PAGE',
	/** HTML composition: the page lacks `window.__seek`, `__duration` or `__ready` (detail: {missing, pageErrors}). */
	'HTML_CONTRACT_MISSING',
	/** HTML composition: `window.__duration` is not a finite number of seconds > 0 (detail: {duration}). */
	'HTML_DURATION_INVALID',
	/** HTML composition: `window.__ready` rejected (detail: {reason}). */
	'HTML_READY_FAILED',
	/** HTML composition: `window.__ready` did not settle in time (detail: {timeoutMs}). */
	'HTML_READY_TIMEOUT',
	/** HTML composition: `window.__seek(t)` threw (detail: {t, reason}). */
	'HTML_SEEK_FAILED',
] as const;

/**
 * `POST /api/mg-bundles/import` → RegisteredMedia (kind `mg-bundle`). Local mode: `path` = a Remotion project
 * directory (built with its own `remotion bundle`) or an already built bundle directory. Web: upload a zip of a
 * built bundle through the uploads flow with `purpose: 'mg-bundle'`, then call this with `uploadId`.
 */
export const MgBundleImportRequestSchema = z
	.object({
		projectId: z.string().optional(),
		path: z.string().min(1).optional(),
		uploadId: z.string().min(1).optional(),
		/** Rebuild automatically when the project's sources change (local project directories only). */
		watch: z.boolean().optional(),
	})
	.refine((v) => !!v.path !== !!v.uploadId, { message: 'Give exactly one of path or uploadId' });
export type MgBundleImportRequest = z.infer<typeof MgBundleImportRequestSchema>;

/** Largest side and frame rate of an HTML composition. */
export const HTML_COMPOSITION_MAX_SIDE = 8192;

/**
 * `POST /api/mg-bundles/import-html` → RegisteredMedia (kind `mg-bundle` with `mgBundle.html`), local mode only: an
 * HTML composition page on the engine host (`window.__duration`, `__ready`, `__seek(t)`), rendered at `width`×`height`
 * and `fps`; `query` is given to the page as `location.search` (no leading `?`). The engine loads the page in its
 * headless browser, checks the contract and copies the files the page loaded (from its folder) into the bundle
 * store. `watch`: re-imports when one of those files changes, and relinks the project.
 */
export const MgHtmlImportRequestSchema = z.object({
	projectId: z.string().optional(),
	path: z.string().min(1),
	width: z.number().int().min(16).max(HTML_COMPOSITION_MAX_SIDE),
	height: z.number().int().min(16).max(HTML_COMPOSITION_MAX_SIDE),
	fps: z.number().min(1).max(240),
	query: z
		.string()
		.max(MG_HTML_QUERY_MAX)
		.regex(/^[^#\0\r\n]*$/, 'no #, NUL or line breaks')
		.optional(),
	watch: z.boolean().optional(),
});
export type MgHtmlImportRequest = z.infer<typeof MgHtmlImportRequestSchema>;

/** `POST /api/mg-bundles/prerender` → EngineJob (kind `mg-prerender`). */
export const MgPrerenderRequestSchema = z.object({
	projectId: z.string().optional(),
	mediaKey: z.string(),
	compositionId: z.string(),
	props: z.record(z.string(), z.unknown()),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	fps: RationalSchema,
	/** Composition frame of the master's frame 0, and the number of frames. */
	startFrame: z.number().int().min(0),
	durationFrames: z.number().int().positive(),
	quality: z.enum(['preview', 'master']),
});
export type MgPrerenderRequest = z.infer<typeof MgPrerenderRequestSchema>;

/** A composition page at a size, rate and with its props: what its captured pictures belong to. */
export const MgPageSchema = MgPrerenderRequestSchema.pick({
	mediaKey: true,
	compositionId: true,
	props: true,
	width: true,
	height: true,
	fps: true,
});
export type MgPage = z.infer<typeof MgPageSchema>;

/** `POST /api/mg-bundles/pictures/index`: which picture shows each composition frame; -1 = not captured yet. */
export const MgPictureIndexSchema = z.object({ frames: z.array(z.number().int().min(-1)) });
export type MgPictureIndex = z.infer<typeof MgPictureIndexSchema>;

/** `POST /api/mg-bundles/pictures`: captured pictures by their number, as `readRasterPictures` reads them (`rect` = where they lie on the page). */
export const MgPicturesRequestSchema = z.object({
	page: MgPageSchema,
	pictures: z.array(z.number().int().min(0)).min(1).max(64),
});
export type MgPicturesRequest = z.infer<typeof MgPicturesRequestSchema>;

/** `EngineJob.result` of `mg-prerender` (and `GET /api/mg-bundles/prerender/:renderKey` when cached). */
export const MgPrerenderResultSchema = z.object({
	renderKey: z.string(),
	/** ProRes 4444 straight alpha (quality master). */
	masterUrl: z.string().nullable(),
	/** VP9 alpha WebM for the preview (both qualities produce it). */
	previewUrl: z.string(),
	/** A PNG of the middle frame. */
	posterUrl: z.string().nullable().optional(),
	/** The rendered range (composition frames at the requested fps). */
	startFrame: z.number().int().min(0).optional(),
	durationFrames: z.number().int().positive().optional(),
	width: z.number().int().positive().optional(),
	height: z.number().int().positive().optional(),
});
export type MgPrerenderResult = z.infer<typeof MgPrerenderResultSchema>;

/**
 * `POST /api/mg-bundles/measure-texts` (S08:MGC-037): the engine's own headless browser renders
 * the composition with `props` at each frame and its text probe locates the given texts there (layout warnings
 * for agents). `fps` is the render rate (the sequence rate), `durationInFrames` the composition length at it.
 */
export const MgTextMeasureRequestSchema = z.object({
	mediaKey: z.string(),
	compositionId: z.string(),
	props: z.record(z.string(), z.unknown()),
	width: z.number().int().positive(),
	height: z.number().int().positive(),
	fps: z.number().positive(),
	durationInFrames: z.number().int().positive(),
	frames: z
		.array(
			z.object({
				frame: z.number().int().min(0),
				items: z.array(z.object({ id: z.string(), text: z.string() })).min(1),
			}),
		)
		.min(1)
		.max(8),
});
export type MgTextMeasureRequest = z.infer<typeof MgTextMeasureRequestSchema>;

/** Result: one `MgTextMeasurement` (@jasper/project) per item, and the font families the bundle registers. */
export const MgTextMeasureResultSchema = z.object({
	measurements: z.array(MgTextMeasurementSchema),
	fonts: z.array(z.string()),
});
export type MgTextMeasureResult = z.infer<typeof MgTextMeasureResultSchema>;

/**
 * Event `mgBundle.rebuilt` (S08:MGC-013): a watched or manually rebuilt project produced a new bundle. Open
 * editors relink the asset whose engine key is `oldKey` (media.relink with the new key and header, as a system
 * transaction).
 */
export const MgBundleRebuiltEventSchema = z.object({
	oldKey: z.string(),
	newKey: z.string(),
	mgBundle: MgBundleInfoSchema,
	/** Size of the new bundle's index file (the registry size). */
	sizeBytes: z.number().int().min(0).optional(),
});
export type MgBundleRebuiltEvent = z.infer<typeof MgBundleRebuiltEventSchema>;

/** `POST /api/mg-bundles/:key/rebuild` body (optional). */
export const MgBundleRebuildRequestSchema = z
	.object({ projectId: z.string().optional(), watch: z.boolean().optional() })
	.optional();

/**
 * `POST /api/mg-bundles/scaffold` (S08:MGC-015, P1, local mode): copies the template project into `dir/name`,
 * installs its dependencies (`CI=true corepack pnpm@<pin> install --ignore-workspace`, 150 s limit) and imports it
 * with `watch: true`.
 */
export const MgBundleScaffoldRequestSchema = z.object({
	projectId: z.string().optional(),
	/** Absolute parent directory on the engine host. */
	dir: z.string().min(1),
	/** Folder / package name: letters, digits, `-` and `_`. */
	name: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
	/** Skip the dependency install (tests, offline); the import then fails until installed. */
	install: z.boolean().optional(),
});
export type MgBundleScaffoldRequest = z.infer<typeof MgBundleScaffoldRequestSchema>;
