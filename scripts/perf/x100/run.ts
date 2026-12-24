// Benchmarks of rendering, sound and media jobs on a real project (scripts/perf/x100), through the engine's HTTP API.
// Each scenario runs by itself on a fresh copy of an app directory, with its own engine, port and time limit:
//
//   tsx scripts/perf/x100/run.ts --golden <dir> --appdir <template> --out <dir>
//       [--worktree <checkout>] [--scenario range:stills,still,…] [--limit 180] [--label name] [--check] [--list]
//
// `--golden` (golden.ts) names the project, the sequence and the benchmark ranges, and holds the pictures `--check`
// compares every finished export and still with. `--worktree` is the checkout whose engine is measured (default this
// one). Scenarios:
//   range:<name>  a 10 s H.264 + AAC export of a benchmark range: cold, warm (the same export again), edit (one subtitle
//                 changed)
//   export-24     the 24 middle frames of the first range, cold and warm
//   full          the whole sequence like a range: cold, warm, edit (one subtitle in the middle changed); long
//   still         one Program still in the middle of each of the first five ranges, one after another on one engine;
//                 then the same five again
//   mix           the whole sequence's sound as a WAV at −14 LUFS / −1 dBTP: cold, warm, edit (one clip 1 dB lower)
//   sound-check   Sound Check of the first minute; `sound-check-full`: of the whole sequence
//   frames        not a time: every feature frame of the reference as a Program still, for `--check`
//   derivatives   every derivative (poster, sprite, peaks, keyframes, proxy…) of the most used video, one kind at a time
// cold = nothing rendered or mixed before in this app directory, but the engine's own warm-up done (compositions bundled,
// render browser opened, by a still of another document). The system's file cache is not dropped. warm and edit run on
// what cold left. A run past `--limit` seconds is cancelled and reported as timed out, never as a time, and the runs
// that need its caches are skipped.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import type { EngineJob, ExportSettings } from '../../../packages/api/src/index.ts';
import { arg, codeOf, commitOf, flag, ROOT } from './cli.ts';
import { compareFrames } from './compare.ts';
import { BenchEngine, type JobOutcome, loadNow, type MachineUse, watchMachine } from './engine.ts';
import { type Doc, type DocClip, type DocSequence, type PickedRange, sequenceFrames } from './features.ts';
import { frameFile, type Manifest } from './manifest.ts';
import { warmUpEnvelope } from './micro.ts';

type Cache = 'cold' | 'warm' | 'edit';
type Envelope = { revision: number; document: Doc };
type Row = {
	scenario: string;
	cache: Cache;
	state: string;
	/** Set when the run was cancelled at the limit: there is no time to report. */
	timedOutAtSec?: number;
	error?: unknown;
	wallMs?: number;
	frames?: number;
	fps?: number;
	path?: string;
	pipeline?: unknown;
	timings?: unknown;
	/** Jobs the engine ran for it: count and summed run time by kind. */
	jobs?: Record<string, { n: number; ms: number }>;
	machine?: MachineUse;
	load?: string;
	warnings?: string[];
	check?: unknown;
	detail?: unknown;
	output?: string;
};
type Env = {
	engine: BenchEngine;
	envelope: Envelope;
	seq: DocSequence;
	record(row: Row): void;
	limitMs: number;
	golden: string;
	out: string;
	ranges: PickedRange[];
};

const clone = (e: Envelope): Envelope => structuredClone(e);

/** The clip of `kind` whose middle is nearest to the middle of the range. */
function clipNear(seq: DocSequence, kind: string, start: number, end: number): DocClip | undefined {
	const mid = (start + end) / 2;
	const off = (c: DocClip) => Math.abs(c.start + c.duration / 2 - mid);
	return Object.values(seq.clips)
		.filter((c) => c.kind === kind && c.start < end && c.start + c.duration > start)
		.sort((a, b) => off(a) - off(b) || (a.id < b.id ? -1 : 1))[0];
}

const jobMs = (j: EngineJob) =>
	j.startedAt && j.finishedAt ? Date.parse(j.finishedAt) - Date.parse(j.startedAt) : 0;

