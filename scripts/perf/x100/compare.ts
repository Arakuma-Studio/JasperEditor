// Compares pictures or sound with a reference (scripts/perf/x100). One command, exit status 0 = pass, 1 = fail:
//
//   tsx scripts/perf/x100/compare.ts --ref <x> --cand <y> [--profile parity|exact] [--out <dir>] [--worst 12]
//
// <x> and <y> are both sound files (.wav .flac .m4a .aac), or each one a folder of f000123.png named by sequence frame
// (what golden.ts and run.ts write; `<golden dir>/frames`) or a video. A video's first frame is sequence frame
// `--ref-start` / `--cand-start` (default 0); `--every N` compares every Nth frame. Frames both sides have are compared;
// frames of a reference folder the candidate lacks fail the comparison unless `--partial`.
// `--baseline <compare.json>` (an earlier comparison with the same reference): a frame outside the limits there still
// passes when it is no worse now; it is reported as `known`.
// Writes <out>/compare.json and <out>/worst.png (reference | candidate | difference × 8, the worst frames first).
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { drawText } from '../../../apps/mcp/src/pixel-font.ts';
import { downscale } from '../../../apps/mcp/src/still-sheet.ts';
import {
	diffImage,
	encodePng,
	ffmpegPath,
	flatten,
	measureLoudness,
	type Rgba8,
	rgba8,
} from '../../../packages/testkit/src/index.ts';
import { arg, flag } from './cli.ts';
import { comparePictures, compareSound, type PictureMetrics } from './metrics.ts';

/**
 * Pass limits, all of them the repository's own:
 * - SSIM ≥ 0.98 (FX-040: subtitle-parity, native-animated, trim-paths-export, title-look-export tests);
 * - ≥ 99 % of channel values within 3 levels (title-look-export: hybrid against the Program still);
 * - mean difference < 1.5 and < 0.3 % of values more than 24 levels apart (trim-paths-export: hybrid against Remotion).
 *   The last one catches a missing or misplaced subtitle, which moves a whole frame's SSIM by less than 0.02.
 * - sound: worst sample difference < 1e-4 (audio-preview-mix-oracle), loudness and true peak within 0.1 dB, no delay.
 *   Encoded sound (`--profile delivered`): residual below −50 dB (playback-audio), the same loudness limits.
 */
export const LIMITS = { ssim: 0.98, within3: 0.99, mean: 1.5, over24: 0.003 } as const;
export const SOUND_LIMITS = { peakError: 1e-4, deliveredResidualDb: -50, loudnessDb: 0.1, lag: 0 } as const;

export function pictureFailures(m: PictureMetrics, profile: string): string[] {
	if (profile === 'exact') return m.max > 0 ? [`differs by up to ${m.max}`] : [];
	const out: string[] = [];
	if (!(m.ssim >= LIMITS.ssim)) out.push(`SSIM ${m.ssim.toFixed(4)} < ${LIMITS.ssim}`);
	if (!(m.within3 >= LIMITS.within3)) out.push(`within 3/255 ${m.within3.toFixed(4)} < ${LIMITS.within3}`);
	if (!(m.mean < LIMITS.mean)) out.push(`mean ${m.mean.toFixed(2)} ≥ ${LIMITS.mean}`);
	if (!(m.over24 < LIMITS.over24)) out.push(`over 24/255 ${m.over24.toFixed(4)} ≥ ${LIMITS.over24}`);
	return out;
}

/** Whether a frame is as close to the reference as it was in an earlier comparison (rounding and one glyph edge aside). */
export const noWorse = (m: PictureMetrics, was: PictureMetrics): boolean =>
	m.ssim >= was.ssim - 0.0005 &&
	m.worstTile.ssim >= was.worstTile.ssim - 0.01 &&
	m.within3 >= was.within3 - 0.002 &&
	m.mean <= was.mean * 1.05 + 0.02 &&
	m.over24 <= was.over24 * 1.05 + 0.0002;

const SOUND = new Set(['.wav', '.flac', '.m4a', '.aac', '.opus']);

const ffmpeg = (): string => {
	const ff = ffmpegPath();
	if (!ff) throw new Error('ffmpeg is not installed');
	return ff;
};

type FrameSource = {
	frames: number[];
	read(frames: number[]): AsyncGenerator<{ frame: number; img: Rgba8 }>;
};

