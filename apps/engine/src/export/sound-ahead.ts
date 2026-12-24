// The sound of the next export made in advance (docs/wp-notes/audio-native.md, idle-work.md): while the editor is idle,
// the mix is rendered and encoded as the project's last export did it. Nothing is written but what the audio engine
// keeps (decoded sources, blocks, encoded pieces, the solved gain): the next export then only joins.
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ExportSettings, ExportSettingsSchema, type ExportStartRequest } from '@jasper/api';
import { mixFingerprint, type ProjectDocument, type Sequence, sequenceDuration } from '@jasper/project';
import { z } from 'zod';
import type { IdleProject, IdleSource } from '../idle/service.ts';
import { type JobContext, JobError } from '../jobs/types.ts';
import { atomicWriteFile } from '../tools/fs.ts';
import type { PlannedExport } from './planner.ts';

const LastSoundSchema = z.object({ sequenceId: z.string(), settings: ExportSettingsSchema });
type LastSound = { sequenceId: string; settings: ExportSettings };
type SoundRequest = LastSound & { document: ProjectDocument; revision: number };

/** The export dialog's sound (web `AUDIO_KBPS`), for a project never exported. */
const defaultSettings = (sequenceId: string): ExportSettings => ({
	sequenceId,
	range: { type: 'entire' },
	container: 'm4a',
	audio: { codec: 'aac', sampleRate: 48_000, channels: 2, bitrateKbps: 256 },
	engine: 'auto',
	destination: { type: 'download' },
});

/** Before the export's picture (100 and up): it is short, and every edit of the sound changes some of it. */
const ORDER = 50;

type SoundAheadOptions = {
	/** Where the sound settings of each project's last export are remembered. */
	dir(): string;
	/** The native audio engine is there: only it keeps what it renders. */
	available(): boolean;
	plan(request: SoundRequest): Promise<PlannedExport>;
	/** Mixes and encodes the sound of a planned export in the background. */
	render(ctx: JobContext, planned: PlannedExport): Promise<void>;
};

/** Some clip of the sequence is heard (nested sequences and generated sounds too). */
export const hasSound = (seq: Sequence): boolean =>
	Object.values(seq.clips).some((c) => c.kind.endsWith('audio'));

export class SoundAhead {
	/** The offered sound of each project. */
	private readonly offered = new Map<string, { key: string; request: SoundRequest }>();

	constructor(private readonly o: SoundAheadOptions) {}

	private fileOf(projectId: string): string {
		const name = createHash('sha256').update(projectId).digest('hex').slice(0, 40);
		return join(this.o.dir(), `${name}.sound.json`);
	}

	/** Exports of a part an agent or the user picked by frames do not say what the next export will be. */
	async remember({ sequenceId, settings }: ExportStartRequest, planned: PlannedExport): Promise<void> {
		const { type } = settings.range;
		if (type === 'custom' || type === 'ranges' || planned.output.videoOnly || !settings.audio) return;
		const { destination: _, ...kept } = settings;
		await mkdir(this.o.dir(), { recursive: true });
		await atomicWriteFile(
			this.fileOf(planned.document.projectId),
			JSON.stringify({ sequenceId, settings: kept }),
		);
	}

	/** The settings of the last export with sound. */
	async last(projectId: string): Promise<LastSound | null> {
		try {
			return LastSoundSchema.parse(JSON.parse(await readFile(this.fileOf(projectId), 'utf8')));
		} catch {
			return null; // (never exported, or by another version)
		}
	}

	readonly source: IdleSource = {
		name: 'export sound',
		plan: async ({ projectId, document, revision, sequenceId }: IdleProject) => {
			this.offered.delete(projectId);
			if (!this.o.available()) return [];
			const had = await this.last(projectId);
			const id = [had?.sequenceId, sequenceId, Object.keys(document.sequences)[0]].find(
				(s) => s !== undefined && Object.hasOwn(document.sequences, s),
			);
			const seq = id === undefined ? undefined : (document.sequences[id] as Sequence);
			if (!id || !seq || !hasSound(seq)) return [];
			const last = had?.sequenceId === id ? had : { sequenceId: id, settings: defaultSettings(id) };
			// (planning the export takes longer than this, on the thread that answers the editor: only when it is made)
			const range = [seq.inPoint, seq.outPoint, sequenceDuration(seq)];
			const inputs = [last, mixFingerprint(document, id), seq.master.loudness, range];
			const key = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
			this.offered.set(projectId, { key, request: { ...last, document, revision } });
			return [
				{
					key: `export-sound:${key}`,
					order: ORDER,
					job: {
						kind: 'export-sound',
						title: "Preparing the next export's sound",
						cpuSlots: 2,
						minSlots: 1,
						projectId,
						input: { key },
					},
				},
			];
		},
	};

	readonly run = async (ctx: JobContext): Promise<unknown> => {
		const { key } = z.object({ key: z.string() }).parse(ctx.input);
		const task = this.offered.get(ctx.job.projectId ?? '');
		if (task?.key !== key)
			throw new JobError('SOUND_GONE', 'The project changed since this was planned', false);
		await this.o.render(ctx, await this.o.plan(task.request));
		return {};
	};
}
