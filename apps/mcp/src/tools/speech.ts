import type { EngineJob, SpeechModel, TranscriptionResult } from '@jasper/api';
import { EngineError } from '@jasper/engine-client';
import {
	FLICKS_PER_SECOND,
	formatTimecode,
	type MediaAsset,
	mixFingerprint,
	type ProjectDocument,
	sequenceWords,
	speakerName,
	type Transcript,
	transcriptAttachPlan,
	transcriptForMedia,
} from '@jasper/project';
import { z } from 'zod';
import { ProjectIdArg } from '../arguments.ts';
import {
	DESTRUCTIVE,
	defineTool,
	EDIT,
	type Extra,
	isTerminal,
	jobBody,
	loadDoc,
	progressReporter,
	READ_ONLY,
	requireOk,
	type ToolContext,
	transact,
	waitJob,
} from '../context.ts';
import { toolEnvelope } from '../envelope.ts';
import { jsonResult, ToolError } from '../errors.ts';
import { pickSequence } from '../format.ts';

export const SPEECH_GUIDE = `Speech to text (local on the engine; nothing is uploaded): list_speech_models shows the models (Parakeet, the default: 25 European languages; Whisper: 99 languages, ".en" ones English-only, large-v3-turbo the most accurate, its half-precision variant for NVIDIA GPUs) with size, licence, installed, recommended (for this computer), runsOn (encoder/decoder provider, device, threads) and speed (minutes per 10 min of audio, "measured" from the last run or "estimated"); install_speech_model downloads one (pinned revision, SHA-256 verified, resumable; tell the user its licence). transcribe makes transcripts: mediaId / clipId (that media), or sequenceId with mode "media" (default: every clip media heard in the sequence without a transcript, or all with replace: true) or "mix" (the sequence's mixed audio, optionally inOutOnly; the words go back to the clips' media in media time, covering only what the sequence plays). Options: model (default: the recommended model), language (ISO 639-1, default auto-detect), translate (English text of other languages), speakerLabels (+ speakerCount when known), accuracy ("standard" greedy, default; "best" beam 5, slower), device ("auto" default = the Transcription preference; "cpu"; "gpu" — falls back to the CPU with the reason), verbatim (keep filler words: um, eh…), initialPrompt (names, vocabulary; conditions the first window and then fades with the previous text), glossary (≤ 40 names / English terms of up to 64 characters, script spelling, most frequent first — e.g. the proper nouns of the attached script: carried into EVERY window's prompt after the verbatim prompt, so names come out spelled right throughout; optional, it may drop some off-script chatter, and a window where a glossary term repeats ≥ 3 times within 10 s is decoded again without it and keeps that text when it differs), conditionOnPreviousText (default true). Results report where it ran (device, fallbacks), what the hallucination guard removed (text over silence, loops, known phrases such as "Thanks for watching") and, with a glossary, guard.glossary {terms carried, tokens, events, replaced}. engine_status shows the GPU probe (speech.providers / chosen). Word times come from cross-attention alignment refined against the audio (pauses stay pauses; the media's voice analysis when it exists), with a confidence per word. With wait (default true) it commits ONE undo step "Generate Transcript"; with wait: false it returns the jobs — follow them with wait_for_job, then call transcribe {projectId, jobIds} to commit. get_transcript reads a media's transcript (media time) or a sequence's (sequence time, as heard through its audio clips). Then use the transcript_* / captions tools for text-based editing and captions.`;

