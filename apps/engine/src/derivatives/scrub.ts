// Scrubbing copies (docs/wp-notes/preview-engine.md): a small copy of a video with a keyframe every few pictures, so
// that the monitor shows a picture at once wherever the playhead goes, until the original's is decoded.
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { NVDEC_INPUT_ARGS, nvdecEligible, probeCudaDecode } from '../export/gpu.ts';
import type { MediaRecord } from '../media/registry.ts';
import { type EncoderService, videoEncodeArgs } from '../tools/encoders.ts';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { keyframeTimes, videoIndex } from './video-index.ts';

export const SCRUB_PARAMS = { height: 540, gop: 8, crf: 28 };
/** Seconds between keyframes a decoder crosses at once: such a file needs no copy. */
const SHORT_GOP = 0.35;

/** The encoder of copies; null = none, a copy made by the processor would take what editing needs. */
export function scrubEncoder(encoders: EncoderService) {
	const c = encoders.select({ purpose: 'proxy' });
	return c?.hardware ? c : null;
}

/** Whether pictures of this file come late after a jump (codecs a browser decodes, far keyframes, no opacity). */
export async function needsScrubCopy(ff: Ffmpeg, r: MediaRecord, src: string): Promise<boolean> {
	if (r.kind !== 'video' || r.browserPlayable === 'no' || r.probe.hasAlpha || r.interlaced) return false;
	const index = await videoIndex(ff, src);
	if (!index || index.allKey) return false;
	const keys = keyframeTimes(index);
	const end = r.durationSec ?? keys.at(-1) ?? 0;
	return keys.some((t, i) => (keys[i + 1] ?? end) - t > SHORT_GOP);
}

/**
 * The argument lists to try in order. Code values, picture times and orientation stay those of the file: the monitor
 * treats the copy as it treats the original.
 */
export async function scrubArgs(
	ff: Ffmpeg,
	encoders: EncoderService,
	r: MediaRecord,
	src: string,
	out: string,
): Promise<string[][]> {
	const choice = scrubEncoder(encoders);
	const vs = r.probe.streams.find((s) => s.type === 'video');
	if (!choice || vs?.type !== 'video') return [];
	const height = Math.min(SCRUB_PARAMS.height, 2 * Math.floor(vs.height / 2));
	const enc = videoEncodeArgs(choice, {
		crf: SCRUB_PARAMS.crf,
		speed: 'fast',
		width: 2 * Math.round((vs.width * height) / vs.height / 2),
		height,
		fps: vs.frameRate ?? { num: 30, den: 1 },
		gop: SCRUB_PARAMS.gop,
		realtime: true,
		threads: 2,
	});
	const tail = [
		...['-map', '0:v:0', '-an', '-sn', '-dn', '-fps_mode', 'passthrough'],
		...enc.video,
		...['-bf', '0', '-movflags', '+faststart', '-f', 'mp4', out],
	];
	const range = vs.color.range === 'pc' ? 'pc' : 'tv';
	const cpu = [
		...enc.pre,
		...['-noautorotate', '-i', src],
		'-vf',
		[`scale=-2:${height}:flags=bilinear:in_range=${range}:out_range=${range}`, ...enc.filters].join(','),
		...tail,
	];
	const eligible = nvdecEligible({ record: r, path: src } as Parameters<typeof nvdecEligible>[0]);
	if (choice.encoder !== 'h264_nvenc' || !eligible || !(await probeCudaDecode(ff)).ok) return [cpu];
	const gpu = [
		...NVDEC_INPUT_ARGS,
		...['-hwaccel_output_format', 'cuda', '-noautorotate', '-i', src],
		...['-vf', `scale_cuda=-2:${height}:format=yuv420p`],
		...tail,
	];
	return [gpu, cpu];
}

/** Bytes of all copies in the cache. */
export async function scrubBytes(cacheDir: string): Promise<number> {
	let sum = 0;
	for (const d of await readdir(cacheDir, { withFileTypes: true }).catch(() => []))
		if (d.isDirectory() && /^[0-9a-f]{64}$/.test(d.name))
			for (const f of await readdir(join(cacheDir, d.name)).catch(() => []))
				if (f.startsWith('scrub-'))
					sum += (await stat(join(cacheDir, d.name, f)).catch(() => null))?.size ?? 0;
	return sum;
}
