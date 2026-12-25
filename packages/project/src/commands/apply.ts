import { type Draft, produce } from 'immer';
import { z } from 'zod';
import { keyPathText } from '../agent/strict.ts';
import { normalizeCaptionData } from '../captions/model.ts';
import { normalizeSubtitleClips } from '../captions/subtitles/normalize.ts';
import { type IdSource, looksLikeId } from '../ids.ts';
import { checkTransactionInvariants } from '../invariants-incremental.ts';
import type { ProjectDocument } from '../schema/document.ts';
import { normalizeLookLinks } from '../title-looks/normalize.ts';
import { COMMAND_CATALOG, isCommandType } from './catalog.ts';
import { HandlerContext, normalizeEffectInstanceIds, substituteRefs } from './context.ts';
import { diffDocuments } from './diff.ts';
import { markNormalized } from './draft-read.ts';
import { collectOrphans } from './handlers/project.ts';
import { compressionWarnings } from './handlers/text-animation.ts';
import type { Command, CommandInput } from './schemas/index.ts';
import {
	type CommandContext,
	CommandError,
	type Issue,
	type Origin,
	type TransactionResult,
	TX_PROTOCOL,
} from './types.ts';

export const DEFAULT_MAX_COMMANDS = 5000;

const OriginSchema = z.union([
	z.literal('user'),
	z.literal('system'),
	z.literal('migration'),
	z.strictObject({ agent: z.string().min(1), runId: z.string().optional() }),
]);

/** Transaction envelope (S01:CMD-005). Commands are validated individually against the catalog. */
export const TransactionSchema = z.strictObject({
	protocol: z.literal(TX_PROTOCOL),
	label: z.string(),
	origin: OriginSchema,
	expectedRevision: z.number().int().min(0).optional(),
	dryRun: z.boolean().optional(),
	sequenceId: z.string().optional(),
	commands: z.array(z.record(z.string(), z.unknown())),
});

export type Transaction = {
	protocol: typeof TX_PROTOCOL;
	label: string;
	origin: Origin;
	expectedRevision?: number;
	dryRun?: boolean;
	sequenceId?: string;
	commands: Command[];
};

export type TxInput = Omit<Transaction, 'protocol' | 'commands'> & {
	protocol?: typeof TX_PROTOCOL;
	commands: CommandInput[];
};

const zodPath = (p: readonly PropertyKey[]) => p.map((x) => String(x));

function fail(revision: number, errors: Issue[]): { ok: false; revision: number; errors: Issue[] } {
	return { ok: false, revision, errors };
}

/** Parses and validates every command; returns typed commands or the schema issues. */
function validateCommands(raw: readonly unknown[]): { commands: Command[]; errors: Issue[] } {
	const errors: Issue[] = [];
	const commands: Command[] = [];
	raw.forEach((c, i) => {
		const type = (c as { type?: unknown })?.type;
		if (!isCommandType(type)) {
			errors.push({
				commandIndex: i,
				code: 'E_SCHEMA',
				message:
					typeof type === 'string'
						? `Unknown command type ${JSON.stringify(type)}`
						: `Command type must be a string; got ${type === null ? 'null' : typeof type}`,
				path: ['type'],
			});
			return;
		}
		const parsed = COMMAND_CATALOG[type].schema.safeParse(c);
		if (!parsed.success) {
			for (const issue of parsed.error.issues) {
				const where = keyPathText(issue.path as (string | number)[]);
				errors.push({
					commandIndex: i,
					code: 'E_SCHEMA',
					message: `${type}: ${where ? `${where}: ` : ''}${issue.message}`,
					path: zodPath(issue.path),
				});
			}
			return;
		}
		commands.push(parsed.data as Command);
	});
	return { commands, errors };
}

/** Ids a transaction reads or writes explicitly (for the AGT-010 fast-forward rule). */
function referencedIds(commands: readonly unknown[], extra: readonly string[] = []): Set<string> {
	const out = new Set(extra);
	const walk = (v: unknown) => {
		if (looksLikeId(v)) out.add(v);
		else if (Array.isArray(v)) v.forEach(walk);
		// A clipboard payload's ids belong to the copied content, an effect preset's to the library (S03:FX-030):
		// neither are entities the transaction touches.
		else if (v && typeof v === 'object')
			for (const [k, x] of Object.entries(v)) if (k !== 'payload' && k !== 'preset') walk(x);
	};
	commands.forEach(walk);
	return out;
}

function normalize(draft: Draft<ProjectDocument>, ids: Pick<IdSource, 'next'>): void {
	// spec 13 AS-006 / AS-020: subtitle text clips — re-time edited words, re-anchor template keys, highlight.
	normalizeSubtitleClips(draft, () => ids.next('kf'));
	// A caption transcript belongs to one clip (splits, duplicates and pastes get copies).
	normalizeCaptionData(draft, () => ids.next('trs'));
	// spec 19 TL-011: linked clips' `lookOverrides` follow whatever command changed them.
	normalizeLookLinks(draft);
	// Sources whose last reference disappeared (e.g. a solid's color matte) are collected (INV-014).
	collectOrphans(draft);
}

const looked = new WeakSet<ProjectDocument>();

/**
 * A document from a file is usually normalized already. Found out once, since a gesture applies its commands to the
 * same document with every move of the pointer.
 */
function lookOnce(doc: ProjectDocument): void {
	if (looked.has(doc)) return;
	looked.add(doc);
	try {
		if (produce(doc, (draft) => normalize(draft, { next: () => '' })) === doc) markNormalized(doc);
	} catch {
		// The transaction meets the same problem and reports it.
	}
}

