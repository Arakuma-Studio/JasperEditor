// ffmpeg/ffprobe: binary resolution (ARCHITECTURE D-13, S04:ENG-011), a `-progress pipe:1` runner with
// AbortSignal (R-NVL §4.1) and the startup self-check that lists versions, encoders and filters.
// Every run, raw spawn and probe reads local inputs only (spec 18 AF-SEC-001, tools/protocols.ts) and every filter
// argument is checked for GPL-only filters before FFmpeg starts (AF-SEC-003).
import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { ENV } from '@jasper/config';
import { assertLgplFilters } from '../processing/proc/filters.ts';
import { parseBuildLicense, parseHwaccels } from './encoders.ts';
import { RESOURCES_LGPL_DIR } from './lgpl.ts';
import { readMp4VideoIndex } from './mp4-index.ts';
import { launchTool, runTool, type SpawnOptions, spawnTool, ToolError, terminateTree } from './process.ts';
import {
	blockedReference,
	blockedReferenceMessage,
	FORMAT_WHITELIST_MAX_INPUTS,
	fileInputCount,
	probeFormatWhitelist,
	REMOTE_REFERENCE_BLOCKED,
	restrictInputs,
	restrictProbeArgs,
} from './protocols.ts';

type BinaryPaths = {
	ffmpeg: string | null;
	ffprobe: string | null;
	/**
	 * The folder of decoded audio (audio/pcm-files.ts) and the native audio engine (audio/native; null: the JavaScript
	 * mixer). Absent: decoded audio is not kept on disk.
	 */
	audio?: { binary: string | null; cacheDir: string } | null;
};

/** Where the ffmpeg binary came from (D-13 resolution order). */
export type FfmpegSource = 'env' | 'resources' | 'vendor' | 'path' | 'missing';

function onPath(name: string, env: Record<string, string | undefined>): string | null {
	const exe = process.platform === 'win32' ? `${name}.exe` : name;
	for (const dir of (env.PATH ?? '').split(delimiter)) {
		if (!dir) continue;
		const p = join(dir, exe);
		if (existsSync(p)) return p;
	}
	return null;
}

/**
 * Resolution order (ARCHITECTURE D-13): `JASPER_FFMPEG`/`JASPER_FFPROBE` → packaged resources
 * (`<resourcesDir>/bin`, then the LGPL binaries directory `<resourcesDir>/ffmpeg-lgpl`) → the dev vendor
 * directory (`pnpm ffmpeg:lgpl`, see tools/lgpl.ts) → PATH. Returns null for a binary that cannot be found
 * (capabilities degrade, the engine keeps running).
 */
export function resolveBinaries(
	opts: {
		env?: Record<string, string | undefined>;
		resourcesDir?: string | null;
		/** `vendor/ffmpeg-lgpl/<platform>` of a dev checkout (null: none). */
		vendorDir?: string | null;
	} = {},
): BinaryPaths & { source: FfmpegSource } {
	const env = opts.env ?? process.env;
	const exe = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name);
	const dirs: [Exclude<FfmpegSource, 'env' | 'path' | 'missing'>, string][] = [];
	if (opts.resourcesDir) {
		dirs.push(['resources', join(opts.resourcesDir, 'bin')]);
		dirs.push(['resources', join(opts.resourcesDir, RESOURCES_LGPL_DIR)]);
	}
	if (opts.vendorDir) dirs.push(['vendor', opts.vendorDir]);
	const pick = (name: 'ffmpeg' | 'ffprobe', envName: string): [string | null, FfmpegSource] => {
		const explicit = env[envName];
		if (explicit) return existsSync(explicit) ? [explicit, 'env'] : [null, 'missing'];
		for (const [source, dir] of dirs) {
			const p = join(dir, exe(name));
			if (existsSync(p)) return [p, source];
		}
		const p = onPath(name, env);
		return [p, p ? 'path' : 'missing'];
	};
	const [ffmpeg, source] = pick('ffmpeg', ENV.FFMPEG);
	const [ffprobe] = pick('ffprobe', ENV.FFPROBE);
	return { ffmpeg, ffprobe, source };
}

type FfmpegProgress = {
	/** Output time in microseconds. */
	outTimeUs: number;
	frame: number | null;
	speed: number | null;
	done: boolean;
};