function folder(dir: string): FrameSource {
	const files = new Map<number, string>();
	for (const f of readdirSync(dir)) {
		const m = /^f(\d+)\.png$/.exec(f);
		if (m) files.set(Number(m[1]), join(dir, f));
	}
	return {
		frames: [...files.keys()].sort((a, b) => a - b),
		async *read(frames) {
			for (const frame of frames) yield { frame, img: await readPng(files.get(frame)!) };
		},
	};
}

/** A PNG's pixels over black. Decoded by ffmpeg: the repository's own decoder takes a second for a 1080p frame. */
async function readPng(file: string): Promise<Rgba8> {
	const png = readFileSync(file);
	const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
	const child = spawn(ffmpeg(), ['-v', 'error', '-i', file, '-pix_fmt', 'rgba', '-f', 'rawvideo', '-'], {
		stdio: ['ignore', 'pipe', 'inherit'],
	});
	const chunks: Buffer[] = [];
	for await (const c of child.stdout) chunks.push(c as Buffer);
	const img = rgba8(width, height, new Uint8Array(Buffer.concat(chunks)));
	for (let i = 3; i < img.data.length; i += 4) if (img.data[i] !== 255) return flatten(img);
	return img;
}

function video(file: string, start: number): FrameSource {
	const ff = ffmpeg();
	const probe = spawnSync(
		ff.replace(/ffmpeg([^/]*)$/, 'ffprobe$1'),
		// biome-ignore format: one argument list
		['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=width,height,nb_read_packets', '-of', 'json', file],
		{ encoding: 'utf8' },
	);
	const s = JSON.parse(probe.stdout).streams?.[0] as {
		width: number;
		height: number;
		nb_read_packets: string;
	};
	if (!s) throw new Error(`${file}: no picture`);
	const count = Number(s.nb_read_packets);
	return {
		frames: Array.from({ length: count }, (_, i) => start + i),
		async *read(frames) {
			const wanted = new Set(frames.map((f) => f - start));
			const child = spawn(
				ff,
				// biome-ignore format: one argument list
				['-v', 'error', '-i', file, '-map', '0:v:0', '-vf', 'scale=in_color_matrix=bt709:flags=accurate_rnd+full_chroma_int+full_chroma_inp,format=rgba', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'],
				{ stdio: ['ignore', 'pipe', 'inherit'] },
			);
			const bytes = s.width * s.height * 4;
			let buf = Buffer.alloc(bytes);
			let filled = 0;
			let n = 0;
			for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
				let off = 0;
				while (off < chunk.length) {
					const take = Math.min(bytes - filled, chunk.length - off);
					chunk.copy(buf, filled, off, off + take);
					filled += take;
					off += take;
					if (filled === bytes) {
						if (wanted.has(n)) {
							yield {
								frame: n + start,
								img: rgba8(s.width, s.height, new Uint8Array(buf.buffer, buf.byteOffset, bytes)),
							};
							buf = Buffer.alloc(bytes);
						}
						filled = 0;
						n++;
					}
				}
			}
		},
	};
}

const source = (path: string, start: number): FrameSource =>
	statSync(path).isDirectory() ? folder(path) : video(path, start);

/** `img` at most `width` wide (box filter). */
function shrink(img: Rgba8, width: number): Rgba8 {
	return img.width <= width ? img : downscale(img, width);
}
function paste(to: Rgba8, img: Rgba8, x: number, y: number) {
	for (let r = 0; r < img.height && y + r < to.height; r++)
		to.data.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), ((y + r) * to.width + x) * 4);
}

type Row = { frame: number; m: PictureMetrics; failures: string[]; known?: true };
/** Worst first: by how far the frame is past its limits, then by its worst tile. */
const badness = (r: Row) =>
	r.failures.length * 10 + r.m.over24 * 100 + (1 - r.m.ssim) * 20 + (1 - r.m.worstTile.ssim);