/** Runs one measured submission and records it. Returns the outcome when it succeeded. */
async function measure(
	env: Env,
	scenario: string,
	cache: Cache,
	submit: () => Promise<EngineJob>,
	after: (o: JobOutcome) => Promise<Partial<Row>> | Partial<Row> = () => ({}),
): Promise<JobOutcome | null> {
	const since = new Date().toISOString();
	const load = loadNow();
	const watch = watchMachine(env.engine.pid);
	const [o] = await env.engine.run(submit, env.limitMs);
	const machine = watch.stop();
	const r = (o!.job.result ?? {}) as {
		frames?: number;
		renderPath?: string;
		pipeline?: unknown;
		timings?: unknown;
		warnings?: { code: string; message: string }[];
	};
	const { jobs } = await env.engine.api<{ jobs: EngineJob[] }>(
		'GET',
		`/api/jobs?since=${encodeURIComponent(since)}`,
	);
	const byKind: Row['jobs'] = {};
	for (const j of jobs) {
		if (j.createdAt < since) continue;
		const k = (byKind[j.kind] ??= { n: 0, ms: 0 });
		k.n++;
		k.ms += jobMs(j);
	}
	const row: Row = { scenario, cache, state: o!.job.state, load, machine, jobs: byKind };
	if (o!.timedOut) row.timedOutAtSec = env.limitMs / 1000;
	else if (o!.job.state !== 'succeeded') row.error = o!.job.error;
	else {
		row.wallMs = Math.round(o!.wallMs);
		if (r.frames)
			Object.assign(row, { frames: r.frames, fps: Math.round((r.frames / o!.wallMs) * 1e5) / 100 });
		if (r.renderPath) row.path = r.renderPath;
		if (r.pipeline) row.pipeline = r.pipeline;
		if (r.timings) row.timings = r.timings;
		if (r.warnings?.length) row.warnings = [...new Set(r.warnings.map((w) => w.code))];
		Object.assign(row, await after(o!));
	}
	env.record(row);
	return o!.job.state === 'succeeded' && !o!.timedOut ? o! : null;
}

const pictureSettings = (seq: DocSequence, start: number, end: number, path: string): ExportSettings => ({
	sequenceId: seq.id,
	range: { type: 'custom', startFrame: start, endFrame: end },
	container: 'mp4',
	video: {
		codec: 'h264',
		width: seq.settings.width,
		height: seq.settings.height,
		frameRate: seq.settings.frameRate,
		scaling: 'fit',
		quality: { mode: 'crf', value: 18 },
		encoderSpeed: 'balanced',
	},
	audio: {
		codec: 'aac',
		sampleRate: 48000,
		channels: 2,
		bitrateKbps: 320,
		normalize: { targetLufs: -14, truePeakDb: -1 },
	},
	engine: 'auto',
	destination: { type: 'path', path, overwrite: true },
});

async function exportScenario(env: Env, name: string, start: number, end: number, caches: Cache[]) {
	const { engine, seq } = env;
	let ready = true;
	for (const cache of caches) {
		if (!ready) {
			env.record({ scenario: name, cache, state: 'skipped: the cold run did not finish' });
			continue;
		}
		const envelope = clone(env.envelope);
		if (cache === 'edit') {
			const clip = clipNear(seq, 'text', start, end);
			if (!clip) {
				env.record({ scenario: name, cache, state: 'skipped: no subtitle in the range' });
				continue;
			}
			const c = envelope.document.sequences[seq.id]!.clips[clip.id] as unknown as {
				content: { text: string };
			};
			c.content.text = `${c.content.text}!`;
		}
		const file = join(env.out, `${name.replace(':', '-')}-${cache}.mp4`);
		const ok = await measure(
			env,
			name,
			cache,
			() =>
				engine.api('POST', '/api/exports', {
					envelope,
					sequenceId: seq.id,
					settings: pictureSettings(seq, start, end, file),
				}),
			() => ({ output: file }),
		);
		if (cache === 'cold') ready = ok !== null;
	}
}

async function mixScenario(env: Env) {
	const { engine, seq } = env;
	let ready = true;
	for (const cache of ['cold', 'warm', 'edit'] as const) {
		if (!ready) {
			env.record({ scenario: 'mix', cache, state: 'skipped: the cold run did not finish' });
			continue;
		}
		const envelope = clone(env.envelope);
		if (cache === 'edit') {
			const clip = clipNear(seq, 'audio', 0, sequenceFrames(seq))!;
			const c = envelope.document.sequences[seq.id]!.clips[clip.id] as unknown as { gainDb: number };
			c.gainDb = (c.gainDb ?? 0) - 1;
		}
		const file = join(env.out, `mix-${cache}.wav`);
		const ok = await measure(
			env,
			'mix',
			cache,
			() =>
				engine.api('POST', '/api/exports', {
					envelope,
					sequenceId: seq.id,
					settings: {
						sequenceId: seq.id,
						range: { type: 'entire' },
						container: 'wav',
						audio: {
							codec: 'pcm',
							bitDepth: 24,
							sampleRate: 48000,
							channels: 2,
							normalize: { targetLufs: -14, truePeakDb: -1 },
						},
						engine: 'auto',
						destination: { type: 'path', path: file, overwrite: true },
					},
				}),
			(o) => ({
				output: file,
				detail: { audioLoudness: (o.job.result as { audioLoudness?: unknown }).audioLoudness },
			}),
		);
		if (cache === 'cold') ready = ok !== null;
	}
}