type FfmpegRunOptions = SpawnOptions & {
	onProgress?(p: FfmpegProgress): void;
	/** FFmpeg logging level (default: error). */
	loglevel?: 'error' | 'warning' | 'info';
	/**
	 * Fails the run with `TOOL_STALLED` (its process tree ended) after `ms` in which ffmpeg wrote no output and
	 * `activity` — what else shows that it advances, e.g. the bytes fed into its pipes — stayed the same.
	 */
	stall?: { ms: number; activity?(): string };
};

/**
 * How long a cancelled run waits for its process to end before it settles anyway: one stuck inside a driver call does
 * not end on SIGKILL, and whoever waits for the run (a probe's timeout, an export) would wait with it.
 */
const CANCELLED_EXIT_MS = 6000;

/** Parses `-progress` key=value blocks; calls back on every `progress=` line. */
function createProgressParser(onProgress: (p: FfmpegProgress) => void): (chunk: string) => void {
	let buf = '';
	const cur: Record<string, string> = {};
	return (chunk) => {
		buf += chunk;
		for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			const eq = line.indexOf('=');
			if (eq < 0) continue;
			const key = line.slice(0, eq);
			const value = line.slice(eq + 1);
			cur[key] = value;
			if (key === 'progress') {
				const us = Number(cur.out_time_us ?? cur.out_time_ms ?? 0);
				const speed = cur.speed ? Number.parseFloat(cur.speed) : Number.NaN;
				const frame = cur.frame !== undefined ? Number(cur.frame) : Number.NaN;
				onProgress({
					outTimeUs: Number.isFinite(us) && us > 0 ? us : 0,
					frame: Number.isFinite(frame) ? frame : null,
					speed: Number.isFinite(speed) ? speed : null,
					done: value === 'end',
				});
			}
		}
	};
}

/** Options whose value is filter text (`-filter:v`, `-af`, …); `-filter_complex_script` files are checked by their writer. */
const FILTER_OPTIONS = /^-(filter_complex|lavfi|vf|af|filter(:[av](:\d+)?)?)$/;

/**
 * Throws an LgplFilterError (`GPL_FILTER_REFUSED`) when a filter argument of an ffmpeg argument list — or a
 * `-f lavfi` input — names a GPL-only filter (AF-SEC-003: engine-generated graphs are checked before FFmpeg starts).
 */
export function assertLgplGraphArgs(args: readonly string[]): void {
	for (let i = 0; i + 1 < args.length; i++) {
		const a = args[i]!;
		if (FILTER_OPTIONS.test(a)) assertLgplFilters(args[i + 1]!);
		else if (a === '-f' && args[i + 1] === 'lavfi') {
			const k = args.indexOf('-i', i + 2);
			if (k >= 0 && k + 1 < args.length) assertLgplFilters(args[k + 1]!);
		}
	}
}

/** A ToolError for a network reference FFmpeg refused (stderr of a failed or finished run), else null. */
function blockedError(stderr: string, exitCode: number | null): ToolError | null {
	const b = blockedReference(stderr);
	return b ? new ToolError(REMOTE_REFERENCE_BLOCKED, blockedReferenceMessage(b), { exitCode, stderr }) : null;
}

/**
 * `-format_whitelist` per ffmpeg / ffprobe binary (tools/protocols.ts, from `<bin> -demuxers`); null when the binary
 * cannot list its demuxers (the run then has the protocol whitelist only; the next run asks again).
 */
const demuxerLists = new Map<string, Promise<string | null>>();
/** The lists already known, for the synchronous `spawnRaw`. */
const knownDemuxerLists = new Map<string, string | null>();

function demuxerWhitelist(bin: string): Promise<string | null> {
	let list = demuxerLists.get(bin);
	if (!list) {
		list = runTool(bin, ['-hide_banner', '-demuxers'], { signal: AbortSignal.timeout(20_000) }).then(
			(r) => {
				const wl = probeFormatWhitelist(r.stdout);
				knownDemuxerLists.set(bin, wl);
				return wl;
			},
			() => {
				demuxerLists.delete(bin);
				return null;
			},
		);
		demuxerLists.set(bin, list);
	}
	return list;
}

export class Ffmpeg {
	constructor(readonly bins: BinaryPaths) {}

	/** ffprobe arguments restricted to local protocols and non-network demuxers. */
	private async probeArgs(bin: string, args: readonly string[]): Promise<string[]> {
		return restrictProbeArgs(args, await demuxerWhitelist(bin));
	}

