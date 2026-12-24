// Documents of render requests (docs/wp-notes/render-documents.md): uploaded once and named afterwards, kept over a
// restart of the store, refused by name when gone; an export is planned once unless something it depends on changed.
import { mkdtemp, readdir, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type EnvelopeJson, StillRequestSchema } from '@jasper/api';
import { EngineClient } from '@jasper/engine-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocumentStore, loadedDocument } from '../src/export/documents.ts';
import { coreServices } from '../src/tools/services.ts';
import {
	closeApps,
	DocBuilder,
	ensureFixtures,
	fixture,
	H,
	makeApp,
	register,
	type TestApp,
} from './helpers.ts';

let app: TestApp;
beforeAll(async () => {
	ensureFixtures();
	app = await makeApp({ totalSlots: 8 });
}, 180_000);
afterAll(closeApps);

const bytes = (d: DocBuilder) => Buffer.from(JSON.stringify(d.envelope()));

/** A client that records what it sends; `use` points it at another engine, as after a restart. */
function clientOf(first: TestApp) {
	let target = first;
	const sent: { path: string; bytes: number }[] = [];
	const client = new EngineClient({
		fetch: (async (url: string, init: RequestInit = {}) => {
			sent.push({ path: `${init.method} ${url}`, bytes: String(init.body ?? '').length });
			const r = await target.inject({
				method: init.method as 'GET',
				url,
				headers: { ...H, ...(init.headers as Record<string, string>) },
				payload: init.body as string,
			});
			return new Response(r.body, { status: r.statusCode, headers: r.headers as Record<string, string> });
		}) as unknown as typeof fetch,
	});
	return {
		client,
		sent,
		use: (other: TestApp) => {
			target = other;
		},
	};
}

describe('document store', () => {
	const dir = () => mkdtemp(join(tmpdir(), 'documents-'));

	it('gives equal bytes one name and one validated document, also to a new store', async () => {
		const root = await dir();
		const d = new DocBuilder('hd-720p-30');
		const store = new DocumentStore(root);
		const ref = await store.put(bytes(d));
		const ask = (s: DocumentStore, revision: number) =>
			s.parse(StillRequestSchema, { envelope: { ref, revision }, sequenceId: d.seqId, frame: 0 });
		const [a, b] = [await ask(store, 3), await ask(store, 4)];
		expect([a.envelope.revision, b.envelope.revision]).toEqual([3, 4]);
		expect(loadedDocument(a.envelope)).toBe(loadedDocument(b.envelope));
		const restarted = await ask(new DocumentStore(root), 3);
		expect(restarted.envelope).toEqual(a.envelope);
	});

	it('refuses a document it does not have, and names that are not names', async () => {
		const store = new DocumentStore(await dir());
		await expect(
			store.expand({ envelope: { ref: `doc_${'0'.repeat(40)}`, revision: 1 } }),
		).rejects.toMatchObject({
			status: 409,
			code: 'DOCUMENT_GONE',
		});
		await expect(store.expand({ envelope: { ref: '../../project', revision: 1 } })).rejects.toMatchObject({
			status: 400,
		});
	});

	it('removes unused documents except those a stored request names', async () => {
		const root = await dir();
		const store = new DocumentStore(join(root, 'documents'));
		const named = await store.put(bytes(new DocBuilder('hd-720p-30', 1)));
		const old = await store.put(bytes(new DocBuilder('hd-720p-30', 2)));
		const fresh = await store.put(bytes(new DocBuilder('hd-720p-30', 3)));
		const past = new Date(Date.now() - 2 * 3600_000);
		for (const r of [named, old]) await utimes(join(root, 'documents', `${r}.json`), past, past);
		const request = join(root, 'req.json');
		await writeFile(request, JSON.stringify({ request: { envelope: { ref: named, revision: 0 } } }));
		await store.sweep([request]);
		expect((await readdir(join(root, 'documents'))).sort()).toEqual(
			[`${fresh}.json`, `${named}.json`].sort(),
		);
	});
});

describe('requests by document', { timeout: 300_000 }, () => {
	async function project() {
		const d = new DocBuilder('hd-720p-30');
		const v = d.addMedia(await register(app, fixture('clip-a.mp4')));
		d.tx([
			{
				type: 'clip.place',
				source: { mediaId: v },
				at: 0,
				sourceRange: { in: { sourceFrames: 0 }, out: { sourceFrames: 12 } },
			},
		]);
		return d;
	}
	const wait = async (target: TestApp, id: string) => {
		const job = await coreServices(target).queue.wait(id);
		expect(job.error, JSON.stringify(job.error)).toBeUndefined();
		return job;
	};

	it('a client uploads a document once for its stills, and sends it whole to an engine that lost it', async () => {
		const d = new DocBuilder('hd-720p-30');
		d.tx([{ type: 'clip.addSolid', at: 0, duration: 12, track: 'V1', color: [0.9, 0.3, 0.1, 1] }]);
		const { client, sent, use } = clientOf(app);
		const envelope = d.envelope() as unknown as EnvelopeJson;
		const still = (frame: number) =>
			client.requestStill({ envelope: { ...envelope }, sequenceId: d.seqId, frame, width: 320 });
		await wait(app, (await still(0)).id);
		await wait(app, (await still(5)).id);
		expect(sent.map((s) => s.path)).toEqual(['PUT /api/documents', 'POST /api/stills', 'POST /api/stills']);
		expect(sent[2]!.bytes).toBeLessThan(300);

		const other = await makeApp();
		use(other);
		await wait(other, (await still(7)).id);
		expect(sent.slice(3).map((s) => s.path)).toEqual(['POST /api/stills', 'POST /api/stills']);
	});

	it('plans an export once, and again when a media file it uses is registered anew', async () => {
		const d = await project();
		const { client } = clientOf(app);
		const { exports, registry } = coreServices(app);
		const envelope = d.envelope() as unknown as EnvelopeJson;
		const settings = {
			sequenceId: d.seqId,
			range: { type: 'entire' as const },
			container: 'mp4' as const,
			engine: 'native' as const,
			destination: { type: 'download' as const },
		};
		let plans = 0;
		const plan = exports.plan;
		exports.plan = function (req) {
			plans++;
			return plan.call(this, req);
		};
		try {
			const req = { envelope, sequenceId: d.seqId, settings };
			const shown = await client.planExport(req);
			const job = await client.startExport({ ...req, planId: shown.planId });
			await wait(app, job.id);
			expect(plans).toBe(1);
			const record = registry.get(
				Object.values(d.doc.media)[0]!.locators.flatMap((l) =>
					l.type === 'engine-store' ? [l.key] : [],
				)[0]!,
			)!;
			await registry.put({ ...record });
			await client.planExport(req);
			expect(plans).toBe(2);
		} finally {
			exports.plan = plan;
		}
	});
});
