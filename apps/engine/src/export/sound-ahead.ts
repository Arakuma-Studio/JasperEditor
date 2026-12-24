// The sound of the next export made in advance (docs/wp-notes/audio-native.md, idle-work.md): while the editor is idle,
// the mix is rendered and encoded as the project's last export did it. Nothing is written but what the audio engine
// keeps (decoded sources, blocks, encoded pieces, the solved gain): the next export then only joins.
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type ExportSettings, ExportSettingsSchema, type ExportStartRequest } from '@jasper/api';
import type { ProjectDocument } from '@jasper/project';
import { z } from 'zod';
import type { IdleProject, IdleSource } from '../idle/service.ts';
import { type JobContext, JobError } from '../jobs/types.ts';
import { atomicWriteFile } from '../tools/fs.ts';
import type { PlannedExport } from './planner.ts';

const LastSoundSchema = z.object({ sequenceId: z.string(), settings: ExportSettingsSchema });
type LastSound = { sequenceId: string; settings: ExportSettings };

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
	plan(request: LastSound & { document: ProjectDocument; revision: number }): Promise<PlannedExport>;
	/** Everything that decides how the export of `planned` sounds. */
	inputs(planned: PlannedExport): unknown;
	/** Mixes and encodes the sound of `planned` in the background. */
	render(ctx: JobContext, planned: PlannedExport): Promise<void>;
};

export class SoundAhead {
	/** The offered sound of each project. */
	private readonly offered = new Map<string, { key: string; planned: PlannedExport }>();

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
			if (!id) return [];
			const last = had?.sequenceId === id ? had : { sequenceId: id, settings: defaultSettings(id) };
			const planned = await this.o.plan({ ...last, document, revision });
			if (planned.snapshot.audioClips.length === 0) return [];
			const inputs = JSON.stringify(this.o.inputs(planned));
			const key = createHash('sha256').update(inputs).digest('hex');
			this.offered.set(projectId, { key, planned });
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
		await this.o.render(ctx, task.planned);
		return {};
	};
}
