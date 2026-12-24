// Chunks of the next export drawn in advance (docs/wp-notes/gpu-render.md, idle-work.md): while the editor is idle, the
// pieces of the project's last export that its edits changed are rendered into the segment cache with the same
// settings. The next export then only joins.
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ExportSettings, ExportSettingsSchema } from '@jasper/api';
import type { ProjectDocument } from '@jasper/project';
import { z } from 'zod';
import type { IdleProject, IdleSource, IdleTask } from '../idle/service.ts';
import { type JobContext, JobError } from '../jobs/types.ts';
import { atomicWriteFile } from '../tools/fs.ts';
import type { PlannedExport } from './planner.ts';
import type { ExportChunk } from './segment-cache.ts';

export type KeyedChunk = ExportChunk & {
	key: string;
	route?: NonNullable<PlannedExport['routes']>[number] & { engine: 'native' | 'remotion' };
};

const LastExportSchema = z.object({ sequenceId: z.string(), settings: ExportSettingsSchema });
type LastExport = { sequenceId: string; settings: ExportSettings };

/** After everything the exports read (`IdleTask.order`). */
const FIRST_ORDER = 100;
const AHEAD_SLOTS = 2;

type AheadOptions = {
	/** Where the last export of each project is remembered. */
	dir(): string;
	/** The plan of an export and its chunks that are not in the cache; null = its chunks are not kept. */
	missing(
		request: LastExport & { document: ProjectDocument; revision: number },
	): Promise<{ planned: PlannedExport; chunks: KeyedChunk[] } | null>;
	/** Draws a chunk into the cache. */
	draw(ctx: JobContext, planned: PlannedExport, chunk: KeyedChunk): Promise<void>;
};

export class ExportAhead {
	/** The offered chunks of each project. */
	private readonly offered = new Map<string, Map<string, { planned: PlannedExport; chunk: KeyedChunk }>>();

	constructor(private readonly o: AheadOptions) {}

	private fileOf(projectId: string): string {
		return join(this.o.dir(), `${createHash('sha256').update(projectId).digest('hex').slice(0, 40)}.json`);
	}

	/** Exports of a part an agent or the user picked by frames do not say what the next export will be. */
	async remember(projectId: string, sequenceId: string, settings: ExportSettings): Promise<void> {
		if (settings.range.type === 'custom') return;
		const { destination: _, ...kept } = settings;
		await mkdir(this.o.dir(), { recursive: true });
		await atomicWriteFile(this.fileOf(projectId), JSON.stringify({ sequenceId, settings: kept }));
	}

	private async last(projectId: string): Promise<LastExport | null> {
		try {
			return LastExportSchema.parse(JSON.parse(await readFile(this.fileOf(projectId), 'utf8')));
		} catch {
			return null; // (never exported, or by another version)
		}
	}

	readonly source: IdleSource = {
		name: 'export chunks',
		plan: async ({ projectId, document, revision, sequenceId, frame }: IdleProject) => {
			this.offered.delete(projectId);
			const last = await this.last(projectId);
			if (!last || !document.sequences[last.sequenceId]) return [];
			const found = await this.o.missing({ ...last, document, revision });
			if (!found) return [];
			const { planned, chunks } = found;
			this.offered.set(projectId, new Map(chunks.map((chunk) => [chunk.key, { planned, chunk }])));
			const { num, den } = planned.snapshot.settings.fps;
			const at = sequenceId === last.sequenceId ? (frame ?? 0) : 0;
			return chunks.map((c): IdleTask => {
				const away = at < c.start ? c.start - at : Math.max(0, at - c.end + 1);
				return {
					key: `export-chunk:${c.key}`,
					order: FIRST_ORDER + (away * den) / num,
					job: {
						kind: 'export-chunk',
						title: 'Rendering the next export in advance',
						cpuSlots: AHEAD_SLOTS,
						minSlots: 1,
						projectId,
						input: { key: c.key },
					},
				};
			});
		},
	};

	readonly run = async (ctx: JobContext): Promise<unknown> => {
		const { key } = z.object({ key: z.string() }).parse(ctx.input);
		const task = this.offered.get(ctx.job.projectId ?? '')?.get(key);
		if (!task) throw new JobError('CHUNK_GONE', 'The project changed since this piece was planned', false);
		await this.o.draw(ctx, task.planned, task.chunk);
		return {};
	};
}