export async function compareFrames(opts: {
	ref: string;
	cand: string;
	refStart?: number;
	candStart?: number;
	every?: number;
	profile: string;
	worst: number;
	partial?: boolean;
	sheet?: string;
	baseline?: string;
}) {
	const was = new Map<number, PictureMetrics>(
		opts.baseline
			? (JSON.parse(readFileSync(opts.baseline, 'utf8')).rows as Row[]).map((r) => [r.frame, r.m])
			: [],
	);
	const a = source(opts.ref, opts.refStart ?? 0);
	const b = source(opts.cand, opts.candStart ?? 0);
	const has = new Set(b.frames);
	const common = a.frames.filter((f) => has.has(f)).filter((_, i) => i % (opts.every ?? 1) === 0);
	const missing =
		statSync(opts.ref).isDirectory() && !opts.partial ? a.frames.filter((f) => !has.has(f)) : [];
	const rows: Row[] = [];
	const kept: { row: Row; cells: Rgba8[] }[] = [];
	const other = b.read(common);
	for await (const { frame, img } of a.read(common)) {
		const next = await other.next();
		if (next.done || next.value.frame !== frame) throw new Error(`frame ${frame} is not in the candidate`);
		const cand = next.value.img;
		if (cand.width !== img.width || cand.height !== img.height)
			throw new Error(`frame ${frame}: ${cand.width}×${cand.height}, reference ${img.width}×${img.height}`);
		const m = comparePictures(img, cand);
		const row: Row = { frame, m, failures: pictureFailures(m, opts.profile) };
		const before = was.get(frame);
		if (row.failures.length && before && noWorse(m, before)) row.known = true;
		rows.push(row);
		if (opts.sheet && m.max > 0) {
			kept.push({ row, cells: [img, cand, diffImage(img, cand)].map((i) => shrink(i, 640)) });
			kept.sort((x, y) => badness(y.row) - badness(x.row));
			kept.length = Math.min(kept.length, opts.worst);
		}
	}
	if (opts.sheet && kept.length) {
		const [w, h] = [kept[0]!.cells[0]!.width, kept[0]!.cells[0]!.height];
		const LABEL = 22;
		const sheet = rgba8(w * 3 + 8, kept.length * (h + LABEL));
		for (let i = 3; i < sheet.data.length; i += 4) sheet.data[i] = 255;
		for (const [i, { row, cells }] of kept.entries()) {
			const y = i * (h + LABEL);
			const t = row.m.worstTile;
			const text = `frame ${row.frame}  SSIM ${row.m.ssim.toFixed(4)}  PSNR ${row.m.psnr.toFixed(1)}  max ${row.m.max}  mean ${row.m.mean.toFixed(2)}  worst tile ${t.ssim.toFixed(2)} at ${t.x},${t.y}  ${row.failures.length ? 'FAIL' : 'ok'}`;
			drawText(sheet, text, 4, y + 4, row.failures.length ? [255, 120, 120] : [160, 230, 160], 2);
			for (const [c, img] of cells.entries()) paste(sheet, img, c * (w + 4), y + LABEL);
		}
		writeFileSync(opts.sheet, encodePng(sheet));
	}
	const failed = rows.filter((r) => r.failures.length && !r.known);
	return {
		pass: failed.length === 0 && missing.length === 0 && rows.length > 0,
		compared: rows.length,
		missing,
		rows,
	};
}

function decodeSound(file: string): Float32Array {
	const r = spawnSync(
		ffmpeg(),
		['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '2', '-ar', '48000', '-f', 'f32le', '-'],
		{
			maxBuffer: 4 * 1024 ** 3,
		},
	);
	if (r.status !== 0) throw new Error(`${file}: ${r.stderr}`);
	return new Float32Array(
		r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + r.stdout.byteLength),
	);
}

export function compareSoundFiles(ref: string, cand: string, profile: string) {
	const m = compareSound(decodeSound(ref), decodeSound(cand), 2, 48000);
	const [la, lb] = [measureLoudness(ref), measureLoudness(cand)];
	const failures: string[] = [];
	const lag = Math.max(0, ...m.lag.map((l) => Math.abs(l.samples)));
	if (lag > SOUND_LIMITS.lag) failures.push(`off by ${m.lag.map((l) => l.samples).join(' / ')} samples`);
	if (profile === 'delivered') {
		if (!(m.residualDb < SOUND_LIMITS.deliveredResidualDb))
			failures.push(`residual ${m.residualDb.toFixed(1)} dB`);
	} else {
		if (m.samples.ref !== m.samples.cand)
			failures.push(`${m.samples.cand} samples, reference ${m.samples.ref}`);
		if (!(m.peakError < (profile === 'exact' ? 1e-9 : SOUND_LIMITS.peakError)))
			failures.push(`peak error ${m.peakError.toExponential(2)}`);
	}
	const apart = (x: number | null, y: number | null) => (x === y ? 0 : Math.abs((x ?? -99) - (y ?? -99)));
	if (apart(la.integrated, lb.integrated) > SOUND_LIMITS.loudnessDb + 1e-9)
		failures.push(`loudness ${lb.integrated} LUFS, reference ${la.integrated}`);
	if (apart(la.truePeak, lb.truePeak) > SOUND_LIMITS.loudnessDb + 1e-9)
		failures.push(`true peak ${lb.truePeak} dBTP, reference ${la.truePeak}`);
	return {
		pass: failures.length === 0,
		failures,
		...m,
		loudness: {
			ref: { lufs: la.integrated, truePeak: la.truePeak, lra: la.lra },
			cand: { lufs: lb.integrated, truePeak: lb.truePeak, lra: lb.lra },
		},
	};
}