	/** runTool for ffprobe with REMOTE_REFERENCE_BLOCKED for refused network references. */
	private async probe(args: readonly string[], opts: SpawnOptions): Promise<string> {
		const bin = this.need('ffprobe');
		const full = await this.probeArgs(bin, args);
		let r: { stdout: string; stderr: string };
		try {
			r = await runTool(bin, ['-v', 'error', ...full], opts);
		} catch (e) {
			if (e instanceof ToolError && e.code === 'TOOL_FAILED' && e.detail?.stderr)
				throw blockedError(e.detail.stderr, e.detail.exitCode ?? null) ?? e;
			throw e;
		}
		const blocked = blockedError(r.stderr, 0);
		if (blocked) throw blocked;
		return r.stdout;
	}

	private need(name: 'ffmpeg' | 'ffprobe'): string {
		const b = this.bins[name];
		if (!b)
			throw new ToolError(
				'BINARY_MISSING',
				`${name} was not found (set ${name === 'ffmpeg' ? ENV.FFMPEG : ENV.FFPROBE})`,
			);
		return b;
	}

	/**
	 * Runs ffmpeg with `-hide_banner -nostdin -y -progress pipe:1 -nostats` in front of `args`
	 * (R-NVL §4.1). Rejects with a ToolError (`JOB_CANCELLED` when the signal aborted).
	 */
	run(args: readonly string[], opts: FfmpegRunOptions = {}): Promise<{ stderr: string }> {
		const bin = this.need('ffmpeg');
		// A run with few file inputs also refuses network demuxers: it may read a file nobody probed (a Media Browser
		// thumbnail of a DASH manifest named like a video, AF-SEC-001).
		const inputs = fileInputCount(args);
		const formats =
			inputs > 0 && inputs <= FORMAT_WHITELIST_MAX_INPUTS ? demuxerWhitelist(bin) : Promise.resolve(null);
		return formats.then((wl) => this.runRestricted(bin, restrictInputs(args, wl), opts));
	}

	private runRestricted(bin: string, full: string[], opts: FfmpegRunOptions): Promise<{ stderr: string }> {
		return new Promise((resolve, reject) => {
			try {
				assertLgplGraphArgs(full);
			} catch (e) {
				reject(e);
				return;
			}
			let child: ChildProcess;
			try {
				child = launchTool(
					bin,
					[
						'-hide_banner',
						'-nostdin',
						'-y',
						'-loglevel',
						opts.loglevel ?? 'error',
						'-progress',
						'pipe:1',
						'-nostats',
						...full,
					],
					opts,
				);
			} catch (e) {
				reject(new ToolError('BINARY_MISSING', `Cannot start ffmpeg: ${(e as Error).message}`));
				return;
			}
			let stderr = '';
			let written = '';
			const parse =
				opts.onProgress || opts.stall
					? createProgressParser((p) => {
							written = `${p.frame} ${p.outTimeUs}`;
							opts.onProgress?.(p);
						})
					: null;
			const stall = opts.stall;
			let seen = '';
			let idleMs = 0;
			let stalled = false;
			const tick = stall ? Math.max(100, Math.min(5000, stall.ms / 10)) : 0;
			// (counted in ticks: a suspended machine or a blocked event loop is not a stalled ffmpeg)
			const stallTimer = stall
				? setInterval(() => {
						const now = `${written}|${stall.activity?.() ?? ''}`;
						idleMs = now === seen ? idleMs + tick : 0;
						seen = now;
						if (idleMs < stall.ms) return;
						stalled = true;
						clearInterval(stallTimer);
						void terminateTree(child).then(() =>
							reject(
								new ToolError(
									'TOOL_STALLED',
									`ffmpeg made no progress for ${Math.round(stall.ms / 1000)} s and was stopped${stderr.trim() ? `: ${stderr.trim().slice(-1500)}` : ''}`,
									{ stderr },
								),
							),
						);
					}, tick)
				: undefined;
			const settled = () => {
				clearInterval(stallTimer);
				opts.signal?.removeEventListener('abort', onAbort);
			};
			const onAbort = () => {
				clearInterval(stallTimer);
				setTimeout(
					() => reject(new ToolError('JOB_CANCELLED', 'ffmpeg cancelled', { stderr })),
					CANCELLED_EXIT_MS,
				).unref();
			};
			if (opts.signal?.aborted) onAbort();
			else opts.signal?.addEventListener('abort', onAbort, { once: true });
			child.stdout!.setEncoding('utf8').on('data', (c: string) => parse?.(c));
			child.stderr!.setEncoding('utf8').on('data', (c: string) => {
				stderr = (stderr + c).slice(-64_000);
			});
			child.on('error', (e) => {
				settled();
				reject(new ToolError('BINARY_MISSING', `Cannot run ffmpeg: ${e.message}`));
			});
			child.on('close', (code, sig) => {
				settled();
				if (stalled) return;
				// A refused reference fails the run even when FFmpeg went on without it (an HLS playlist skips the
				// segment it may not open): the output would silently miss media.
				const blocked = opts.signal?.aborted ? null : blockedError(stderr, code);
				if (opts.signal?.aborted) reject(new ToolError('JOB_CANCELLED', 'ffmpeg cancelled', { stderr }));
				else if (blocked) reject(blocked);
				else if (code === 0) resolve({ stderr });
				else
					reject(
						new ToolError('TOOL_FAILED', `ffmpeg exited ${code ?? sig}: ${stderr.trim().slice(-1500)}`, {
							exitCode: code,
							stderr,
						}),
					);
			});
		});
	}

