// The measurements of the next Sound Check made in advance (docs/wp-notes/audio-native.md "Sound Check", idle-work.md):
// while the editor is idle, the mix and the stems the edit changed are rendered and measured, and kept
// (kept-meters.ts). The check then only reads them.
import { createHash } from 'node:crypto';
import {
	deliveryPreset,
	mixFingerprint,
	type ProjectDocument,
	readSoundCheckAudio,
	readSoundCheckTarget,
	readSoundDesign,
	type Sequence,
	type SoundDelivery,
	soundCheckInputsHash,
	soundDesignSettingsOf,
} from '@jasper/project';
import { z } from 'zod';
import type { IdleProject, IdleSource } from '../idle/service.ts';
import { type JobContext, JobError } from '../jobs/types.ts';
import { type CheckOptions, checkEnvFor, prepareCheck, type SoundCheckDeps } from './check.ts';

/** After the export's sound (export/sound-ahead.ts), which it starts from. */
const ORDER = 60;

type Offered = { key: string; document: ProjectDocument; seq: Sequence; options: CheckOptions };

export class CheckAhead {
	private readonly offered = new Map<string, Offered>();

	constructor(
		private readonly deps: SoundCheckDeps,
		/** The audio settings of the project's last export. */
		private readonly lastExport: (projectId: string) => Promise<unknown>,
	) {}

	readonly source: IdleSource = {
		name: 'sound check',
		plan: async ({ projectId, document, revision, sequenceId }: IdleProject) => {
			this.offered.delete(projectId);
			const id = [sequenceId, Object.keys(document.sequences)[0]].find(
				(s) => s !== undefined && Object.hasOwn(document.sequences, s),
			);
			const seq = id === undefined ? undefined : (document.sequences[id] as Sequence);
			if (!id || !seq || !this.deps.ffmpeg.bins.audio?.binary) return [];
			if (!Object.values(seq.clips).some((c) => c.kind === 'audio')) return [];
			const last = readSoundDesign((seq as { soundDesign?: unknown }).soundDesign)?.lastCheck;
			const preset = soundDesignSettingsOf(seq).delivery as SoundDelivery;
			const target = readSoundCheckTarget(last?.target) ?? undefined;
			// (the panel's "Check for": the last export's sound, else what the preset usually is)
			const typical = deliveryPreset(preset).typicalAudio;
			const exportAudio = readSoundCheckAudio((await this.lastExport(projectId)) ?? typical);
			const options: CheckOptions = {
				...{ projectId, revision, preset, target },
				...(exportAudio ? { exportAudio } : {}),
			};
			const inputs = [
				mixFingerprint(document, id),
				soundCheckInputsHash(document, id, preset, target, undefined, exportAudio),
			];
			const key = createHash('sha256')
				.update(JSON.stringify([id, inputs]))
				.digest('hex');
			this.offered.set(projectId, { key, document, seq, options });
			return [
				{
					key: `sound-check:${key}`,
					order: ORDER,
					job: {
						kind: 'sound-check-ahead',
						title: 'Preparing the next Sound Check',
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
		const env = await checkEnvFor(ctx, this.deps, (f, stage) => ctx.progress(f, { stage }));
		await prepareCheck(task.document, task.seq, task.options, { ...env, background: ctx.slots });
		return {};
	};
}
