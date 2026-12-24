// Joins the encoded pieces of an export and its sound into one MP4 / MOV without FFmpeg
// (docs/wp-notes/export-segment-cache.md "Join"). The sample tables of the pieces are read, one index is written for
// the whole file (in front, at its exact size) and the media data is copied next to it, several pieces at a time.
// Boxes follow ISO/IEC 14496-12; the layout of the result is the one of FFmpeg's `mov` muxer: movie time in ms, the
// picture on a time base of whole frame periods with one duration, reordered pictures (B-frames) through composition
// offsets and an edit that skips them, sound and picture interleaved every half second. Sample descriptions (codec
// parameters, colour, pixel aspect) and the sound's priming edit are copied as they are.
//
// Whatever this module does not understand is a `BoxError`: the caller joins those pieces with FFmpeg.
import { createHash } from 'node:crypto';
import { type FileHandle, open } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { type Box, BoxError, readBoxes } from '../color/hdr-boxes.ts';

type Rate = { num: number; den: number };

/** Largest index read from a piece, and the most copied at once. */
const MAX_INDEX = 512 << 20;
const BLOCK = 16 << 20;
const LANES = 3;
const VISUAL_ENTRY = 8 + 78;
const MOVIE_SCALE = 1000;
const U32 = 0xffffffff;

type Trak = { moov: Buffer; box: Box };
type Samples = {
	count: number;
	/** Bytes of samples `[from, to)`. */
	bytes: (from: number, to: number) => number;
	/** Where the first sample is; the others follow without a gap. */
	at: number;
};
type Piece = {
	file: string;
	ftyp: Buffer;
	trak: Trak;
	samples: Samples;
	/** Bytes of each sample. */
	sizes: Uint32Array;
	/** Display position of each sample, in decode order. */
	shown: Uint32Array;
	/** Key frames (null = every sample). */
	sync: number[] | null;
	startsWithKey: boolean;
	/** Presentation times by display position, seconds. */
	times: number[];
	/** Frames the decode order runs ahead of the display order. */
	reorder: number;
	/** Hash of the codec's parameter sets: pictures with other ones cannot follow in the same track. */
	parameters: string;
};

/** A cached piece whose bytes are not the ones that were written. */
export class DamagedPieceError extends Error {
	constructor(readonly index: number) {
		super(`Encoded piece ${index} is damaged`);
		this.name = 'DamagedPieceError';
	}
}

const kids = (b: Buffer, box: Box): Box[] => readBoxes(b, box.start + box.header, box.start + box.size);
function find(b: Buffer, box: Box, ...path: string[]): Box | null {
	let at: Box | undefined = box;
	for (const type of path) at = at && kids(b, at).find((k) => k.type === type);
	return at ?? null;
}
function need(b: Buffer, box: Box, ...path: string[]): Box {
	const found = find(b, box, ...path);
	if (!found) throw new BoxError(`No ${path.join('/')} box`);
	return found;
}
const bytesOf = (b: Buffer, box: Box): Buffer => b.subarray(box.start, box.start + box.size);

/** Reads a table box: `[entries, offset of the first]`, refused when it does not hold as many as it says. */
function table(b: Buffer, box: Box, head: number, width: number): [count: number, at: number] {
	const at = box.start + box.header + head;
	if (at > box.start + box.size) throw new BoxError(`Truncated ${box.type} box`);
	const count = b.readUInt32BE(at - 4);
	if (at + count * width > box.start + box.size) throw new BoxError(`Truncated ${box.type} box`);
	return [count, at];
}

async function readAt(fh: FileHandle, buf: Buffer, at: number): Promise<void> {
	let done = 0;
	while (done < buf.length) {
		const { bytesRead } = await fh.read(buf, done, buf.length - done, at + done);
		if (!bytesRead) throw new BoxError('The file ends early');
		done += bytesRead;
	}
}

async function writeAt(fh: FileHandle, buf: Buffer, at: number): Promise<void> {
	let done = 0;
	while (done < buf.length) done += (await fh.write(buf, done, buf.length - done, at + done)).bytesWritten;
}

