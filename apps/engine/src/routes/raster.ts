import { join } from 'node:path';
import { RasterDrawRequestSchema, RasterMeasureRequestSchema, type RasterMeasureResponse } from '@jasper/api';
import type { Scene } from '@jasper/raster';
import type { FastifyInstance } from 'fastify';
import { FileHashCache } from '../layer-bake/key.ts';
import { MEDIA_KEY_RE } from '../media/fingerprint.ts';
import { RasterFonts } from '../raster/fonts.ts';
import { drawnDocument } from '../raster/media.ts';
import { RasterService } from '../raster/service.ts';
import { guarded, HttpError, parseOr400 } from '../tools/reply.ts';
import { coreServices } from '../tools/services.ts';

/** Pixels of one answer: more has to be asked in parts. */
const MAX_PIXELS = 64 * 1024 * 1024;

/** Texts, captions and shapes for the browser preview, drawn by the same process and cache as an export's. */
export default async function rasterRoutes(app: FastifyInstance): Promise<void> {
	const core = coreServices(app);
	const hashes = new FileHashCache();
	const files = {
		cacheDir: core.config.paths.cacheDir,
		hashes,
		resolvePath: (key: string) =>
			MEDIA_KEY_RE.test(key) ? core.registry.resolvePath(key) : Promise.resolve(null),
	};
	const raster = new RasterService({
		fonts: new RasterFonts(core.fonts, hashes),
		document: (media) => drawnDocument(files, media),
		cacheDir: join(core.config.paths.cacheDir, 'raster'),
		log: (m) => app.log.warn(m),
	});
	app.jasper.services.raster = raster;
	core.exports.registerInstalledFonts(async (doc) => {
		if (raster.unavailable()) return new Map();
		try {
			return (await raster.planner(doc)).installed;
		} catch (e) {
			// A warning must not stop an export; the drawing itself reports what fails.
			app.log.warn(`raster: the fonts of the texts are unknown (${(e as Error).message})`);
			return new Map();
		}
	});
	const unregister = core.registerCapabilityProvider(() => {
		const reason = raster.unavailable();
		return { features: { raster: reason ? { state: 'unavailable', reason } : { state: 'ready' } } };
	});
	app.addHook('onClose', async () => {
		unregister();
		raster.close();
	});
	const ready = () => {
		const reason = raster.unavailable();
		if (reason) throw new HttpError(503, 'RASTER_UNAVAILABLE', reason);
	};

	app.post(
		'/api/raster/measure',
		guarded(async (req, reply) => {
			const { items } = parseOr400(RasterMeasureRequestSchema, req.body);
			ready();
			const out: RasterMeasureResponse = {
				items: await Promise.all(items.map((i) => raster.size(i.scene as Scene, i.pieces))),
			};
			return reply.send(out);
		}),
	);

	app.post(
		'/api/raster/draw',
		guarded(async (req, reply) => {
			const { pictures } = parseOr400(RasterDrawRequestSchema, req.body);
			ready();
			await raster.load(pictures.map((p) => p.scene as Scene));
			const asked = await Promise.all(
				pictures.map(async ({ scene, scale, rect }) => {
					const r = rect ?? (await raster.cover(scene as Scene));
					return 'refused' in r ? r : { scene: scene as Scene, scale, rect: r };
				}),
			);
			const pixels = asked.reduce(
				(n, p) => n + ('refused' in p ? 0 : Math.ceil(p.rect[2] * p.scale) * Math.ceil(p.rect[3] * p.scale)),
				0,
			);
			if (pixels > MAX_PIXELS)
				throw new HttpError(413, 'RASTER_TOO_LARGE', `More than ${MAX_PIXELS} pixels in one request`);
			const parts = await Promise.all(
				asked.map(async (p) => {
					const drawn = 'refused' in p ? p : await raster.draw(p, { urgent: true });
					const body = 'refused' in drawn ? Buffer.alloc(0) : drawn.pixels;
					const head = Buffer.from(
						JSON.stringify(
							'refused' in drawn || 'refused' in p
								? drawn
								: { width: drawn.width, height: drawn.height, rect: p.rect },
						),
					);
					const lengths = Buffer.alloc(8);
					lengths.writeUInt32LE(head.length, 0);
					lengths.writeUInt32LE(body.length, 4);
					return [lengths, head, body];
				}),
			);
			return reply.type('application/octet-stream').send(Buffer.concat(parts.flat()));
		}),
	);
}