const OptionsShape = {
	model: z.string().optional().describe('From `list_speech_models`.'),
	language: z.string().optional().describe('ISO 639-1. Default auto.'),
	translate: z.boolean().optional().describe('To English.'),
	speakerLabels: z.boolean().optional(),
	speakerCount: z.number().int().min(1).max(32).optional(),
	beamSize: z.number().int().min(1).max(10).optional().describe('Overrides `accuracy`.'),
	accuracy: z.enum(['standard', 'best']).optional().describe('Default standard.'),
	device: z.enum(['auto', 'cpu', 'gpu']).optional().describe('Default auto.'),
	verbatim: z.boolean().optional().describe('Keep fillers (um, eh).'),
	initialPrompt: z.string().max(1000).optional().describe('Names, vocabulary or style of the speech.'),
	conditionOnPreviousText: z.boolean().optional().describe('Default true; false resists repetition loops.'),
	chunking: z
		.enum(['vad'])
		.optional()
		.describe('Short chunks split at pauses: writes a phrase said twice (restarts) twice; ≈2× slower.'),
	glossary: z
		.array(z.string().trim().min(1).max(64))
		.max(40)
		.optional()
		.describe('Names in script spelling, most frequent first.'),
};

type Opts = {
	model?: string;
	language?: string;
	translate?: boolean;
	speakerLabels?: boolean;
	speakerCount?: number;
	beamSize?: number;
	accuracy?: 'standard' | 'best';
	device?: 'auto' | 'cpu' | 'gpu';
	verbatim?: boolean;
	initialPrompt?: string;
	conditionOnPreviousText?: boolean;
	chunking?: 'vad';
	glossary?: string[];
};

function requestOf(o: Opts) {
	return {
		...(o.model ? { model: o.model } : {}),
		...(o.language && o.language !== 'auto' ? { language: o.language } : {}),
		...(o.translate ? { task: 'translate' as const } : {}),
		...(o.speakerLabels || o.speakerCount ? { speakerLabels: true } : {}),
		...(o.speakerCount ? { speakerCount: o.speakerCount } : {}),
		...(o.beamSize ? { beamSize: o.beamSize } : {}),
		...(o.accuracy ? { accuracy: o.accuracy } : {}),
		...(o.device && o.device !== 'auto' ? { device: o.device } : {}),
		...(o.verbatim ? { verbatim: true } : {}),
		...(o.initialPrompt?.trim() ? { initialPrompt: o.initialPrompt.trim() } : {}),
		...(o.conditionOnPreviousText === false ? { conditionOnPreviousText: false } : {}),
		...(o.chunking === 'vad' ? { chunking: 'vad' as const } : {}),
		...(o.glossary?.length ? { glossary: o.glossary.map((t) => t.trim()).filter(Boolean) } : {}),
	};
}

function mediaKeyOf(doc: ProjectDocument, mediaId: string): string {
	const asset = doc.media[mediaId] as MediaAsset | undefined;
	if (!asset)
		throw new ToolError(
			'E_NOT_FOUND',
			`No media ${mediaId} in this project`,
			'Call list_media for media ids.',
		);
	const loc = asset.locators.find((l) => l.type === 'engine-store') as { key: string } | undefined;
	if (!loc)
		throw new ToolError(
			'E_INVALID_PARAM',
			`Media ${mediaId} is not stored by the engine`,
			'Re-import it with import_media.',
		);
	return loc.key;
}

function clipMediaId(doc: ProjectDocument, clipId: string): string {
	for (const seq of Object.values(doc.sequences)) {
		const c = seq.clips[clipId] as { kind?: string; mediaId?: string } | undefined;
		if (!c) continue;
		if ((c.kind !== 'audio' && c.kind !== 'video') || !c.mediaId)
			throw new ToolError(
				'E_INVALID_PARAM',
				`Clip ${clipId} has no media with sound`,
				'Pass an audio or video clip.',
			);
		return c.mediaId;
	}
	throw new ToolError('E_NOT_FOUND', `No clip ${clipId}`, 'Call get_timeline for clip ids.');
}

async function speechCall<T>(
	ctx: ToolContext,
	fn: (c: Parameters<Parameters<ToolContext['engine']>[0]>[0]) => Promise<T>,
): Promise<T> {
	try {
		return await ctx.engine(fn);
	} catch (e) {
		if (e instanceof EngineError) {
			const code = (e.detail as { code?: string } | undefined)?.code ?? e.code;
			if (code === 'SPEECH_MODEL_NOT_INSTALLED')
				throw new ToolError(
					'E_NO_SPEECH_MODEL',
					e.message,
					'Install it with install_speech_model (tell the user its size and licence), then retry.',
				);
			throw new ToolError(code, e.message);
		}
		throw e;
	}
}

