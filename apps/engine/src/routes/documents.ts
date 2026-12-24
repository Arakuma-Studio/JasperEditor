import type { FastifyInstance } from 'fastify';
import { guarded } from '../tools/reply.ts';
import { coreServices } from '../tools/services.ts';

/** Project documents that still and export requests name (export/documents.ts). */
export default async function documentsRoutes(app: FastifyInstance): Promise<void> {
	const { exports } = coreServices(app);
	// A scope of its own: only this route takes JSON as bytes. They are hashed as they came, so a document the engine
	// has is not parsed again.
	await app.register(async (scope) => {
		scope.removeContentTypeParser('application/json');
		scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) =>
			done(null, body),
		);
		scope.put(
			'/api/documents',
			guarded(async (req) => ({ ref: await exports.documents.put(req.body as Buffer) })),
		);
	});
}