/** The `ftyp` and `moov` boxes of a file. */
async function readIndex(file: string): Promise<{ ftyp: Buffer; moov: Buffer }> {
	const fh = await open(file, 'r');
	try {
		const bytes = (await fh.stat()).size;
		let ftyp: Buffer | null = null;
		let moov: Buffer | null = null;
		const head = Buffer.alloc(16);
		for (let at = 0; at + 8 <= bytes; ) {
			await readAt(fh, head.subarray(0, Math.min(16, bytes - at)), at);
			const type = head.toString('latin1', 4, 8);
			let size = head.readUInt32BE(0);
			if (size === 1) size = Number(head.readBigUInt64BE(8));
			else if (size === 0) size = bytes - at;
			if (size < 8 || at + size > bytes) throw new BoxError(`Malformed ${type} box`);
			if (type === 'moof') throw new BoxError('Fragmented file');
			if (type === 'ftyp' || type === 'moov') {
				if (size > MAX_INDEX) throw new BoxError(`Oversized ${type} box`);
				const box = Buffer.alloc(size);
				await readAt(fh, box, at);
				if (type === 'ftyp') ftyp = box;
				else moov = box;
			}
			at += size;
		}
		if (!ftyp || !moov) throw new BoxError('No index');
		return { ftyp, moov };
	} finally {
		await fh.close();
	}
}

function trakOf(moov: Buffer, kind: 'vide' | 'soun'): Trak {
	const root = readBoxes(moov, 0, moov.length)[0]!;
	for (const box of kids(moov, root)) {
		if (box.type !== 'trak') continue;
		const hdlr = need(moov, box, 'mdia', 'hdlr');
		const at = hdlr.start + hdlr.header + 8;
		if (moov.toString('latin1', at, at + 4) === kind) return { moov, box };
	}
	throw new BoxError(`No ${kind} track`);
}

/** The samples of a track whose media data has no holes. */
function samplesOf({ moov: b, box }: Trak): Samples & { sizes: Uint32Array | null } {
	const stbl = need(b, box, 'mdia', 'minf', 'stbl');
	const stsz = need(b, stbl, 'stsz');
	const same = b.readUInt32BE(stsz.start + stsz.header + 4);
	const [count, sizesAt] = table(b, stsz, 12, same ? 0 : 4);
	let sizes: Uint32Array | null = null;
	let bytes = (from: number, to: number) => (to - from) * same;
	if (!same) {
		sizes = new Uint32Array(count);
		const ends = new Float64Array(count + 1);
		for (let i = 0; i < count; i++) {
			sizes[i] = b.readUInt32BE(sizesAt + 4 * i);
			ends[i + 1] = ends[i]! + sizes[i]!;
		}
		bytes = (from, to) => ends[to]! - ends[from]!;
	}
	const co64 = find(b, stbl, 'co64');
	const [chunks, chunksAt] = table(b, co64 ?? need(b, stbl, 'stco'), 8, co64 ? 8 : 4);
	const chunkAt = (i: number) =>
		co64 ? Number(b.readBigUInt64BE(chunksAt + 8 * i)) : b.readUInt32BE(chunksAt + 4 * i);
	const [runs, runsAt] = table(b, need(b, stbl, 'stsc'), 8, 12);
	if (!count || !chunks || !runs) throw new BoxError('An empty track');
	const at = chunkAt(0);
	let sample = 0;
	for (let r = 0; r < runs; r++) {
		const from = b.readUInt32BE(runsAt + 12 * r) - 1;
		const per = b.readUInt32BE(runsAt + 12 * r + 4);
		const to = r + 1 < runs ? b.readUInt32BE(runsAt + 12 * r + 12) - 1 : chunks;
		if (b.readUInt32BE(runsAt + 12 * r + 8) !== 1) throw new BoxError('Several sample descriptions');
		for (let c = from; c < to; c++) {
			if (c >= chunks || sample >= count || chunkAt(c) !== at + bytes(0, sample))
				throw new BoxError('Media data with holes');
			sample = Math.min(count, sample + per);
		}
	}
	if (sample !== count) throw new BoxError('Chunks without samples');
	return { count, bytes, at, sizes };
}

