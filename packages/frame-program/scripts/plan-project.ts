// Plans frames of a project file and reports what they cost:
//   tsx packages/frame-program/scripts/plan-project.ts <project.jasper> <sequenceId>
//       [--every N] [--from A] [--to B] [--scale S] [--labels] [--write out.bin] [--workers N]
// Text and other baked pictures are placeholders of the clip's own box: the plan is real, their pixels are not made.
// `--workers`: every worker loads the project and plans an equal part of the frames; only the total rate is reported.
import { closeSync, openSync, readFileSync, writeSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import {
	buildRenderSnapshot,
	loadProject,
	type MediaAsset,
	type MediaHandle,
	mediaDecodeHints,
	mediaDisplaySize,
	textContentPad,
} from '@jasper/project';
import { assumedVideoColor, type BakePlanner, prepareRange, type VideoFacts } from '../src/index.ts';
import { RangeWriter } from '../src/transport.ts';

const [file, seq, ...rest] = process.argv.slice(2);
if (!file || !seq) throw new Error('plan-project.ts <project.jasper> <sequenceId> [options]');
const text = (k: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : undefined);
const opt = (k: string) => (text(k) === undefined ? undefined : Number(text(k)));

const t0 = performance.now();
const { document } = loadProject(JSON.parse(readFileSync(file, 'utf8')));
const handle = (a: MediaAsset): MediaHandle => {
	const size = mediaDisplaySize(a);
	return {
		url: `x:${a.id}`,
		proxyUrl: null,
		kind: a.kind,
		width: size?.width ?? null,
		height: size?.height ?? null,
		durationFlicks: null,
		hasAudio: false,
		rotation: 0,
		...mediaDecodeHints(a.probe, 'render'),
	};
};
const doc = buildRenderSnapshot(document, seq, { resolveMedia: handle, resolveFont: () => null });
const t1 = performance.now();

const placeholders: BakePlanner = {
	picture(clip) {
		const s = clip.source;
		const p = 'text' in s ? Math.ceil(textContentPad(s.text)) : 0;
		const { width, height } = clip.intrinsicBox;
		const moves =
			'text' in s ? !!(s.animation?.in || s.animation?.out || s.animators?.length) : !('shape' in s);
		return {
			producer: 'text' in s ? 'text' : 'html',
			payload: s,
			rect: [-p, -p, Math.ceil(width) + 2 * p, Math.ceil(height) + 2 * p],
			animated: moves,
		};
	},
	key: (() => {
		const ids = new Map<unknown, number>();
		return (r) => {
			if (!ids.has(r.payload)) ids.set(r.payload, ids.size);
			return `${ids.get(r.payload)}:${r.scale}:${r.frames?.[0]?.local ?? ''}`;
		};
	})(),
};
const facts = (id: string): VideoFacts | null => {
	const a = document.media[id as keyof typeof document.media] as MediaAsset | undefined;
	const v = a?.probe.streams.find((x) => x.type === 'video');
	if (v?.type !== 'video' || !v.frameRate) return null;
	return { rate: v.frameRate, frames: null, color: assumedVideoColor(v.height) };
};
const start = opt('--from') ?? doc.range.start;
const end = opt('--to') ?? doc.range.end;
const every = opt('--every') ?? 1;
const workers = opt('--workers') ?? 0;
if (workers > 0) {
	await inParallel(workers);
	process.exit();
}
const range = prepareRange(doc, { scale: opt('--scale') ?? 1, start, end, facts, bakes: placeholders });
const t2 = performance.now();
if (!isMainThread) {
	// The parts start together, once every worker has loaded the project.
	parentPort!.once('message', () => {
		const t = performance.now();
		const w = new RangeWriter(range.tables);
		let n = 0;
		for (let f = start; f < end; f += every, n++) w.frame(range.frame(f));
		parentPort!.postMessage({ n, ms: performance.now() - t });
		parentPort!.close();
	});
	parentPort!.postMessage('ready');
} else report();

async function inParallel(count: number) {
	const from = (i: number) => start + Math.round(((end - start) * i) / count);
	const all = Array.from({ length: count }, (_, i) => {
		const own = rest.filter(
			(_, k) => !['--workers', '--from', '--to'].some((o) => [k, k - 1].includes(rest.indexOf(o))),
		);
		return new Worker(new URL(import.meta.url), {
			argv: [file!, seq!, ...own, '--from', String(from(i)), '--to', String(from(i + 1))],
		});
	});
	const next = <T>(w: Worker) =>
		new Promise<T>((done, fail) => {
			w.once('message', done);
			w.once('error', fail);
		});
	await Promise.all(all.map((w) => next(w)));
	const t = performance.now();
	const parts = await Promise.all(
		all.map((w) => {
			const part = next<{ n: number; ms: number }>(w);
			w.postMessage('go');
			return part;
		}),
	);
	const wall = performance.now() - t;
	const n = parts.reduce((s, p) => s + p.n, 0);
	console.log(
		`${n} frames on ${count} workers in ${wall.toFixed(0)} ms: ${((n / wall) * 1000).toFixed(0)} frames/s; a worker took ${parts.map((p) => p.ms.toFixed(0)).join(', ')} ms`,
	);
}

function report() {
	console.log(
		`load + snapshot ${(t1 - t0).toFixed(0)} ms, prepare ${(t2 - t1).toFixed(1)} ms, frames ${start}…${end}`,
	);

	const out = text('--write');
	const fd = out ? openSync(out, 'w') : null;
	const writer = new RangeWriter(range.tables);
	if (fd !== null) writeSync(fd, writer.head(range.header));
	const ms: number[] = [];
	const passes: number[] = [];
	const mpx: number[] = [];
	const fresh: number[] = [];
	let before = new Set<number>();
	const why = new Map<string, number>();
	const labels = new Map<string, { n: number; mpx: number }>();
	let same = 0;
	let bytes = 0;
	let write = 0;
	for (let n = start; n < end; n += every) {
		const a = performance.now();
		const f = range.frame(n);
		const b = performance.now();
		ms.push(b - a);
		const chunks = writer.frame(f);
		write += performance.now() - b;
		for (const c of chunks) {
			bytes += c.length;
			if (fd !== null) writeSync(fd, c);
		}
		if (f.same) same++;
		passes.push(f.passes.length);
		mpx.push(f.passes.reduce((s, p) => s + (p.region[2] * p.region[3]) / 1e6, 0));
		if (every === 1 && !f.same) {
			// What an executor that keeps the last frame's results draws.
			const need = f.passes.map(() => false);
			let sum = 0;
			if (f.output >= 0) need[f.output] = true;
			for (let i = need.length - 1; i >= 0; i--) {
				const p = f.passes[i]!;
				if (!need[i] || before.has(p.key)) continue;
				sum += (p.region[2] * p.region[3]) / 1e6;
				for (const r of [...p.inputs, p.base]) if (r >= 0) need[r] = true;
			}
			fresh.push(sum);
			before = new Set(f.passes.map((p) => p.key));
		}
		for (const r of f.unsupported)
			why.set(`${r.feature}: ${r.detail}`, (why.get(`${r.feature}: ${r.detail}`) ?? 0) + 1);
		if (rest.includes('--labels'))
			for (const p of f.passes) {
				const s = range.tables.shapes[p.shape]!;
				const id = s.label.replace(/^\w+_[0-9A-Z]+/, '*').replace(/fx_[0-9A-Z]+/, 'fx');

				const key = `${id} p${s.program}`;
				const l = labels.get(key) ?? { n: 0, mpx: 0 };
				l.n++;
				l.mpx += (p.region[2] * p.region[3]) / 1e6;
				labels.set(key, l);
			}
	}
	if (fd !== null) {
		writeSync(fd, writer.end());
		closeSync(fd);
	}
	const show = (name: string, a: number[], d = 2) => {
		const s = [...a].sort((x, y) => x - y);
		const q = (k: number) => s[Math.min(s.length - 1, Math.floor(k * s.length))]!.toFixed(d);
		const mean = a.reduce((x, y) => x + y, 0) / a.length;
		console.log(
			`${name}: mean ${mean.toFixed(d + 1)}, median ${q(0.5)}, p95 ${q(0.95)}, p99 ${q(0.99)}, max ${q(1)}`,
		);
	};
	console.log(`${ms.length} frames (every ${every}), ${same} repeat the one before`);
	show('plan ms', ms, 3);
	show('passes', passes, 0);
	show('Mpx shaded', mpx, 1);
	if (fresh.length) show('Mpx new since the frame before', fresh, 1);
	const t = range.tables;
	console.log(
		`programs ${t.programs.length}, shapes ${t.shapes.length}, sources ${t.sources.length}, bakes ${t.bakes.length}; stream ${(bytes / ms.length / 1024).toFixed(1)} KiB per frame, ${(write / ms.length).toFixed(3)} ms to write`,
	);
	if (why.size) console.log('refused', Object.fromEntries(why));
	for (const [k, v] of [...labels].sort((a, b) => b[1].mpx - a[1].mpx).slice(0, 40))
		console.log(`${(v.mpx / ms.length).toFixed(2).padStart(7)} Mpx/frame ${String(v.n).padStart(6)} ×  ${k}`);
}
