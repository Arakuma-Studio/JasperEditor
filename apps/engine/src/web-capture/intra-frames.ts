// Frames of ProRes files for captured pages. Remotion's extractor decodes and compresses one picture at a time: 69 ms for
// a 1080p frame in order, 230 ms and more when several pages read different places. Every ProRes frame stands alone, so
// FFmpeg reads any stretch of a file with all its threads. The pictures are the extractor's byte for byte
// (web-capture-frames.e2e.test.ts): its scaler (bilinear, to RGBA for a picture with alpha, to BGR for the others) and
// its choice of a frame (the nearest one). A file it would treat otherwise, or that has uneven frames, is left to it.
import type { ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { z } from 'zod';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { terminateTree } from '../tools/process.ts';

/** Frames one FFmpeg reads, fewer when they are large. */
const SEGMENT_FRAMES = 16;
const SEGMENT_BYTES = 128 * 1024 * 1024;
/** Pictures kept for the pages that come to a stretch later. */
const CACHE_BYTES = 512 * 1024 * 1024;
const MAX_READERS = 3;
const THREADS = 4;
/** A time this close to the middle of two frames is left to the extractor (in frames). */
const MIDDLE = 0.02;

const ProbeSchema = z.object({
	streams: z
		.array(
			z.object({
				codec_name: z.literal('prores'),
				pix_fmt: z.string(),
				width: z.number().int().positive(),
				height: z.number().int().positive(),
				r_frame_rate: z.string(),
				avg_frame_rate: z.string(),
				start_time: z.coerce.number(),
				duration: z.coerce.number().positive(),
				nb_frames: z.coerce.number().int().positive(),
				color_space: z.enum(['bt709', 'unknown']).default('unknown'),
				color_transfer: z.enum(['bt709', 'unknown']).default('unknown'),
				color_primaries: z.enum(['bt709', 'unknown']).default('unknown'),
				color_range: z.enum(['tv', 'unknown']).default('unknown'),
				side_data_list: z.array(z.unknown()).max(0).default([]),
			}),
		)
		.length(1),
});

type Clip = { rate: number; frames: number; alpha: boolean; perSegment: number };

type Segment = {
	pictures: Promise<Buffer>[];
	bytes: number;
	done: boolean;
	child: ChildProcess | null;
};

export class IntraFrames {
	private readonly clips = new Map<string, Promise<Clip | null>>();
	private readonly segments = new Map<string, Segment>();
	private readers = 0;
	private readonly queue: (() => void)[] = [];
	private stopped = false;

	constructor(private readonly ffmpeg: Ffmpeg) {}

	/** The picture Remotion's extractor gives for `file` at `time` (s); null when it has to be asked. */
	async picture(file: string, time: number, transparent: boolean): Promise<Buffer | null> {
		const st = await stat(file);
		const id = `${file}|${st.size}|${st.mtimeMs}`;
		let probing = this.clips.get(id);
		if (!probing) {
			probing = this.probe(file).catch(() => null);
			this.clips.set(id, probing);
		}
		const clip = await probing;
		if (!clip || this.stopped) return null;
		const at = time * clip.rate;
		if (Math.abs(at - Math.floor(at) - 0.5) < MIDDLE) return null;
		const frame = Math.min(clip.frames - 1, Math.round(at));
		const alpha = clip.alpha && transparent;
		const n = Math.floor(frame / clip.perSegment);
		const segment = this.segment(id, file, clip, alpha, n);
		// The pages move forwards: the next stretch is read while this one is shown.
		if (frame % clip.perSegment >= clip.perSegment / 2 && (n + 1) * clip.perSegment < clip.frames)
			this.segment(id, file, clip, alpha, n + 1);
		try {
			return await segment.pictures[frame - n * clip.perSegment]!;
		} catch {
			// This FFmpeg cannot read the file: the extractor may.
			this.clips.set(id, Promise.resolve(null));
			return null;
		}
	}

	/** Ends the readers and forgets the pictures. */
	clear(): void {
		for (const s of this.segments.values()) if (s.child) void terminateTree(s.child);
		this.segments.clear();
		this.clips.clear();
	}

	stop(): void {
		this.stopped = true;
		this.clear();
	}

	private async probe(file: string): Promise<Clip | null> {
		const parsed = ProbeSchema.safeParse(
			await this.ffmpeg.probeJson(['-select_streams', 'v', '-show_streams', file]),
		);
		if (!parsed.success) return null;
		const s = parsed.data.streams[0]!;
		const [num, den] = s.r_frame_rate.split('/').map(Number) as [number, number];
		const rate = num / den;
		if (!(rate > 0 && Number.isFinite(rate)) || s.avg_frame_rate !== s.r_frame_rate || s.start_time !== 0)
			return null;
		if (Math.abs(s.duration * rate - s.nb_frames) > 0.5) return null;
		return {
			rate,
			frames: s.nb_frames,
			alpha: s.pix_fmt.startsWith('yuva'),
			perSegment: Math.max(
				2,
				Math.min(SEGMENT_FRAMES, Math.floor(SEGMENT_BYTES / (s.width * s.height * 4))),
			),
		};
	}

	private segment(id: string, file: string, clip: Clip, alpha: boolean, n: number): Segment {
		const key = `${id}|${alpha}|${n}`;
		let s = this.segments.get(key);
		if (s) this.segments.delete(key);
		else {
			s = { pictures: [], bytes: 0, done: false, child: null };
			const start = n * clip.perSegment;
			const count = Math.min(clip.perSegment, clip.frames - start);
			const settle: { resolve(b: Buffer): void; reject(e: Error): void }[] = [];
			for (let i = 0; i < count; i++) {
				const p = new Promise<Buffer>((resolve, reject) => settle.push({ resolve, reject }));
				p.catch(() => undefined);
				s.pictures.push(p);
			}
			const segment = s;
			void this.read(segment, file, clip, alpha, start, settle)
				.catch((e: Error) => {
					for (const w of settle) w.reject(e);
					if (this.segments.get(key) === segment) this.segments.delete(key);
				})
				.finally(() => {
					segment.done = true;
				});
		}
		this.segments.set(key, s);
		let bytes = 0;
		for (const [k, old] of [...this.segments].reverse()) {
			bytes += old.bytes;
			if (bytes > CACHE_BYTES && old.done) this.segments.delete(k);
		}
		return s;
	}

	private async read(
		segment: Segment,
		file: string,
		clip: Clip,
		alpha: boolean,
		start: number,
		settle: readonly { resolve(b: Buffer): void }[],
	): Promise<void> {
		if (this.readers >= MAX_READERS) await new Promise<void>((resolve) => this.queue.push(resolve));
		else this.readers++;
		try {
			if (this.stopped) throw new Error('stopped');
			const child = this.ffmpeg.spawnRaw([
				...['-threads', String(THREADS)],
				...(start > 0 ? ['-ss', ((start - 0.5) / clip.rate).toFixed(6)] : []),
				...['-i', file, '-map', '0:v:0', '-frames:v', String(settle.length), '-fps_mode', 'passthrough'],
				// (a PNG with colour tags is converted by the browser; the extractor's has none)
				...[
					'-vf',
					`scale=flags=bilinear,format=${alpha ? 'rgba' : 'bgr24'},setparams=color_primaries=unknown:color_trc=unknown`,
				],
				...(alpha ? ['-c:v', 'png', '-compression_level', '1', '-pred', 'none'] : ['-c:v', 'bmp']),
				...['-threads', String(THREADS), '-f', 'image2pipe', 'pipe:1'],
			]);
			segment.child = child;
			let stderr = '';
			child.stderr!.setEncoding('utf8').on('data', (c: string) => {
				stderr = (stderr + c).slice(-2000);
			});
			const ended = new Promise<void>((resolve, reject) => {
				child.once('error', reject);
				child.once('close', (code) =>
					code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${stderr.trim()}`)),
				);
			});
			ended.catch(() => undefined);
			let i = 0;
			for await (const picture of pictures(child.stdout!, alpha ? pngEnd : bmpEnd)) {
				segment.bytes += picture.length;
				settle[i++]?.resolve(picture);
			}
			await ended;
			if (i < settle.length) throw new Error(`ffmpeg gave ${i} of ${settle.length} frames`);
		} finally {
			segment.child = null;
			const next = this.queue.shift();
			if (next) next();
			else this.readers--;
		}
	}
}

/**
 * The images of a stream, one after the other. `scan` tells where the image at the start of the bytes ends, or how far it
 * looked: it goes on from there when there are more.
 */
async function* pictures(
	stream: AsyncIterable<Uint8Array | string>,
	scan: (bytes: Buffer, from: number) => { end: number } | { looked: number },
): AsyncGenerator<Buffer> {
	let bytes = Buffer.allocUnsafe(1 << 20);
	let have = 0;
	let looked = 0;
	for await (const chunk of stream) {
		if (have + chunk.length > bytes.length) {
			const larger = Buffer.allocUnsafe(2 * (have + chunk.length));
			bytes.copy(larger, 0, 0, have);
			bytes = larger;
		}
		have += (chunk as Buffer).copy(bytes, have);
		while (have > 0) {
			const r = scan(bytes.subarray(0, have), looked);
			if ('looked' in r) {
				looked = r.looked;
				break;
			}
			yield Buffer.from(bytes.subarray(0, r.end));
			bytes.copy(bytes, 0, r.end, have);
			have -= r.end;
			looked = 0;
		}
	}
}

function bmpEnd(b: Buffer): { end: number } | { looked: number } {
	const end = b.length < 6 ? Number.POSITIVE_INFINITY : b.readUInt32LE(2);
	return b.length < end ? { looked: 0 } : { end };
}

function pngEnd(b: Buffer, from: number): { end: number } | { looked: number } {
	let at = from || 8;
	while (at + 8 <= b.length) {
		const next = at + 12 + b.readUInt32BE(at);
		if (next > b.length) break;
		if (b.toString('latin1', at + 4, at + 8) === 'IEND') return { end: next };
		at = next;
	}
	return { looked: at };
}