/** AF-DIG-003: `import_media`'s `transcribe` option. */
export const ImportTranscribeArg = z
	.union([
		z.boolean(),
		z.object({
			model: z
				.string()
				.min(1)
				.optional()
				.describe('Speech model id from list_speech_models (default: the recommended model)'),
			language: z.string().min(1).optional().describe('ISO 639-1 code, or "auto" (default)'),
		}),
	])
	.optional()
	.describe('true or {model, language}. Returns job ids: `wait_for_job`, then `transcribe` with `jobIds`.');

export type ImportTranscription =
	| { jobId: string }
	| { skipped: string }
	| { error: { code: string; message: string } };

/**
 * AF-DIG-003: queues one transcription job per registered media with sound, before the import transaction (an open
 * editor's "Transcribe on import" then sees the job and does not transcribe the media again). One entry per item.
 */
export async function queueImportTranscriptions(
	ctx: ToolContext,
	projectId: string,
	items: ReadonlyArray<{
		mediaKey: string;
		kind: string;
		probe: { streams: ReadonlyArray<{ type: string }> };
	}>,
	options: true | { model?: string; language?: string },
): Promise<ImportTranscription[]> {
	const { doc } = await loadDoc(ctx, projectId);
	const transcribed = new Set<string>();
	for (const m of Object.values(doc.media) as MediaAsset[])
		if (transcriptForMedia(doc, m.id))
			for (const l of m.locators) if (l.type === 'engine-store') transcribed.add((l as { key: string }).key);
	const body = { ...requestOf(options === true ? {} : options), projectId };
	const out: ImportTranscription[] = [];
	for (const item of items) {
		if (
			(item.kind !== 'video' && item.kind !== 'audio') ||
			!item.probe.streams.some((s) => s.type === 'audio')
		) {
			out.push({ skipped: 'no audio stream' });
			continue;
		}
		if (transcribed.has(item.mediaKey)) {
			out.push({ skipped: 'already has a transcript' });
			continue;
		}
		try {
			const job = (await speechCall(ctx, (c) =>
				c.call('mediaTranscribe', { params: { key: item.mediaKey }, body }),
			)) as EngineJob;
			out.push({ jobId: job.id });
		} catch (e) {
			if (!(e instanceof ToolError)) {
				// the engine is unreachable: the import fails, so the jobs queued so far go too
				for (const q of out)
					if ('jobId' in q) await ctx.engine((c) => c.cancelJob(q.jobId)).catch(() => undefined);
				throw e;
			}
			out.push({ error: { code: e.code, message: e.message } });
		}
	}
	return out;
}

type Pending = { jobId: string; mediaId?: string };

/** Words the guards removed, per reason (the list shows the first 20 entries only). */
function removedWords(removed: ReadonlyArray<{ text: string; reason: string }>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const r of removed)
		out[r.reason] = (out[r.reason] ?? 0) + (r.text.split(/\s+/).filter(Boolean).length || 1);
	return out;
}

