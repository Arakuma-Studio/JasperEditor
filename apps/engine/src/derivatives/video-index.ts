// Frame times and keyframes of a video without decoding it.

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
