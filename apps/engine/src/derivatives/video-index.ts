// Frame times and keyframes of a video without decoding it, and what a filmstrip has to decode of it.

import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { readMp4VideoIndex } from '../tools/mp4-index.ts';
import type { SpawnOptions } from '../tools/process.ts';

export type VideoIndex = {
	/** Presentation time of every packet, in file order. */
	times: ArrayLike<number>;
	key: ArrayLike<number>;
	allKey: boolean;
};

/**
 * The index of the file's first video stream: from the `moov` box of an MP4 / MOV, else from a packet scan (ffprobe
 * reads the file, nothing is decoded). Null when packets carry no times (the caller decodes).
 */
export async function videoIndex(
	ff: Ffmpeg,
	src: string,
	opts: SpawnOptions = {},
): Promise<VideoIndex | null> {
	const mp4 = await readMp4VideoIndex(src).catch(() => null);
	if (mp4) return mp4;
	const text = await ff.probeText(
		['-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', src],
		opts,
	);
	const times: number[] = [];
	const key: number[] = [];
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		const [t, flags = ''] = line.split(',');
		const time = Number.parseFloat(t ?? '');
		if (!Number.isFinite(time)) return null;
		times.push(time);
		// a discarded packet (`D`) is never shown
		key.push(flags.startsWith('K') && !flags.includes('D') ? 1 : 0);
	}
	return times.length ? { times, key, allKey: key.every((k) => k === 1) } : null;
}

/** The times a decoder can start at, ascending, as ffprobe prints them (microseconds). */
export function keyframeTimes(index: VideoIndex): number[] {
	const out: number[] = [];
	for (let i = 0; i < index.times.length; i++) if (index.key[i]) out.push(Number(index.times[i]!.toFixed(6)));
	return out.sort((a, b) => a - b);
}

/** Keyframes may lie this many tile intervals apart and still stand for every tile. */
const KEY_GAP_TILES = 1.1;

/** The newest FFmpeg feature a sparse decode uses: `-bsf` on an input (FFmpeg 7.1). */
export function takesInputBsf(ffmpegVersion: string | null): boolean {
	const m = /^n?(\d+)\.(\d+)/.exec(ffmpegVersion ?? '');
	return !!m && (Number(m[1]) > 7 || (Number(m[1]) === 7 && Number(m[2]) >= 1));
}

/**
 * Input options that make FFmpeg decode only the frames a filmstrip of one tile per `interval` seconds shows. Tile `i`
 * shows the last frame before `(i + ½)·interval`:
 * - intra-only video: exactly those frames are decoded (the packets of the others are dropped before the decoder);
 * - keyframes no further apart than about a tile: the last keyframe before that time;
 * - anything else: null, every frame has to be decoded.
 */
export function sparseDecode(
	index: VideoIndex,
	interval: number,
	tiles: number,
	inputBsf: boolean,
): string[] | null {
	const rate = Number((1 / interval).toFixed(6));
	const tileOf = (t: number) => Math.round(t * rate);
	if (index.allKey) {
		if (!inputBsf || index.times[0] !== 0 || index.times.length < tiles * 2) return null;
		const tile = (t: string) => `round((${t})*tb*${rate.toFixed(6)})`;
		// kept: the first frame and the last one of every tile
		const drop = `not(eq(n,0))*eq(${tile('pts-startpts')},${tile('pts-startpts+d')})`;
		return ['-bsf:v', `noise=drop='${drop}'`];
	}
	const keys = keyframeTimes(index);
	if (keys.length === 0 || keys.length === index.times.length || tileOf(keys[0]!) !== 0) return null;
	for (let i = 1; i < keys.length; i++) if (keys[i]! - keys[i - 1]! > interval * KEY_GAP_TILES) return null;
	return tileOf(keys[keys.length - 1]!) >= tiles - 1 ? ['-discard:v', 'nokey'] : null;
}