async function soundCheckScenario(env: Env, name: string, range?: { start: number; end: number }) {
	let ready = true;
	for (const cache of ['cold', 'warm'] as const) {
		if (!ready) {
			env.record({ scenario: name, cache, state: 'skipped: the cold run did not finish' });
			continue;
		}
		const ok = await measure(env, name, cache, () =>
			env.engine.api('POST', '/api/sound-design/check', {
				projectId: env.envelope.document.projectId,
				sequenceId: env.seq.id,
				target: { integratedLufs: -14, truePeakDb: -1 },
				...(range ? { range } : {}),
			}),
		);
		if (cache === 'cold') ready = ok !== null;
	}
}

async function stillScenario(env: Env) {
	for (const cache of ['cold', 'warm'] as const)
		for (const r of env.ranges.slice(0, 5)) {
			const frame = middleReference(r);
			await measure(
				env,
				`still:${r.name}`,
				cache,
				() =>
					env.engine.api('POST', '/api/stills', { envelope: env.envelope, sequenceId: env.seq.id, frame }),
				async (o) => {
					const dir = join(env.out, `stills-${cache}`);
					mkdirSync(dir, { recursive: true });
					writeFileSync(
						join(dir, frameFile(frame)),
						await env.engine.download(`/renders/${o.job.id}/output`),
					);
					return { frames: 1, output: dir };
				},
			);
		}
}

/** The reference's feature frames as this engine's stills, a few at once: how faithful its pictures are, not how fast. */
async function framesScenario(env: Env, frames: number[]) {
	const dir = join(env.out, 'frames');
	mkdirSync(dir, { recursive: true });
	const queue = [...frames];
	const failed: string[] = [];
	const paths: Record<string, number> = {};
	const worker = async () => {
		for (let frame = queue.shift(); frame !== undefined; frame = queue.shift()) {
			const [o] = await env.engine.run(
				() =>
					env.engine.api('POST', '/api/stills', { envelope: env.envelope, sequenceId: env.seq.id, frame }),
				env.limitMs,
			);
			if (o!.job.state !== 'succeeded') {
				failed.push(`${frame}: ${o!.timedOut ? 'timed out' : JSON.stringify(o!.job.error)}`);
				continue;
			}
			const path = (o!.job.result as { renderPath: string }).renderPath;
			paths[path] = (paths[path] ?? 0) + 1;
			writeFileSync(join(dir, frameFile(frame)), await env.engine.download(`/renders/${o!.job.id}/output`));
		}
	};
	await Promise.all(Array.from({ length: 6 }, worker));
	env.record({
		scenario: 'frames',
		cache: 'cold',
		state: failed.length ? `${failed.length} of ${frames.length} failed` : 'rendered',
		detail: { paths },
		output: dir,
		...(failed.length ? { error: failed } : {}),
	});
}

/** The reference frame nearest the middle of a range (golden.ts writes ten per range). */
const middleReference = (r: PickedRange) => r.start + Math.floor((5.5 * (r.end - r.start)) / 10);

async function derivativesScenario(env: Env) {
	const uses = new Map<string, number>();
	const doc = env.envelope.document as unknown as {
		media: Record<string, { locators: { type: string; key?: string }[] }>;
	};
	for (const c of Object.values(env.seq.clips))
		if (c.kind === 'video') {
			const id = (c as unknown as { mediaId: string }).mediaId;
			uses.set(id, (uses.get(id) ?? 0) + 1);
		}
	const media = [...uses].sort((a, b) => b[1] - a[1])[0]?.[0];
	const key = media && doc.media[media]?.locators.find((l) => l.key)?.key;
	if (!key) throw new Error('No video in the sequence');
	for (const kind of ['poster', 'keyframes', 'peaks', 'sprite', 'proxy-720'])
		await measure(env, `derivatives:${kind}`, 'cold', async () => {
			const { jobs } = await env.engine.api<{ jobs: EngineJob[] }>('POST', `/api/media/${key}/derivatives`, {
				kinds: [kind],
			});
			const job = jobs[0];
			if (!job) throw new Error(`${kind}: no job (already there?)`);
			return job;
		});
}