/** Commits finished transcription jobs (one transaction). */
async function commit(
	ctx: ToolContext,
	projectId: string,
	jobs: Array<{ job: EngineJob; mediaId?: string }>,
	replace: boolean,
	extra: Parameters<typeof transact>[3],
) {
	const { doc } = await loadDoc(ctx, projectId);
	const commands: unknown[] = [];
	const report: Array<Record<string, unknown>> = [];
	for (const { job, mediaId } of jobs) {
		if (job.state !== 'succeeded') {
			report.push({ jobId: job.id, state: job.state, error: job.error ?? null });
			continue;
		}
		const res = job.result as TranscriptionResult;
		let target = mediaId;
		if (res.target.type === 'media' && !target) {
			const key = res.target.mediaKey;
			target = (Object.values(doc.media) as MediaAsset[]).find((m) =>
				m.locators.some((l) => l.type === 'engine-store' && (l as { key: string }).key === key),
			)?.id;
		}
		const plan = transcriptAttachPlan(doc, res, {
			...(target ? { mediaId: target } : {}),
			replace,
			...(res.target.type === 'sequence' && doc.sequences[res.target.sequenceId]
				? { currentMixHash: mixFingerprint(doc, res.target.sequenceId) }
				: {}),
		});
		if ('error' in plan) {
			report.push({ jobId: job.id, state: job.state, error: plan.error });
			continue;
		}
		commands.push(...plan.commands);
		report.push({
			jobId: job.id,
			language: res.language,
			languageProbability: res.languageProbability,
			model: res.model,
			...(res.modelFallback ? { modelFallback: res.modelFallback } : {}),
			task: res.task,
			speakers: Object.keys(res.speakers).length,
			media: plan.media,
			...(plan.unassigned ? { droppedWords: plan.unassigned } : {}),
			seconds: Math.round(res.duration / FLICKS_PER_SECOND),
			transcribeSeconds: Math.round(res.timings.transcribeMs / 100) / 10,
			...(res.device ? { device: res.device } : {}),
			...(res.accuracy ? { accuracy: res.accuracy } : {}),
			...(res.guard
				? {
						guard: {
							skippedWindows: res.guard.skippedWindows,
							droppedWords: res.guard.droppedWords,
							removed: res.guard.removed.slice(0, 20),
							...(res.guard.removed.length ? { removedWords: removedWords(res.guard.removed) } : {}),
							...(res.guard.frames ? { frames: res.guard.frames } : {}),
							...(res.guard.glossary ? { glossary: res.guard.glossary } : {}),
							...(res.guard.recovered ? { recovered: res.guard.recovered } : {}),
							// hidden takes: the windows whose words were replaced (the others changed nothing)
							...(res.guard.redecoded
								? {
										redecoded: {
											...res.guard.redecoded,
											ranges: res.guard.redecoded.ranges.filter((r) => r.replaced).slice(0, 30),
										},
									}
								: {}),
						},
					}
				: {}),
		});
	}
	if (!commands.length)
		throw new ToolError('E_NOTHING_TO_COMMIT', 'No transcript to add', 'See the job states.', {
			jobs: report,
		});
	const tx = await transact(ctx, projectId, { label: 'Generate Transcript', commands }, extra);
	const ok = requireOk(tx);
	return jsonResult({
		ok: true,
		revision: ok.revision,
		transcripts: ok.results.map((r) => r as { transcriptId: string; words: number }),
		jobs: report,
		next: 'get_transcript or transcript_inspect to read it; captions_from_transcript for captions.',
	});
}

/** The call that commits finished (or still running) transcription jobs. */
function commitCall(projectId: string, jobIds: readonly string[]): string {
	return `transcribe ${JSON.stringify({ projectId, jobIds })}`;
}

/**
 * Waits for transcription jobs by polling the engine (short requests, `waitJob`) until all are done or `deadlineMs`
 * passes. The jobs run on when the wait ends early — a timeout here, or a cancelled request (a client's own timeout,
 * Ctrl+C in the CLI) — and the first progress message and the timeout error name the call that commits them.
 */
