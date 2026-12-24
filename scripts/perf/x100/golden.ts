// Reference pictures and sound of a project (scripts/perf/x100), drawn by the path the repository's parity tests take as
// the truth: the Program composition through Remotion (`renderStill`, one 1920×1080 PNG per frame, opaque background),
// and the sequence's mix as 32-bit float WAV. The engine of THIS checkout runs in process, on a copy of an app
// directory; run it from a checkout of the commit whose picture is the reference.
//
//   tsx scripts/perf/x100/golden.ts --appdir <copy> --project <id> [--sequence <id>] --out <dir>
//       [--frames 60 | --at 0,120,…] [--range-frames 10] [--parallel 4] [--width N] [--no-audio] [--port N]
//
// Writes <out>/frames/f000123.png (frames picked by feature), <out>/range-frames/ (N frames of each benchmark range, what
// `run.ts --check` compares exports with), <out>/mix.wav (the mix before loudness normalisation), <out>/ranges.json (the
// benchmark ranges) and <out>/manifest.json (each frame with the features it shows and its sha256, and the commit of the
// code that drew it). Frames already there are kept, so an interrupted capture continues. A project's references are private data: keep them out of the repository.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cp, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineJob, ExportSettings } from '../../../packages/api/src/index.ts';
import { startEngine } from '../../../apps/engine/src/index.ts';
import type { JobContext } from '../../../apps/engine/src/jobs/types.ts';
import { coreServices } from '../../../apps/engine/src/tools/services.ts';
import { arg, codeOf, commitOf, flag, ROOT } from './cli.ts';
import { type Doc, type PickedFrame, pickFrames, pickRanges, sequenceFrames } from './features.ts';

export const frameFile = (frame: number) => `f${String(frame).padStart(6, '0')}.png`;
export type Manifest = {
	/** The checkout, and the last commit that changed what renders in it (apps, packages, native). */
	commit: string;
	code: string;
	at: string;
	projectId: string;
	sequenceId: string;
	documentSha256: string;
	path: string;
	graphics: string;
	width: number;
	height: number;
	frames: (PickedFrame & { file: string; sha256: string; ms: number; warnings?: string[] })[];
	failed: { frame: number; error: string }[];
	mix?: { file: string; sha256: string; ms: number; result: unknown };
};
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The engine's own steps of a Remotion still, which its API reaches only when the export planner picks that path. */
type ExportInternals = {
	plan(req: { envelope: unknown; sequenceId: string; settings: ExportSettings }): Promise<{
		snapshot: { settings: { color?: { space?: string } } };
		plan: { path: string };
	}>;
	prepareForRemotion(planned: unknown, ctx: JobContext): Promise<ReadonlyMap<string, unknown>>;
	remotionProps(planned: unknown, prepared: ReadonlyMap<string, unknown>): Record<string, unknown>;
	takePrepareWarnings(ctx: JobContext): { code: string; message: string }[];
};