const secs = (ms?: number) => (ms === undefined ? '' : (ms / 1000).toFixed(ms < 10_000 ? 2 : 1));
export function table(rows: readonly Row[]): string {
	const head = [
		'scenario',
		'cache',
		'wall s',
		'frames',
		'f/s',
		'path',
		'phases (s)',
		'jobs (n, summed s)',
		'RSS GB',
		'cores',
		'GPU / enc / dec mean %',
	];
	const lines = rows.map((r) => {
		const phases = Object.entries((r.timings as { phases?: Record<string, { ms: number }> })?.phases ?? {})
			.filter(([, p]) => p.ms >= 50)
			.map(([k, p]) => `${k} ${secs(p.ms)}`)
			.join(', ');
		const jobs = Object.entries(r.jobs ?? {})
			.map(([k, v]) => `${k} ${v.n}: ${secs(v.ms)}`)
			.join(', ');
		const g = r.machine?.gpu;
		const wall = r.timedOutAtSec
			? `**timed out at ${r.timedOutAtSec} s**`
			: r.wallMs === undefined
				? r.state
				: secs(r.wallMs);
		return [
			r.scenario,
			r.cache,
			wall,
			r.frames ?? '',
			r.fps ?? '',
			r.path ?? '',
			phases,
			jobs,
			r.machine ? (r.machine.peakRssMB / 1024).toFixed(1) : '',
			r.machine?.cpuCores ?? '',
			g ? `${g.util[0]} / ${g.nvenc[0]} / ${g.nvdec[0]}` : '',
		];
	});
	return [head, head.map(() => '---'), ...lines].map((l) => `| ${l.join(' | ')} |`).join('\n');
}

async function main() {
	const golden = arg('golden');
	const template = arg('appdir');
	if (!golden || !template) throw new Error('Usage: run.ts --golden <dir> --appdir <template> --out <dir>');
	const manifest = JSON.parse(readFileSync(join(golden, 'manifest.json'), 'utf8')) as Manifest;
	const ranges = JSON.parse(readFileSync(join(golden, 'ranges.json'), 'utf8')) as PickedRange[];
	const names = [
		...ranges.map((r) => `range:${r.name}`),
		'export-24',
		'full',
		'still',
		'frames',
		'mix',
		'sound-check',
		'sound-check-full',
		'derivatives',
	];
	if (flag('list')) return console.log(names.join('\n'));
	const wanted =
		arg('scenario')?.split(',') ?? names.filter((n) => !['full', 'sound-check-full', 'frames'].includes(n));
	const unknown = wanted.filter((n) => !names.includes(n));
	if (unknown.length)
		throw new Error(`Unknown scenario ${unknown.join(', ')}; there are: ${names.join(', ')}`);
	const worktree = resolve(arg('worktree') ?? ROOT);
	const label =
		arg('label') ?? `${codeOf(worktree)}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`;
	const out = resolve(arg('out') ?? join(ROOT, 'test-results/performance/x100'), label);
	mkdirSync(out, { recursive: true });
	const limitMs = Number(arg('limit') ?? 180) * 1000;
	const rows: Row[] = [];
	const report = {
		label,
		at: new Date().toISOString(),
		commit: commitOf(worktree),
		code: codeOf(worktree),
		machine: {
			cpu: cpus()[0]?.model,
			cores: cpus().length,
			memoryGB: Math.round(totalmem() / 1024 ** 3),
			node: process.version,
		},
		limitSec: limitMs / 1000,
		sequenceId: manifest.sequenceId,
		ranges,
		rows,
	};
	const save = () => {
		writeFileSync(join(out, 'report.json'), `${JSON.stringify(report, null, '\t')}\n`);
		writeFileSync(join(out, 'report.md'), `${table(rows)}\n`);
	};
	const appdir = join(tmpAppdirs(), `x100-${process.pid}`);
	for (const name of wanted) {
		const engine = await BenchEngine.start({ worktree, template, appdir, log: join(out, 'engine.log') });
		try {
			const { envelope } = await engine.api<{ envelope: Envelope }>(
				'GET',
				`/api/projects/${manifest.projectId}`,
			);
			const seq = envelope.document.sequences[manifest.sequenceId]!;
			const warm = warmUpEnvelope();
			const [w] = await engine.run(
				() =>
					engine.api('POST', '/api/stills', {
						envelope: warm.envelope,
						sequenceId: warm.sequenceId,
						frame: 0,
						alpha: true,
					}),
				300_000,
			);
			if (w!.job.state !== 'succeeded') throw new Error(`warm-up: ${JSON.stringify(w!.job.error)}`);
			const env: Env = {
				engine,
				envelope,
				seq,
				limitMs,
				golden,
				out,
				ranges,
				record(row) {
					rows.push(row);
					save();
					console.log(
						`${row.scenario} ${row.cache}: ${row.timedOutAtSec ? `timed out at ${row.timedOutAtSec} s` : row.wallMs === undefined ? `${row.state} ${JSON.stringify(row.error ?? '').slice(0, 400)}` : `${secs(row.wallMs)} s${row.fps ? `, ${row.fps} f/s` : ''}${row.path ? `, ${row.path}` : ''}`}`,
					);
				},
			};
			const range = ranges.find((r) => `range:${r.name}` === name);
			if (range) await exportScenario(env, name, range.start, range.end, ['cold', 'warm', 'edit']);
			else if (name === 'full')
				await exportScenario(env, name, 0, sequenceFrames(seq), ['cold', 'warm', 'edit']);
			else if (name === 'export-24') {
				const start = middleReference(ranges[0]!) - 12;
				await exportScenario(env, name, start, start + 24, ['cold', 'warm']);
			} else if (name === 'still') await stillScenario(env);
			else if (name === 'frames')
				await framesScenario(
					env,
					manifest.frames.filter((f) => f.file.startsWith('frames/')).map((f) => f.frame),
				);
			else if (name === 'mix') await mixScenario(env);
			else if (name === 'sound-check') {
				const { num, den } = seq.settings.frameRate;
				const end = Math.min(sequenceFrames(seq), Math.round((60 * num) / den));
				await soundCheckScenario(env, name, { start: 0, end });
			} else if (name === 'sound-check-full') await soundCheckScenario(env, name);
			else await derivativesScenario(env);
		} catch (e) {
			rows.push({ scenario: name, cache: 'cold', state: 'error', error: String(e) });
			save();
			console.error(`${name}: ${(e as Error).stack}`);
			process.exitCode = 1;
		} finally {
			await engine.stop();
			rmSync(appdir, { recursive: true, force: true });
		}
	}
	if (flag('check')) await check(rows, golden, ranges, out, save);
	console.log(`\n${table(rows)}\n\n${join(out, 'report.json')}`);
}

