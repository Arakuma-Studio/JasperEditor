// Project documents of render requests (docs/wp-notes/render-documents.md). A client uploads a document once
// (`PUT /api/documents`) and then names it (`{ref, revision}`) in as many still and export requests as it likes; the
// stored request of a job names it too. The name is the hash of the bytes, so it can never mean another document (a
// project revision can: unsaved edits, two windows). The few last used ones stay parsed and validated in memory.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { DOCUMENT_GONE, DocumentRefSchema, type EnvelopeJson, EnvelopeSchema } from '@jasper/api';
import { mgRegistry } from '@jasper/mg-templates';
import { loadProject, type ProjectDocument } from '@jasper/project';
import type { z } from 'zod';
import { atomicWriteFile } from '../tools/fs.ts';
import { HttpError, parseOr400 } from '../tools/reply.ts';

/** Documents kept in memory, and how long an unused one is. A 15-minute edit of 8 MB takes ≈ 100 MB parsed and validated. */
const KEPT_DOCUMENTS = 3;
const KEPT_MS = 10 * 60 * 1000;
/** An uploaded document no stored request names is removed when nothing used it for this long. */
const UNUSED_MS = 60 * 60 * 1000;
/** Larger request files carry their document whole (written by an older engine). */
const MAX_NAMING_BYTES = 1024 * 1024;

const validated = new WeakMap<object, ProjectDocument>();
const hashes = new WeakMap<ProjectDocument, string>();

/**
 * The validated document of an envelope, loaded once per document object. Shared by every plan made from it: it is
 * never changed in place. Throws `ProjectLoadError`.
 */
export function loadedDocument(envelope: { document: unknown }): ProjectDocument {
	const raw = envelope.document;
	const key = raw && typeof raw === 'object' ? raw : null;
	const had = key && validated.get(key);
	if (had) return had;
	const { document } = loadProject(envelope, { mgTemplates: mgRegistry });
	if (key) validated.set(key, document);
	return document;
}

/** `document` is a valid one derived from a loaded one (a clip turned off): it is planned as it is. */
export function adoptDocument(document: ProjectDocument): ProjectDocument {
	validated.set(document, document);
	return document;
}

/** SHA-256 of a loaded document's JSON. */
export function documentHash(document: ProjectDocument): string {
	let h = hashes.get(document);
	if (!h) hashes.set(document, (h = createHash('sha256').update(JSON.stringify(document)).digest('hex')));
	return h;
}

const isRef = (v: unknown): boolean => !!v && typeof v === 'object' && 'ref' in v;

/** Stored documents: `<dir>/<ref>.json`, one file per content. */
export class DocumentStore {
	/** Least recently used first. */
	private readonly kept = new Map<string, EnvelopeJson>();
	/** Name of a document object that was stored or read here. */
	private readonly refs = new WeakMap<object, string>();
	private idle: NodeJS.Timeout | null = null;

	constructor(private readonly dir: string) {}

	private keep(ref: string, envelope: EnvelopeJson): EnvelopeJson {
		this.kept.delete(ref);
		this.kept.set(ref, envelope);
		this.refs.set(envelope.document, ref);
		for (const old of this.kept.keys()) {
			if (this.kept.size <= KEPT_DOCUMENTS) break;
			this.kept.delete(old);
		}
		if (this.idle) clearTimeout(this.idle);
		this.idle = setTimeout(() => this.kept.clear(), KEPT_MS);
		this.idle.unref();
		return envelope;
	}

	private file(ref: string): string {
		return join(this.dir, `${ref}.json`);
	}

	/** Stores the JSON bytes of an envelope and answers its name; the same bytes are parsed and written once. */
	async put(bytes: Uint8Array): Promise<string> {
		const ref = `doc_${createHash('sha256').update(bytes).digest('hex').slice(0, 40)}`;
		const had = this.kept.get(ref);
		if (had) {
			this.keep(ref, had);
			if (await this.touch(ref)) return ref;
		}
		let raw: unknown;
		try {
			raw = JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8'));
		} catch {
			throw new HttpError(400, 'BAD_REQUEST', 'The document is not valid JSON');
		}
		const envelope = parseOr400(EnvelopeSchema, raw);
		await mkdir(this.dir, { recursive: true });
		await atomicWriteFile(this.file(ref), bytes);
		this.keep(ref, had ?? envelope);
		return ref;
	}