async function waitAll(
	ctx: ToolContext,
	projectId: string,
	jobs: ReadonlyArray<{ jobId: string; mediaId?: string; job?: EngineJob }>,
	deadlineMs: number,
	extra: Extra | undefined,
): Promise<Array<{ job: EngineJob; mediaId?: string }>> {
	const ids = jobs.map((j) => j.jobId);
	const call = commitCall(projectId, ids);
	if (extra) {
		const report = progressReporter(extra);
		report(0, 1, `Transcribing (${ids.join(', ')}); if this wait ends early, ${call} commits the words`);
		await report.flush();
	}
	const until = Date.now() + deadlineMs;
	const done: Array<{ job: EngineJob; mediaId?: string }> = [];
	for (const j of jobs) {
		const r =
			j.job && isTerminal(j.job)
				? { job: j.job, timedOut: false }
				: await waitJob(ctx, j.jobId, Math.max(1, until - Date.now()), extra, { cancelJobOnAbort: false });
		if (r.timedOut)
			throw new ToolError(
				'E_TIMEOUT',
				`The transcription is still running after ${Math.round(deadlineMs / 1000)} s: nothing is committed yet`,
				`The jobs keep running. Call ${call}: it waits for them (timeoutSeconds) and commits the transcript.`,
				{ jobIds: ids, job: jobBody(r.job, ctx.link.target?.url ?? '') },
			);
		done.push({ job: r.job, ...(j.mediaId ? { mediaId: j.mediaId } : {}) });
	}
	return done;
}