/** Compares what the runs wrote with the references: exports by the range's frames, stills by theirs, the mix never
 *  (the reference is the mix before normalisation). An edited picture is not the reference's. */
async function check(
	rows: Row[],
	golden: string,
	ranges: readonly PickedRange[],
	out: string,
	save: () => void,
) {
	for (const row of rows) {
		if (!row.output || row.cache === 'edit' || row.scenario === 'mix') continue;
		const range =
			ranges.find((r) => `range:${r.name}` === row.scenario) ??
			(row.scenario === 'export-24' ? { ...ranges[0]!, start: middleReference(ranges[0]!) - 12 } : null);
		const still = ranges.find((r) => `still:${r.name}` === row.scenario);
		const all = row.scenario === 'frames' || row.scenario === 'full';
		if (!range && !still && !all) continue;
		const name = row.scenario.replace(':', '-');
		const sheet = join(out, `worst-${name}-${row.cache}.png`);
		// What the code the references come from gave for the same scenario: an encoded frame, or a layer drawn by another
		// path, is not within the parity limits there either. Such a frame passes while it is no worse.
		const known = join(golden, 'known', `${still ? 'range-frames' : name}.json`);
		const r = await compareFrames({
			ref: join(golden, all ? 'frames' : 'range-frames'),
			cand: still ? join(row.output, frameFile(middleReference(still))) : row.output,
			candStart: still ? middleReference(still) : (range?.start ?? 0),
			profile: 'parity',
			worst: 10,
			partial: !all,
			sheet,
			...(existsSync(known) ? { baseline: known } : {}),
		});
		writeFileSync(join(out, `compare-${name}-${row.cache}.json`), JSON.stringify(r));
		const min = Math.min(...r.rows.map((x) => x.m.ssim));
		if (!r.pass) process.exitCode = 1;
		const alreadyKnown = r.rows.filter((x) => x.known).length;
		row.check = {
			pass: r.pass,
			compared: r.compared,
			minSsim: min,
			known: alreadyKnown,
			failures: r.rows
				.filter((x) => x.failures.length && !x.known)
				.map((x) => `${x.frame}: ${x.failures.join('; ')}`),
		};
		save();
		console.log(
			`check ${row.scenario} ${row.cache}: ${r.pass ? 'PASS' : 'FAIL'}, ${r.compared} frames (${alreadyKnown} no worse than known), SSIM ≥ ${min.toFixed(4)}`,
		);
	}
}

/** App directories of the runs: large, so not on a small /tmp when `X100_TMP` names another place. */
const tmpAppdirs = () => process.env.X100_TMP ?? tmpdir();

main().then(
	() => process.exit(process.exitCode ?? 0),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