	/**
	 * Spawns ffmpeg with raw stdout (e.g. `-f f32le pipe:1`); the caller consumes `child.stdout`. Throws an
	 * LgplFilterError for a GPL-only filter argument.
	 */
	spawnRaw(args: readonly string[], opts: SpawnOptions = {}): ChildProcess {
		const { bin, args: full } = this.rawCommand(args);
		return spawnTool(bin, full, opts);
	}

	/** The command `spawnRaw` runs, for a native tool that starts FFmpeg itself. */
	rawCommand(args: readonly string[]): { bin: string; args: string[] } {
		const bin = this.need('ffmpeg');
		// Synchronous: the demuxer whitelist when this binary's list is already known (any earlier run or probe).
		const inputs = fileInputCount(args);
		const few = inputs > 0 && inputs <= FORMAT_WHITELIST_MAX_INPUTS;
		if (few && !knownDemuxerLists.has(bin)) void demuxerWhitelist(bin);
		const full = restrictInputs(args, few ? knownDemuxerLists.get(bin) : null);
		assertLgplGraphArgs(full);
		return { bin, args: ['-hide_banner', '-nostdin', '-loglevel', 'error', ...full] };
	}

	/**
	 * What a native tool needs to run ffmpeg itself: the binary, the arguments in front of every run, and for one run its
	 * arguments with the restrictions `spawnRaw` applies.
	 */
	async forTool(): Promise<{
		binary: string;
		before: string[];
		restrict(args: readonly string[]): string[];
	}> {
		const binary = this.need('ffmpeg');
		const formats = await demuxerWhitelist(binary);
		return {
			binary,
			before: ['-hide_banner', '-nostdin', '-loglevel', 'error'],
			restrict: (args) => {
				const n = fileInputCount(args);
				const full = restrictInputs(args, n > 0 && n <= FORMAT_WHITELIST_MAX_INPUTS ? formats : null);
				assertLgplGraphArgs(full);
				return full;
			},
		};
	}

	/** `ffprobe -v error -print_format json …` parsed. */
	async probeJson(args: readonly string[], opts: SpawnOptions = {}): Promise<Record<string, unknown>> {
		const stdout = await this.probe(['-print_format', 'json', ...args], opts);
		try {
			return JSON.parse(stdout) as Record<string, unknown>;
		} catch {
			throw new ToolError('UNSUPPORTED_MEDIA', 'ffprobe returned invalid JSON');
		}
	}

	/** Raw ffprobe run (text output). */
	async probeText(args: readonly string[], opts: SpawnOptions = {}): Promise<string> {
		return this.probe(args, opts);
	}

	/** Number of video frames (packets, no decode) of the first video stream: an MP4's index, else a packet count. */
	async countVideoFrames(file: string, opts: SpawnOptions = {}): Promise<number> {
		const index = await readMp4VideoIndex(file).catch(() => null);
		if (index) return index.times.length;
		const j = await this.probeJson(
			['-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets', file],
			opts,
		);
		const s = (j.streams as { nb_read_packets?: string }[] | undefined)?.[0];
		return Number(s?.nb_read_packets ?? Number.NaN);
	}
}