	/** Marks a stored document as used now; false when its file is gone. */
	private async touch(ref: string): Promise<boolean> {
		const now = new Date();
		return utimes(this.file(ref), now, now).then(
			() => true,
			() => false,
		);
	}

	/** The envelope a request names. Refused as `DOCUMENT_GONE` when it is no longer stored (upload it again). */
	private async resolve(value: unknown): Promise<EnvelopeJson> {
		const { ref, revision } = parseOr400(DocumentRefSchema, value);
		let envelope = this.kept.get(ref);
		if (!envelope) {
			let text: string;
			try {
				text = await readFile(this.file(ref), 'utf8');
			} catch {
				throw new HttpError(409, DOCUMENT_GONE, 'The engine no longer has this document');
			}
			envelope = this.kept.get(ref) ?? parseOr400(EnvelopeSchema, JSON.parse(text));
		}
		this.keep(ref, envelope);
		return { ...envelope, revision };
	}

	/** Parses the body of a request that may name its documents. The documents it names keep their identity. */
	async parse<S extends z.ZodType<object>>(schema: S, body: unknown): Promise<z.infer<S>> {
		const full = (await this.expand(body)) as { envelope?: unknown; documents?: unknown[] };
		const parsed = parseOr400(schema, full) as { envelope?: unknown; documents?: unknown[] };
		const raw = body as { envelope?: unknown; documents?: unknown[] };
		if (isRef(raw?.envelope)) parsed.envelope = full.envelope;
		if (parsed.documents)
			parsed.documents = parsed.documents.map((d, i) => (isRef(raw.documents?.[i]) ? full.documents![i] : d));
		return parsed as z.infer<S>;
	}

	/** A request with the documents it names in place of their names. */
	async expand(request: unknown): Promise<unknown> {
		if (!request || typeof request !== 'object') return request;
		const r = request as { envelope?: unknown; documents?: unknown };
		return {
			...r,
			...(isRef(r.envelope) ? { envelope: await this.resolve(r.envelope) } : {}),
			...(Array.isArray(r.documents)
				? { documents: await Promise.all(r.documents.map((d) => (isRef(d) ? this.resolve(d) : d))) }
				: {}),
		};
	}

	/** The inverse of `expand`: every document stored (at most once) and replaced by its name. */
	async compact<T extends object>(request: T): Promise<unknown> {
		const r = request as { envelope?: EnvelopeJson; documents?: EnvelopeJson[] };
		const name = async (e: EnvelopeJson) => {
			const known = this.refs.get(e.document);
			if (known && (await this.touch(known))) return { ref: known, revision: e.revision };
			const ref = await this.put(Buffer.from(JSON.stringify(e)));
			// the job finds the object this request was planned with
			this.keep(ref, e);
			return { ref, revision: e.revision };
		};
		return {
			...request,
			...(r.envelope ? { envelope: await name(r.envelope) } : {}),
			...(r.documents ? { documents: await Promise.all(r.documents.map(name)) } : {}),
		};
	}

	/** Removes documents no request in `requests` (files) names and nothing used for an hour. */
	async sweep(requests: readonly string[], now = Date.now()): Promise<void> {
		const old: string[] = [];
		for (const name of await readdir(this.dir).catch(() => [])) {
			const s = await stat(join(this.dir, name)).catch(() => null);
			if (s && now - s.mtimeMs > UNUSED_MS) old.push(name);
		}
		if (!old.length) return;
		const named = new Set<string>();
		for (const file of requests) {
			const s = await stat(file).catch(() => null);
			if (!s || s.size > MAX_NAMING_BYTES) continue;
			const text = await readFile(file, 'utf8').catch(() => '');
			for (const m of text.matchAll(/doc_[0-9a-f]{40}/g)) named.add(`${m[0]}.json`);
		}
		for (const name of old) if (!named.has(name)) await rm(join(this.dir, name), { force: true });
	}
}