const mdhdOf = ({ moov: b, box }: Trak): { scale: number; language: number } => {
	const mdhd = need(b, box, 'mdia', 'mdhd');
	const at = mdhd.start + mdhd.header;
	const long = b[at] === 1;
	const scale = b.readUInt32BE(at + (long ? 20 : 12));
	if (!scale) throw new BoxError('No time scale');
	return { scale, language: b.readUInt16BE(at + (long ? 32 : 20)) };
};

/** The one sample description of a video track, without its bit rates. */
function descriptionOf({ moov: b, box }: Trak): Buffer {
	const stsd = need(b, box, 'mdia', 'minf', 'stbl', 'stsd');
	const [count, at] = table(b, stsd, 8, 0);
	if (count !== 1) throw new BoxError('Several sample descriptions');
	const entry = b.subarray(at, stsd.start + stsd.size);
	if (entry.length < VISUAL_ENTRY || entry.readUInt32BE(0) !== entry.length)
		throw new BoxError('Malformed sample description');
	const btrt = readBoxes(entry, VISUAL_ENTRY, entry.length).find((k) => k.type === 'btrt');
	if (!btrt) return entry;
	const out = Buffer.concat([entry.subarray(0, btrt.start), entry.subarray(btrt.start + btrt.size)]);
	out.writeUInt32BE(out.length, 0);
	return out;
}

/** The picture track of an encoded piece. */
export async function readPiece(file: string): Promise<Piece> {
	const { ftyp, moov } = await readIndex(file);
	const trak = trakOf(moov, 'vide');
	const samples = samplesOf(trak);
	const { count } = samples;
	const sizes = samples.sizes ?? new Uint32Array(count).fill(samples.bytes(0, 1));
	const stbl = need(moov, trak.box, 'mdia', 'minf', 'stbl');
	const { scale } = mdhdOf(trak);

	const pts = new Float64Array(count);
	const [runs, runsAt] = table(moov, need(moov, stbl, 'stts'), 8, 8);
	let k = 0;
	let t = 0;
	for (let r = 0; r < runs; r++) {
		const n = moov.readUInt32BE(runsAt + 8 * r);
		const step = moov.readUInt32BE(runsAt + 8 * r + 4);
		for (let i = 0; i < n && k < count; i++, t += step) pts[k++] = t;
	}
	if (k !== count) throw new BoxError('Samples without a time');
	const ctts = find(moov, stbl, 'ctts');
	if (ctts) {
		const [offsets, at] = table(moov, ctts, 8, 8);
		k = 0;
		for (let r = 0; r < offsets; r++) {
			const n = moov.readUInt32BE(at + 8 * r);
			const add = moov.readInt32BE(at + 8 * r + 4);
			for (let i = 0; i < n && k < count; i++) pts[k++]! += add;
		}
	}
	const order = Uint32Array.from(pts.keys()).sort((a, b) => pts[a]! - pts[b]!);
	const shown = new Uint32Array(count);
	let reorder = 0;
	for (const [rank, i] of order.entries()) {
		shown[i] = rank;
		reorder = Math.max(reorder, i - rank);
	}
	const stss = find(moov, stbl, 'stss');
	let sync: number[] | null = null;
	if (stss) {
		const [keys, at] = table(moov, stss, 8, 4);
		sync = Array.from({ length: keys }, (_, i) => moov.readUInt32BE(at + 4 * i) - 1);
	}
	const entry = descriptionOf(trak);
	const codec = readBoxes(entry, VISUAL_ENTRY, entry.length).find((k) => /^(avcC|hvcC|av1C)$/.test(k.type));
	return {
		file,
		ftyp,
		trak,
		samples,
		sizes,
		shown,
		sync,
		startsWithKey: shown[0] === 0 && (!sync || sync[0] === 0),
		times: Array.from(order, (i) => pts[i]! / scale),
		reorder,
		parameters: createHash('sha256')
			.update(codec ? bytesOf(entry, codec) : entry)
			.digest('hex'),
	};
}

/** Whether a file is a QuickTime movie (false: MP4; null: neither). */
export async function isQuickTime(file: string): Promise<boolean | null> {
	const { ftyp } = await readIndex(file).catch(() => ({ ftyp: null }));
	return ftyp && ftyp.toString('latin1', 8, 12) === 'qt  ';
}