async function main() {
	const appdir = arg('appdir');
	const projectId = arg('project');
	const out = arg('out');
	if (!appdir || !projectId || !out) throw new Error('Usage: golden.ts --appdir <copy> --project <id> --out <dir>');
	const width = Number(arg('width') ?? 0);
	for (const d of ['frames', 'range-frames']) mkdirSync(join(out, d), { recursive: true });
	const engine = await startEngine({ appdir, port: Number(arg('port') ?? 0), logger: false });
	try {
		const core = coreServices(engine.app);
		const headers = { authorization: `Bearer ${engine.token}` };
		const get = await fetch(`${engine.url}/api/projects/${projectId}`, { headers });
		if (!get.ok) throw new Error(`project ${projectId}: ${get.status} ${await get.text()}`);
		const { envelope } = (await get.json()) as { envelope: { document: Doc } };
		const doc = envelope.document;
		const sequenceId = arg('sequence') ?? Object.keys(doc.sequences)[0]!;
		const seq = doc.sequences[sequenceId]!;
		const at = arg('at');
		const all = pickFrames(seq, Number(arg('frames') ?? 60));
		const picked: PickedFrame[] = at ? at.split(',').map((f) => ({ frame: Number(f), features: [] })) : all;
		const ranges = pickRanges(seq, Math.round((10 * seq.settings.frameRate.num) / seq.settings.frameRate.den));
		writeFileSync(join(out, 'ranges.json'), `${JSON.stringify(ranges, null, '\t')}\n`);
		const perRange = at ? 0 : Number(arg('range-frames') ?? 10);
		const frames: (PickedFrame & { file: string })[] = [
			...picked.map((p) => ({ ...p, file: `frames/${frameFile(p.frame)}` })),
			...ranges.flatMap((r) =>
				Array.from({ length: perRange }, (_, i) => {
					const frame = r.start + Math.floor(((i + 0.5) * (r.end - r.start)) / perRange);
					return { frame, features: [`range:${r.name}`], file: `range-frames/${frameFile(frame)}` };
				}),
			),
		];
		const webgl = await core.remotion.probeWebgl();
		const manifest: Manifest = {
			commit: commitOf(ROOT),
			code: codeOf(ROOT),
			at: new Date().toISOString(),
			projectId,
			sequenceId,
			documentSha256: createHash('sha256').update(JSON.stringify(doc)).digest('hex'),
			path: 'remotion renderStill, isPreview false, transparentBackground false',
			graphics: `${webgl.renderer ?? webgl.state} (gl=${webgl.gl ?? 'default'}, hardware ${webgl.hardware ?? '?'})`,
			width: width || seq.settings.width,
			height: seq.settings.height,
			frames: [],
			failed: [],
		};
		console.log(`${frames.length} frames of ${sequenceFrames(seq)}; ${manifest.graphics}`);
		const exports = core.exports as unknown as ExportInternals;
		// A job of its own kind gives each frame the engine's scheduling, scratch directory and cancellation.
		core.queue.registerRunner('x100-reference' as EngineJob['kind'], async (ctx) => {
			const { frame, output } = ctx.input as { frame: number; output: string };
			const planned = await exports.plan({
				envelope,
				sequenceId,
				settings: {
					sequenceId,
					range: { type: 'custom', startFrame: frame, endFrame: frame + 1 },
					container: 'mp4',
					engine: 'remotion',
					destination: { type: 'download' },
				},
			});
			if (planned.plan.path !== 'remotion') throw new Error(`planned on ${planned.plan.path}`);
			const space = planned.snapshot.settings.color?.space;
			if (space && space !== 'rec709') throw new Error(`working space ${space}: the display rendition is not drawn here`);
			const prepared = await exports.prepareForRemotion(planned, ctx);
			const tmp = join(await ctx.scratchDir(), 'still.png');
			await core.remotion.renderStill({
				inputProps: exports.remotionProps(planned, prepared),
				output: tmp,
				frame: 0,
				...(width ? { scale: width / seq.settings.width } : {}),
				signal: ctx.signal,
			});
			await cp(tmp, `${output}.part`);
			await rename(`${output}.part`, output);
			return { warnings: exports.takePrepareWarnings(ctx).map((w) => `${w.code}: ${w.message}`) };
		});
		const save = () => {
			manifest.frames.sort((a, b) => a.file.localeCompare(b.file));
			writeFileSync(join(out, 'manifest.json.part'), `${JSON.stringify(manifest, null, '\t')}\n`);
			renameSync(join(out, 'manifest.json.part'), join(out, 'manifest.json'));
		};
		const queue = [...frames];
		const worker = async () => {
			for (let next = queue.shift(); next; next = queue.shift()) {
				const output = join(out, next.file);
				const t0 = performance.now();
				let warnings: string[] = [];
				if (!existsSync(output)) {
					const job = core.queue.submit({
						kind: 'x100-reference' as EngineJob['kind'],
						title: `Reference ${next.frame}`,
						priority: 'user',
						cpuSlots: 2,
						minSlots: 1,
						input: { frame: next.frame, output },
					});
					const done = await core.queue.wait(job.id);
					if (done.state !== 'succeeded') {
						manifest.failed.push({ frame: next.frame, error: JSON.stringify(done.error) });
						console.log(`frame ${next.frame} FAILED ${JSON.stringify(done.error).slice(0, 400)}`);
						save();
						continue;
					}
					warnings = (done.result as { warnings: string[] }).warnings;
				}
				const ms = Math.round(performance.now() - t0);
				manifest.frames.push({ ...next, sha256: sha(output), ms, ...(warnings.length ? { warnings } : {}) });
				save();
				console.log(`frame ${next.frame} ${ms} ms${warnings.length ? ` ${warnings.join('; ').slice(0, 200)}` : ''}`);
			}
		};
		await Promise.all(Array.from({ length: Number(arg('parallel') ?? 4) }, worker));
		if (!flag('no-audio')) {
			const t0 = performance.now();
			const settings: ExportSettings = {
				sequenceId,
				range: { type: 'entire' },
				container: 'wav',
				audio: { codec: 'pcm', bitDepth: 32, sampleRate: 48000, channels: 2, normalize: null },
				engine: 'auto',
				destination: { type: 'path', path: join(out, 'mix.wav'), overwrite: true },
			};
			const res = await fetch(`${engine.url}/api/exports`, {
				method: 'POST',
				headers: { ...headers, 'content-type': 'application/json' },
				body: JSON.stringify({ envelope, sequenceId, settings }),
			});
			const job = (await res.json()) as EngineJob;
			if (!res.ok) throw new Error(`mix: ${JSON.stringify(job)}`);
			const done = await core.queue.wait(job.id);
			if (done.state !== 'succeeded') throw new Error(`mix: ${JSON.stringify(done.error)}`);
			const ms = Math.round(performance.now() - t0);
			manifest.mix = { file: 'mix.wav', sha256: sha(join(out, 'mix.wav')), ms, result: done.result };
			save();
			console.log(`mix ${ms} ms`);
		}
		console.log(`${manifest.frames.length} references, ${manifest.failed.length} failed: ${out}`);
		if (manifest.failed.length) process.exitCode = 1;
	} finally {
		await engine.stop();
	}
}

main().then(
	() => process.exit(process.exitCode ?? 0),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