async function main() {
	const [ref, cand] = [arg('ref'), arg('cand')];
	if (!ref || !cand)
		throw new Error('Usage: compare.ts --ref <file|folder> --cand <file|folder> [--out <dir>]');
	const profile = arg('profile') ?? 'parity';
	if (!['parity', 'exact', 'delivered'].includes(profile)) throw new Error(`Unknown profile ${profile}`);
	const out = arg('out');
	if (out) mkdirSync(out, { recursive: true });
	const save = (r: unknown) =>
		out &&
		writeFileSync(
			join(out, 'compare.json'),
			`${JSON.stringify(r, (_, v) => (v === Number.POSITIVE_INFINITY ? 'inf' : v === Number.NEGATIVE_INFINITY ? '-inf' : v), '\t')}\n`,
		);
	if (SOUND.has(extname(ref).toLowerCase())) {
		const r = compareSoundFiles(ref, cand, profile);
		save(r);
		console.log(
			`lag ${r.lag.map((l) => l.samples).join('/')} samples, peak error ${r.peakError.toExponential(2)}, RMS error ${r.rmsError.toExponential(2)} (${r.residualDb.toFixed(1)} dB), gain ${r.gainDb.toFixed(3)} dB; ` +
				`${r.loudness.ref.lufs} → ${r.loudness.cand.lufs} LUFS, ${r.loudness.ref.truePeak} → ${r.loudness.cand.truePeak} dBTP`,
		);
		console.log(r.pass ? 'PASS' : `FAIL ${r.failures.join('; ')}`);
		return r.pass;
	}
	const r = await compareFrames({
		ref,
		cand,
		refStart: Number(arg('ref-start') ?? 0),
		candStart: Number(arg('cand-start') ?? 0),
		every: Number(arg('every') ?? 1),
		profile,
		worst: Number(arg('worst') ?? 12),
		partial: flag('partial'),
		baseline: arg('baseline'),
		...(out ? { sheet: join(out, 'worst.png') } : {}),
	});
	save({ profile, limits: LIMITS, ref, cand, ...r });
	for (const { frame, m, failures, known } of r.rows)
		console.log(
			`${known ? 'known' : failures.length ? 'FAIL ' : 'ok   '} ${String(frame).padStart(6)}  SSIM ${m.ssim.toFixed(4)}  tile ${m.worstTile.ssim.toFixed(2)}  PSNR ${m.psnr.toFixed(1).padStart(5)}  max ${String(m.max).padStart(3)}  mean ${m.mean.toFixed(3)}  ≤3 ${m.within3.toFixed(4)}  >24 ${m.over24.toFixed(5)}${failures.length ? `  ${failures.join('; ')}` : ''}`,
		);
	const failed = r.rows.filter((x) => x.failures.length && !x.known).length;
	const known = r.rows.filter((x) => x.known).length;
	if (r.missing.length)
		console.log(`${r.missing.length} reference frames are missing: ${r.missing.slice(0, 20).join(', ')}`);
	console.log(
		`${r.pass ? 'PASS' : 'FAIL'} ${r.compared - failed} of ${r.compared} frames within the ${profile} limits${known ? ` (${known} of them only no worse than the baseline)` : ''}`,
	);
	return r.pass;
}

if (process.argv[1]?.endsWith('compare.ts'))
	main().then(
		(ok) => process.exit(ok ? 0 : 1),
		(e) => {
			console.error(e);
			process.exit(2);
		},
	);