/** CRC-32 of a file. */
export async function fileChecksum(file: string): Promise<number> {
	const fh = await open(file, 'r');
	try {
		const { size } = await fh.stat();
		const buf = Buffer.allocUnsafe(Math.min(BLOCK, size));
		let crc = 0;
		for (let at = 0; at < size; at += buf.length) {
			const part = buf.subarray(0, Math.min(buf.length, size - at));
			await readAt(fh, part, at);
			crc = crc32(part, crc);
		}
		return crc;
	} finally {
		await fh.close();
	}
}

const u32 = (...v: number[]): Buffer => {
	const b = Buffer.alloc(4 * v.length);
	for (const [i, x] of v.entries()) {
		if (!(x >= 0 && x <= U32)) throw new BoxError('A value too large for the index');
		b.writeUInt32BE(x, 4 * i);
	}
	return b;
};
const box = (type: string, ...body: Buffer[]): Buffer => {
	const size = body.reduce((n, b) => n + b.length, 8);
	return Buffer.concat([u32(size), Buffer.from(type, 'latin1'), ...body], size);
};
const list = (type: string, entries: number, body: Buffer): Buffer => box(type, u32(0, entries), body);

function numbers(v: ArrayLike<number>): Buffer {
	const b = Buffer.allocUnsafe(4 * v.length);
	for (let i = 0; i < v.length; i++) b.writeUInt32BE(v[i]!, 4 * i);
	return b;
}

type Chunk = { samples: number; bytes: number; at: number };
function chunkBoxes(chunks: readonly Chunk[], base: number, wide: boolean): [stsc: Buffer, offsets: Buffer] {
	const runs: number[] = [];
	for (const [i, c] of chunks.entries()) if (c.samples !== runs.at(-2)) runs.push(i + 1, c.samples, 1);
	const at = Buffer.allocUnsafe((wide ? 8 : 4) * chunks.length);
	for (const [i, c] of chunks.entries())
		if (wide) at.writeBigUInt64BE(BigInt(base + c.at), 8 * i);
		else at.writeUInt32BE(base + c.at, 4 * i);
	return [list('stsc', runs.length / 3, numbers(runs)), list(wide ? 'co64' : 'stco', chunks.length, at)];
}

function mdhd(scale: number, duration: number, language: number): Buffer {
	const tail = Buffer.alloc(4);
	tail.writeUInt16BE(language, 0);
	return box('mdhd', u32(0, 0, 0, scale, duration), tail);
}

/** A track header with this number and length; the matrix, volume and size stay. */
function tkhd({ moov: b, box: trak }: Trak, id: number, duration: number): Buffer {
	const from = need(b, trak, 'tkhd');
	const at = from.start + from.header;
	const rest = b.subarray(at + (b[at] === 1 ? 36 : 24), from.start + from.size);
	return box('tkhd', u32(b.readUInt32BE(at) & 0xffffff, 0, 0, id, 0, duration), rest);
}

/** The boxes of `parent` in order, some of them replaced (null = left out). */
function rebuilt(b: Buffer, parent: Box, replace: Record<string, Buffer | null>): Buffer {
	const body = kids(b, parent).map((k) => (k.type in replace ? replace[k.type]! : bytesOf(b, k)));
	return box(parent.type, ...body.filter(Boolean));
}

const scaled = (v: number, from: number, to: number) => Math.ceil((v * to) / from);

type Copy = { from: number; bytes: number; at: number };
type JoinInput = {
	/** In order, each as soon as it is there; a file may be there several times. */
	pieces: readonly Promise<PieceFile>[];
	/** Frames of all the pieces: the room the index gets in front of the media data depends on it. */
	frames: number;
	/** A file with the sound as its only track, made for the same container; null = no sound. */
	sound: string | null;
	fps: Rate;
	output: string;
	/** The data goes to the disk while it is copied: the caller waits for it there anyway. */
	sync?: boolean;
	signal?: AbortSignal;
};
/** `crc` null = the bytes are not checked. */
export type PieceFile = { file: string; crc: number | null };