function applyTransactionUnchecked(
	doc: ProjectDocument,
	txIn: unknown,
	ctx: CommandContext,
): { document: ProjectDocument; result: TransactionResult } {
	const envelope = TransactionSchema.safeParse({ protocol: TX_PROTOCOL, ...(txIn as object) });
	if (!envelope.success) {
		return {
			document: doc,
			result: fail(
				ctx.revision,
				envelope.error.issues.map((i) => ({
					commandIndex: -1,
					code: 'E_SCHEMA',
					message: i.path.length ? `${keyPathText(i.path as (string | number)[])}: ${i.message}` : i.message,
					path: zodPath(i.path),
				})),
			),
		};
	}
	const tx = envelope.data;
	const max = ctx.maxCommands ?? DEFAULT_MAX_COMMANDS;
	if (tx.commands.length > max) {
		return {
			document: doc,
			result: fail(ctx.revision, [
				{ commandIndex: -1, code: 'E_LIMIT', message: `A transaction may hold at most ${max} commands` },
			]),
		};
	}
	if (tx.expectedRevision !== undefined && tx.expectedRevision > ctx.revision) {
		return {
			document: doc,
			result: fail(ctx.revision, [
				{
					commandIndex: -1,
					code: 'E_REVISION_MISMATCH',
					message: `Revision ${tx.expectedRevision} is ahead of ${ctx.revision}`,
				},
			]),
		};
	}
	const { commands, errors } = validateCommands(tx.commands);
	if (errors.length > 0) return { document: doc, result: fail(ctx.revision, errors) };

	const refs = new Map<string, string>();
	const h = new HandlerContext(ctx, { origin: tx.origin, sequenceId: tx.sequenceId }, refs);
	const results: unknown[] = [];
	let next: ProjectDocument;
	try {
		lookOnce(doc);
		next = produce(doc, (draft) => {
			commands.forEach((raw, i) => {
				h.commandIndex = i;
				ctx.onCommand?.(i);
				// `effects.<id>` (the properties key) names the effect instance `<id>`.
				const cmd = normalizeEffectInstanceIds(substituteRefs(raw, refs, ctx.selection));
				const entry = COMMAND_CATALOG[cmd.type];
				results.push(entry.handler(draft, cmd as never, h) ?? null);
			});
			normalize(draft, ctx.ids);
		});
	} catch (e) {
		if (e instanceof CommandError) {
			return {
				document: doc,
				result: fail(ctx.revision, [
					{
						commandIndex: h.commandIndex,
						code: e.code,
						message: e.message,
						...(e.path ? { path: e.path } : {}),
						...(e.blocking ? { blocking: e.blocking } : {}),
					},
				]),
			};
		}
		const message = e instanceof Error ? e.message : String(e);
		return {
			document: doc,
			result: fail(ctx.revision, [{ commandIndex: h.commandIndex, code: 'E_INTERNAL', message }]),
		};
	}

	// perf-core: the normalizers ran on `next`; the next transaction's only need to look at what it changes.
	markNormalized(next);
	if (next !== doc && ctx.checkInvariants !== false) {
		const issues = checkTransactionInvariants(doc, next, { effects: ctx.registries.effects }, ctx.invariants);
		if (issues.length > 0) return { document: doc, result: fail(ctx.revision, issues) };
	}
	const diff = diffDocuments(doc, next);

	// Optimistic concurrency with the fast-forward rule (S01:AGT-010).
	if (tx.expectedRevision !== undefined && tx.expectedRevision < ctx.revision) {
		const changedSince: string[] = [];
		if (ctx.entityRevisions) {
			for (const [id, rev] of ctx.entityRevisions) if (rev > tx.expectedRevision) changedSince.push(id);
		}
		const touched = referencedIds(tx.commands, [
			...diff.created,
			...diff.changed,
			...diff.deleted,
			...(tx.sequenceId ? [tx.sequenceId] : []),
		]);
		const conflicts = ctx.entityRevisions
			? changedSince.filter((id) => touched.has(id))
			: ['(unknown: no revision map)'];
		if (conflicts.length > 0) {
			return {
				document: doc,
				result: fail(ctx.revision, [
					{
						commandIndex: -1,
						code: 'E_REVISION_MISMATCH',
						message: `Document changed since revision ${tx.expectedRevision}: ${conflicts.join(', ')}`,
						blocking: conflicts,
					},
				]),
			};
		}
	}

	// Trims, razor cuts, speed changes and rate changes can compress text animation intervals.
	for (const w of compressionWarnings(doc, next, h.warnings)) h.warnings.push({ commandIndex: -1, ...w });

	const unchanged = next === doc;
	const committed = !tx.dryRun && !unchanged;
	return {
		document: committed ? next : doc,
		result: {
			ok: true,
			revision: committed ? ctx.revision + 1 : ctx.revision,
			refs: Object.fromEntries(refs),
			created: diff.created,
			changed: diff.changed,
			deleted: diff.deleted,
			warnings: h.warnings,
			results,
		},
	};
}

/**
 * Applies a transaction atomically. Returns the input document reference when the transaction fails,
 * is a dry run, or changes nothing.
 */
export function applyTransaction(
	doc: ProjectDocument,
	txIn: unknown,
	ctx: CommandContext,
): ReturnType<typeof applyTransactionUnchecked> {
	try {
		return applyTransactionUnchecked(doc, txIn, ctx);
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Transaction validation failed';
		return {
			document: doc,
			result: fail(ctx.revision, [{ commandIndex: -1, code: 'E_INTERNAL', message }]),
		};
	}
}