export function registerSpeechTools(ctx: ToolContext): void {
	defineTool(
		ctx,
		'list_speech_models',
		{
			title: 'List speech models',
			description:
				'The speech-to-text models (NVIDIA Parakeet, OpenAI Whisper): id, name, parameters, languages (multilingual or English-only), size, precision, licence and attribution, pinned revision, whether each is installed, `recommended` (for this computer), `runsOn` (encoder / decoder execution provider, device name, threads) and `speed` (minutes per 10 min of audio; basis "measured" = the last run, "estimated" = reference table).',
			input: {},
			annotations: READ_ONLY,
		},
		async () => jsonResult(await speechCall(ctx, (c) => c.call('speechModels'))),
	);

	defineTool(
		ctx,
		'install_speech_model',
		{
			title: 'Install speech model',
			description:
				'Downloads a speech model (each file pinned to a Hugging Face revision and checked against its SHA-256) through a model-download job. Tell the user the size and licence first. Returns the job; follow it with wait_for_job.',
			input: { modelId: z.string().min(1).describe('Model id from list_speech_models') },
			annotations: EDIT,
		},
		async ({ modelId }) => {
			const models = ((await speechCall(ctx, (c) => c.call('speechModels'))) as { models: SpeechModel[] })
				.models;
			const m = models.find((x) => x.id === modelId);
			if (!m)
				throw new ToolError('E_NOT_FOUND', `Unknown speech model ${modelId}`, 'Call list_speech_models.');
			const job = await speechCall(ctx, (c) => c.call('speechModelInstall', { params: { modelId } }));
			return jsonResult({
				...jobBody(job as EngineJob, ctx.link.target?.url ?? ''),
				model: { id: m.id, sizeBytes: m.sizeBytes, license: m.license, attribution: m.attribution },
				next: 'Call wait_for_job with this jobId.',
			});
		},
	);

	defineTool(
		ctx,
		'remove_speech_model',
		{
			title: 'Remove speech model',
			description:
				"Deletes a downloaded speech model from the engine (transcripts already made are kept). Needs the user's approval in an open JasperEditor window.",
			input: { modelId: z.string().min(1) },
			annotations: DESTRUCTIVE,
		},
		async ({ modelId }) =>
			jsonResult(await speechCall(ctx, (c) => c.call('speechModelDelete', { params: { modelId } }))),
	);

	defineTool(
		ctx,
		'transcribe',
		{
			title: 'Transcribe',
			description:
				'Speech to text with word times, for a `mediaId`, `clipId` or `sequenceId`. Waits and commits by default. `wait: false` returns `jobIds`: after `wait_for_job`, call again with `jobIds` to commit.',
			input: {
				projectId: ProjectIdArg,
				mediaId: z.string().optional(),
				clipId: z.string().optional().describe('Its media is transcribed.'),
				sequenceId: z.string().optional(),
				mode: z.enum(['media', 'mix']).optional().describe('For a sequence. Default media.'),
				inOutOnly: z.boolean().optional().describe('Mix mode.'),
				replace: z
					.boolean()
					.optional()
					.describe('Default true; for a sequence in media mode, false skips media that have one.'),
				...OptionsShape,
				wait: z.boolean().optional().describe('Default true.'),
				timeoutSeconds: z.number().int().min(1).max(3600).optional(),
				jobIds: z.array(z.string()).optional().describe('Finished jobs to commit.'),
			},
			annotations: EDIT,
		},
		async (args, extra) => {
			const { projectId } = args;
			const base = ctx.link.target?.url ?? '';
			const deadline = (args.timeoutSeconds ?? 600) * 1000;
			if (args.jobIds?.length) {
				const ids = [...new Set(args.jobIds)];
				const jobs = await Promise.all(
					ids.map(async (id) => ({ jobId: id, job: (await ctx.engine((c) => c.getJob(id))) as EngineJob })),
				);
				const running = jobs.filter((j) => !isTerminal(j.job));
				if (running.length && args.wait === false)
					throw new ToolError(
						'E_NOT_READY',
						`${running.length} job(s) still running`,
						`Call ${commitCall(projectId, ids)} without wait: false: it waits for them and commits.`,
					);
				const done = running.length
					? await waitAll(ctx, projectId, jobs, deadline, extra)
					: jobs.map(({ job }) => ({ job }));
				return commit(ctx, projectId, done, args.replace ?? true, extra);
			}
			const targets = [args.mediaId, args.clipId, args.sequenceId].filter(Boolean).length;
			if (targets !== 1)
				throw new ToolError(
					'E_INVALID_PARAM',
					'Give exactly one of mediaId, clipId or sequenceId',
					'list_media / get_timeline list ids.',
				);
			const { doc } = await loadDoc(ctx, projectId);
			const opts = requestOf(args);
			const pending: Pending[] = [];
			const submitMedia = async (mediaId: string) => {
				const key = mediaKeyOf(doc, mediaId);
				const job = (await speechCall(ctx, (c) =>
					c.call('mediaTranscribe', { params: { key }, body: { ...opts, projectId } }),
				)) as EngineJob;
				pending.push({ jobId: job.id, mediaId });
			};
			let replace = args.replace ?? true;
			if (args.mediaId) await submitMedia(args.mediaId);
			else if (args.clipId) await submitMedia(clipMediaId(doc, args.clipId));
			else {
				const seq = pickSequence(doc, args.sequenceId);
				if (args.mode === 'mix') {
					const envelope = toolEnvelope(doc, 0);
					const job = (await speechCall(ctx, (c) =>
						c.call('speechTranscribeSequence', {
							body: {
								...opts,
								envelope,
								sequenceId: seq.id,
								projectId,
								range: args.inOutOnly ? 'in-out' : 'entire',
							},
						}),
					)) as EngineJob;
					pending.push({ jobId: job.id });
				} else {
					replace = args.replace ?? false;
					const media = [
						...new Set(
							Object.values(seq.clips)
								.filter((c) => c.kind === 'audio' && c.enabled)
								.sort((a, b) => a.start - b.start)
								.map((c) => (c as { mediaId: string }).mediaId),
						),
					].filter((id) => replace || !transcriptForMedia(doc, id));
					if (!media.length)
						throw new ToolError(
							'E_NOTHING_TO_DO',
							'Every audio clip media of the sequence already has a transcript (or there is none)',
							'Pass replace: true to transcribe again, or mode: "mix".',
						);
					for (const id of media) await submitMedia(id);
				}
			}
			const ids = pending.map((p) => p.jobId);
			if (args.wait === false)
				return jsonResult({
					jobs: pending,
					next: `Call ${commitCall(projectId, ids)}: it waits for them and commits.`,
				});
			const done = await waitAll(
				ctx,
				projectId,
				pending.map((p) => ({ jobId: p.jobId, ...(p.mediaId ? { mediaId: p.mediaId } : {}) })),
				deadline,
				extra,
			);
			const failed = done.filter((d) => d.job.state !== 'succeeded');
			if (failed.length === done.length) {
				const j = failed[0]!.job;
				throw new ToolError(
					j.error?.code ?? `JOB_${j.state.toUpperCase()}`,
					j.error?.message ?? `The job ${j.state}`,
					undefined,
					jobBody(j, base),
				);
			}
			return commit(ctx, projectId, done, replace, extra);
		},
	);

	defineTool(
		ctx,
		'get_transcript',
		{
			title: 'Get transcript',
			description:
				'Reads a transcript: of a media (mediaId or clipId: words in media time, with confidence and speaker; language, model, coverage) or of a sequence (sequenceId: the words heard through its audio clips in sequence time, with frames and timecode, clip and media). Pages with fromWord / maxWords.',
			input: {
				projectId: ProjectIdArg,
				mediaId: z.string().optional(),
				clipId: z.string().optional(),
				sequenceId: z.string().optional(),
				fromWord: z.number().int().min(0).optional(),
				maxWords: z.number().int().min(1).max(5000).optional().describe('Default 500'),
			},
			annotations: READ_ONLY,
		},
		async ({ projectId, mediaId, clipId, sequenceId, fromWord, maxWords }) => {
			const { doc } = await loadDoc(ctx, projectId);
			const from = fromWord ?? 0;
			const n = maxWords ?? 500;
			const sec = (f: number) => Math.round((f / FLICKS_PER_SECOND) * 1000) / 1000;
			if (mediaId || clipId) {
				const id = mediaId ?? clipMediaId(doc, clipId as string);
				if (!doc.media[id]) throw new ToolError('E_NOT_FOUND', `No media ${id}`, 'Call list_media.');
				const t = transcriptForMedia(doc, id) as Transcript | null;
				if (!t)
					return jsonResult({
						mediaId: id,
						transcript: null,
						next: 'transcribe {mediaId} makes one (or import_transcript).',
					});
				return jsonResult({
					mediaId: id,
					transcriptId: t.id,
					language: t.language,
					origin: t.origin,
					model: t.model ?? null,
					task: t.task ?? 'transcribe',
					...(t.sourceLanguage ? { sourceLanguage: t.sourceLanguage } : {}),
					createdAt: t.createdAt ?? null,
					coverageSeconds: t.coverage?.map(([a, b]) => [sec(a), sec(b)]) ?? 'whole media',
					speakers: Object.fromEntries(Object.keys(t.speakers).map((k) => [k, speakerName(t, k)])),
					totalWords: t.words.length,
					fromWord: from,
					words: t.words.slice(from, from + n).map((w, i) => ({
						index: from + i,
						text: w.text,
						start: sec(w.start),
						end: sec(w.end),
						confidence: w.confidence,
						speaker: w.speaker,
					})),
					text: t.words
						.slice(from, from + n)
						.map((w) => w.text)
						.join(' '),
				});
			}
			const seq = pickSequence(doc, sequenceId);
			const words = sequenceWords(doc, seq);
			const F = FLICKS_PER_SECOND * (seq.settings.frameRate.den / seq.settings.frameRate.num);
			return jsonResult({
				sequenceId: seq.id,
				totalWords: words.length,
				fromWord: from,
				words: words.slice(from, from + n).map((w, i) => {
					const frame = Math.floor(w.start / F);
					return {
						index: from + i,
						text: w.text,
						start: sec(w.start),
						end: sec(w.end),
						frame,
						timecode: formatTimecode(frame, seq.settings.frameRate, { dropFrame: seq.settings.dropFrame }),
						speaker: w.speaker,
						confidence: w.confidence,
						clipId: w.clipId,
						mediaId: w.mediaId,
					};
				}),
				text: words
					.slice(from, from + n)
					.map((w) => w.text)
					.join(' '),
				...(words.length ? {} : { next: 'transcribe {sequenceId} makes transcripts for its clip media.' }),
			});
		},
	);
}