/** Any of these can write a native export video stream (see `selectVideoEncoder`). */
const VIDEO_EXPORT_ENCODERS = [
	'h264_videotoolbox',
	'h264_nvenc',
	'h264_qsv',
	'h264_amf',
	'h264_vaapi',
	'libopenh264',
	'libx264',
	'libsvtav1',
	'libvpx-vp9',
	'libaom-av1',
];
export type SelfCheck = {
	ffmpegVersion: string | null;
	ffprobeVersion: string | null;
	encoders: string[];
	/** `ffmpeg -decoders` (the native path picks `libvpx`/`libvpx-vp9` for WebM with alpha). */
	decoders: string[];
	filters: string[];
	/** `ffmpeg -hwaccels`. */
	hwaccels: string[];
	/** From the `configuration:` line of `ffmpeg -version` (D-13). */
	license: 'lgpl' | 'gpl' | 'nonfree' | 'unknown';
	/**
	 * A video export encoder (H.264, AV1 or VP9 — hardware ones still need a test encode, see
	 * EncoderService) + AAC and the compositing filters exist.
	 */
	nativeRender: boolean;
	errors: string[];
};

function parseVersion(out: string): string | null {
	const m = /version\s+(\S+)/.exec(out);
	return m ? m[1]! : null;
}

function parseCodecList(out: string): string[] {
	// Lines like " V....D libx264   libx264 H.264 …" after a "------" separator.
	const names: string[] = [];
	let started = false;
	for (const line of out.split('\n')) {
		if (!started) {
			if (/^\s*-{3,}/.test(line)) started = true;
			continue;
		}
		const m = /^\s*[A-Z.]{6}\s+(\S+)/.exec(line);
		if (m) names.push(m[1]!);
	}
	return names;
}

function parseFilterList(out: string): string[] {
	// Lines like " TSC overlay  VV->V  Overlay …" after "Filters:" legend.
	const names: string[] = [];
	for (const line of out.split('\n')) {
		const m = /^\s*[TSC.|]{3}\s+(\S+)\s+\S+->\S+/.exec(line);
		if (m) names.push(m[1]!);
	}
	return names;
}

const selfCheckCache = new Map<string, Promise<SelfCheck>>();

/** Versions, encoders and filters of the resolved binaries. Never throws; cached per binary pair. */
export function selfCheck(bins: BinaryPaths): Promise<SelfCheck> {
	const key = `${bins.ffmpeg}|${bins.ffprobe}`;
	let p = selfCheckCache.get(key);
	if (!p) {
		p = runSelfCheck(bins);
		selfCheckCache.set(key, p);
	}
	return p;
}

async function runSelfCheck(bins: BinaryPaths): Promise<SelfCheck> {
	const errors: string[] = [];
	const text = async (bin: string | null, args: string[]) => {
		if (!bin) return '';
		try {
			return (await runTool(bin, args)).stdout;
		} catch (e) {
			errors.push((e as Error).message);
			return '';
		}
	};
	const [ffv, fpv, enc, fil, hwa, dec] = await Promise.all([
		text(bins.ffmpeg, ['-hide_banner', '-version']),
		text(bins.ffprobe, ['-hide_banner', '-version']),
		text(bins.ffmpeg, ['-hide_banner', '-encoders']),
		text(bins.ffmpeg, ['-hide_banner', '-filters']),
		text(bins.ffmpeg, ['-hide_banner', '-hwaccels']),
		text(bins.ffmpeg, ['-hide_banner', '-decoders']),
	]);
	if (!bins.ffmpeg) errors.push('ffmpeg not found');
	if (!bins.ffprobe) errors.push('ffprobe not found');
	const encoders = parseCodecList(enc);
	const filters = parseFilterList(fil);
	const hasVideo = encoders.some((e) => VIDEO_EXPORT_ENCODERS.includes(e));
	const nativeRender =
		!!bins.ffmpeg &&
		!!bins.ffprobe &&
		hasVideo &&
		encoders.includes('aac') &&
		['overlay', 'amix', 'scale', 'fps', 'trim', 'atrim'].every((f) => filters.includes(f));
	return {
		ffmpegVersion: parseVersion(ffv),
		ffprobeVersion: parseVersion(fpv),
		encoders,
		decoders: parseCodecList(dec),
		filters,
		hwaccels: parseHwaccels(hwa),
		license: ffv ? parseBuildLicense(ffv) : 'unknown',
		nativeRender,
		errors,
	};
}

/** Seconds with microsecond precision for ffmpeg time arguments (S04:RN-022). */
export function sec(seconds: number): string {
	const v = Math.max(0, seconds);
	return v.toFixed(6);
}