/** Writes `output`; it starts with the first pieces while later ones are still being made. */
export async function joinPieces(o: JoinInput): Promise<void> {
	const { fps, frames } = o;
	// The picture's time base: whole frame periods, fine enough for players that round to it (as FFmpeg's `mov`).
	let scale = fps.num;
	while (scale < 10_000) scale *= 2;
	const step = (scale / fps.num) * fps.den;
	const every = Math.max(1, Math.round(fps.num / fps.den / 2));

	const pieces: Piece[] = [];
	const video: Chunk[] = [];
	const audio: Chunk[] = [];
	/** Where the next bytes go, from the start of the media data. */
	let at = 0;
	let frame = 0;
	let entry: Buffer = Buffer.alloc(0);
	/** Where the media data starts: after room for the largest index this many frames can need. */
	let base = 0;

	const sound = o.sound === null ? null : await readSound(o.sound);
	const addSound = (to: number): Copy[] => {
		if (!sound || to <= sound.done) return [];
		const bytes = sound.samples.bytes(sound.done, to);
		const copy = { from: sound.samples.at + sound.samples.bytes(0, sound.done), bytes, at };
		audio.push({ samples: to - sound.done, bytes, at });
		sound.done = to;
		at += bytes;
		return [copy];
	};
	const out = await open(o.output, 'w');
	const buffers: Buffer[] = [];
	const running = new Set<Promise<void>>();
	const failures: unknown[] = [];
	/** Copies ranges of a file to their places, a few files at a time. */
	const copy = async (file: string, copies: readonly Copy[], crc: number | null, index = -1) => {
		if (running.size >= LANES) await Promise.race(running);
		if (!copies.length || failures.length) return;
		const work = async () => {
			const buf = buffers.pop() ?? Buffer.allocUnsafe(BLOCK);
			const got = await copyRanges(file, out, buf, base, copies, crc !== null, o.signal);
			if (crc !== null && got !== crc) throw new DamagedPieceError(index);
			buffers.push(buf);
		};
		const p = work()
			.catch((e) => void failures.push(e))
			.finally(() => running.delete(p));
		running.add(p);
	};
	let copying = true;
	const syncing = (async () => {
		while (o.sync && copying && !failures.length) {
			if (base) await out.datasync();
			await new Promise((r) => setImmediate(r));
		}
	})().catch((e) => void failures.push(e));
	try {
		for (const [i, coming] of o.pieces.entries()) {
			const { file, crc } = await coming;
			o.signal?.throwIfAborted();
			if (failures.length) break;
			const p = await readPiece(file).catch(async (e) => {
				if (crc !== null && (await fileChecksum(file)) !== crc) throw new DamagedPieceError(i);
				throw e;
			});
			if (!i) {
				entry = descriptionOf(p.trak);
				const chunks = frames / every + o.pieces.length + 1;
				const room = p.ftyp.length + p.trak.moov.length + (sound?.index ?? 0) + 16 * frames + 40 * chunks;
				base = Math.ceil((room + 4096) / 4096) * 4096;
			} else if (!descriptionOf(p.trak).equals(entry)) throw new BoxError('Different sample descriptions');
			pieces.push(p);
			const mine: Copy[] = [];
			const beside: Copy[] = [];
			for (let k = 0; k < p.samples.count; k += every) {
				const to = Math.min(p.samples.count, k + every);
				const bytes = p.samples.bytes(k, to);
				video.push({ samples: to - k, bytes, at });
				mine.push({ from: p.samples.at + p.samples.bytes(0, k), bytes, at });
				at += bytes;
				if (sound) beside.push(...addSound(sound.until(((frame + to) * fps.den) / fps.num)));
			}
			frame += p.samples.count;
			await copy(file, mine, crc, i);
			if (o.sound !== null) await copy(o.sound, beside, null);
		}
		if (o.sound !== null && sound) await copy(o.sound, addSound(sound.samples.count), null);
		await Promise.all(running);
		if (failures.length) throw failures[0];
		if (frame !== frames) throw new BoxError(`${frame} frames instead of ${frames}`);
		const first = pieces[0]!;
		const index = Buffer.concat([
			first.ftyp,
			indexOf({ pieces, first, entry, frames, scale, step, fps, video, audio, base, media: at, sound }),
		]);
		const wide = at + 8 > U32;
		const free = base - index.length - (wide ? 16 : 8);
		if (free < 8) throw new BoxError('The index is larger than its room');
		const tail = Buffer.alloc(base - index.length);
		tail.writeUInt32BE(free, 0);
		tail.write('free', 4, 'latin1');
		tail.writeUInt32BE(wide ? 1 : at + 8, free);
		tail.write('mdat', free + 4, 'latin1');
		if (wide) tail.writeBigUInt64BE(BigInt(at + 16), free + 8);
		await writeAt(out, Buffer.concat([index, tail]), 0);
	} finally {
		failures.push(null); // (nothing new starts)
		await Promise.all(running);
		copying = false;
		await syncing;
		await out.close();
	}
}

