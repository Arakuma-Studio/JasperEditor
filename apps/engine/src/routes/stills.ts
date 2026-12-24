import { StillRequestSchema, StillSheetRequestSchema } from '@jasper/api';
import type { FastifyInstance } from 'fastify';
import { guarded } from '../tools/reply.ts';
import { coreServices } from '../tools/services.ts';

export default async function stillsRoutes(app: FastifyInstance): Promise<void> {
	const { exports } = coreServices(app);
	app.post(
		'/api/stills',
		guarded(async (req, reply) => {
			const body = await exports.documents.parse(StillRequestSchema, req.body);
			return reply.code(202).send(await exports.still(body));
		}),
	);
	// spec 19 TL-103: several stills as one job.
	app.post(
		'/api/stills/sheet',
		guarded(async (req, reply) => {
			const body = await exports.documents.parse(StillSheetRequestSchema, req.body);
			return reply.code(202).send(await exports.stillSheet(body));
		}),
	);
}