/** The `moov` box. */
function indexOf(o: {
	pieces: readonly Piece[];
	first: Piece;
	entry: Buffer;
	frames: number;
	scale: number;
	step: number;
	fps: Rate;
	video: readonly Chunk[];
	audio: readonly Chunk[];
	base: number;
	media: number;
	sound: Sound | null;
}): Buffer {
	const { pieces, first, frames, scale, step, base, sound } = o;
	const reorder = pieces.reduce((n, p) => Math.max(n, p.reorder), 0);
	const pictureMs = scaled(frames * step, scale, MOVIE_SCALE);
	const wide = base + o.media > U32;
	const tables: Buffer[] = [
		videoDescription(o.entry, pieces, frames, o.fps),
		list('stts', 1, u32(frames, step)),
	];
	if (pieces.some((p) => p.sync)) {
		const keys: number[] = [];
		let n = 0;
		for (const p of pieces) {
			for (const k of p.sync ?? p.sizes.keys()) keys.push(n + k + 1);
			n += p.samples.count;
		}
		tables.push(list('stss', keys.length, numbers(keys)));
	}
	if (reorder) {
		// pairs `[count, offset]` of equal neighbours
		const runs: number[] = [];
		for (const p of pieces)
			for (let k = 0; k < p.samples.count; k++) {
				const offset = (p.shown[k]! - k + reorder) * step;
				if (runs.length && runs.at(-1) === offset) runs[runs.length - 2]!++;
				else runs.push(1, offset);
			}
		tables.push(list('ctts', runs.length / 2, numbers(runs)));
	}
	const [stsc, offsets] = chunkBoxes(o.video, base, wide);
	const sizes = Buffer.concat(pieces.map((p) => numbers(p.sizes)));
	const stbl = box('stbl', ...tables, stsc, box('stsz', u32(0, 0, frames), sizes), offsets);
	const { moov: b, box: trak } = first.trak;
	const mdia = need(b, trak, 'mdia');
	const minf = rebuilt(b, need(b, mdia, 'minf'), { stbl });
	const picture = box(
		'trak',
		tkhd(first.trak, 1, pictureMs),
		box('edts', list('elst', 1, u32(pictureMs, reorder * step, 0x10000))),
		rebuilt(b, mdia, { mdhd: mdhd(scale, frames * step, mdhdOf(first.trak).language), minf }),
	);
	const length = Math.max(pictureMs, sound?.ms ?? 0);
	const mvhd = box(
		'mvhd',
		u32(0, 0, 0, MOVIE_SCALE, length, 0x10000, 0x1000000, 0, 0),
		u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000),
		u32(0, 0, 0, 0, 0, 0, sound ? 3 : 2),
	);
	return box('moov', mvhd, picture, ...(sound ? [sound.trak(...chunkBoxes(o.audio, base, wide))] : []));
}

/** Copies ascending ranges of a file into `out`; the checksum of the whole file when it is asked for. */
async function copyRanges(
	file: string,
	out: FileHandle,
	buf: Buffer,
	base: number,
	copies: readonly Copy[],
	check: boolean,
	signal?: AbortSignal,
): Promise<number> {
	const fh = await open(file, 'r');
	try {
		const last = copies.at(-1)!;
		const start = check ? 0 : copies[0]!.from;
		const end = check ? (await fh.stat()).size : last.from + last.bytes;
		let crc = 0;
		let c = 0;
		for (let at = start; at < end; ) {
			signal?.throwIfAborted();
			const part = buf.subarray(0, Math.min(buf.length, end - at));
			await readAt(fh, part, at);
			if (check) crc = crc32(part, crc);
			const stop = at + part.length;
			for (; c < copies.length && copies[c]!.from < stop; c++) {
				const r = copies[c]!;
				const a = Math.max(at, r.from);
				const z = Math.min(stop, r.from + r.bytes);
				if (z > a) await writeAt(out, part.subarray(a - at, z - at), base + r.at + a - r.from);
				if (r.from + r.bytes > stop) break;
			}
			at = stop;
		}
		return crc;
	} finally {
		await fh.close();
	}
}

function videoDescription(entry: Buffer, pieces: readonly Piece[], frames: number, fps: Rate): Buffer {
	const media = pieces.reduce((n, p) => n + p.samples.bytes(0, p.samples.count), 0);
	const rate = Math.min(U32, Math.round((media * 8 * fps.num) / (frames * fps.den)));
	const out = Buffer.concat([entry, box('btrt', u32(0, rate, rate))]);
	out.writeUInt32BE(out.length, 0);
	return list('stsd', 1, out);
}

type Sound = {
	samples: Samples;
	/** Samples given out. */
	done: number;
	/** The first sample that starts at or after `sec`. */
	until: (sec: number) => number;
	ms: number;
	/** Bytes of its index. */
	index: number;
	trak: (stsc: Buffer, offsets: Buffer) => Buffer;
};
async function readSound(file: string): Promise<Sound> {
	const { moov: b } = await readIndex(file);
	const from = trakOf(b, 'soun');
	const samples = samplesOf(from);
	const { scale } = mdhdOf(from);
	const mvhd = need(b, readBoxes(b, 0, b.length)[0]!, 'mvhd');
	const movie = b.readUInt32BE(mvhd.start + mvhd.header + (b[mvhd.start + mvhd.header] === 1 ? 20 : 12));
	if (!movie) throw new BoxError('No time scale');
	const [runs, runsAt] = table(b, need(b, from.box, 'mdia', 'minf', 'stbl', 'stts'), 8, 8);
	const until = (sec: number) => {
		let left = Math.ceil(sec * scale - 1e-6);
		let n = 0;
		for (let r = 0; r < runs && left > 0; r++) {
			const count = b.readUInt32BE(runsAt + 8 * r);
			const step = b.readUInt32BE(runsAt + 8 * r + 4);
			const take = step ? Math.min(count, Math.ceil(left / step)) : count;
			n += take;
			left -= take * step;
		}
		return Math.min(n, samples.count);
	};
	const head = need(b, from.box, 'tkhd');
	const at = head.start + head.header;
	const long = b[at] === 1;
	const length = long ? Number(b.readBigUInt64BE(at + 28)) : b.readUInt32BE(at + 20);
	const ms = scaled(length, movie, MOVIE_SCALE);
	const edits = find(b, from.box, 'edts', 'elst');
	let edts: Buffer | null = null;
	if (edits) {
		if (b[edits.start + edits.header] !== 0) throw new BoxError('A long edit list');
		const [count, first] = table(b, edits, 8, 12);
		const copy = Buffer.from(b.subarray(first, first + 12 * count));
		for (let i = 0; i < count; i++)
			copy.writeUInt32BE(scaled(copy.readUInt32BE(12 * i), movie, MOVIE_SCALE), 12 * i);
		edts = box('edts', list('elst', count, copy));
	}
	const mdia = need(b, from.box, 'mdia');
	const minf = need(b, mdia, 'minf');
	return {
		samples,
		done: 0,
		until,
		ms,
		index: b.length,
		trak: (stsc, offsets) => {
			const stbl = rebuilt(b, need(b, minf, 'stbl'), { stsc, stco: offsets, co64: offsets });
			return rebuilt(b, from.box, {
				tkhd: tkhd(from, 2, ms),
				edts,
				mdia: rebuilt(b, mdia, { minf: rebuilt(b, minf, { stbl }) }),
			});
		},
	};
}
