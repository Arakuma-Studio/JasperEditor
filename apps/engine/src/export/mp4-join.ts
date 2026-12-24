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
import { open, type FileHandle } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import { BoxError, readBoxes, type Box } from '../color/hdr-boxes.ts';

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
	while (done < buf.length)
		done += (await fh.write(buf, done, buf.length - done, at + done)).bytesWritten;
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

/** Pairs `[count, value]` of equal neighbours. */
function runLength(n: number, value: (i: number) => number): Buffer {
	const out: number[] = [];
	for (let i = 0; i < n; i++) {
		const v = value(i);
		if (out.length && out.at(-1) === v) out[out.length - 2]!++;
		else out.push(1, v);
	}
	return numbers(out);
}
function numbers(v: ArrayLike<number>): Buffer {
	const b = Buffer.allocUnsafe(4 * v.length);
	for (let i = 0; i < v.length; i++) b.writeUInt32BE(v[i]!, 4 * i);
	return b;
}

type Chunk = { samples: number; bytes: number; at: number };
function chunkBoxes(chunks: readonly Chunk[], base: number, wide: boolean): Buffer[] {
	const runs: number[] = [];
	for (const [i, c] of chunks.entries())
		if (c.samples !== runs.at(-2)) runs.push(i + 1, c.samples, 1);
	const at = Buffer.allocUnsafe((wide ? 8 : 4) * chunks.length);
	for (const [i, c] of chunks.entries())
		if (wide) at.writeBigUInt64BE(BigInt(base + c.at), 8 * i);
		else at.writeUInt32BE(base + c.at, 4 * i);
	return [
		list('stsc', runs.length / 3, numbers(runs)),
		list(wide ? 'co64' : 'stco', chunks.length, at),
	];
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

type JoinInput = {
	/** In order; one file may be there several times. `crc` null = its bytes are not checked. */
	pieces: readonly { file: string; crc: number | null }[];
	/** A file with the sound as its only track, made for the same container; null = no sound. */
	sound: string | null;
	fps: Rate;
	output: string;
	signal?: AbortSignal;
};

/** Writes `output`; the number of its frames. */
export async function joinPieces(o: JoinInput): Promise<number> {
	const { fps } = o;
	const unique = [...new Map(o.pieces.map((p, i) => [p.file, { ...p, i }])).values()];
	const read = new Map<string, Piece>();
	await lanes(unique, 8, o.signal, async (p) => {
		read.set(
			p.file,
			await readPiece(p.file).catch(async (e) => {
				if (p.crc !== null && (await fileChecksum(p.file)) !== p.crc) throw new DamagedPieceError(p.i);
				throw e;
			}),
		);
	});
	const pieces = o.pieces.map((p) => read.get(p.file)!);
	const first = pieces[0];
	if (!first) throw new BoxError('Nothing to join');
	const entry = descriptionOf(first.trak);
	for (const p of read.values())
		if (!descriptionOf(p.trak).equals(entry)) throw new BoxError('Different sample descriptions');

	// The picture's time base: whole frame periods, fine enough for players that round to it (as FFmpeg's `mov`).
	let scale = fps.num;
	while (scale < 10_000) scale *= 2;
	const step = (scale / fps.num) * fps.den;
	const frames = pieces.reduce((n, p) => n + p.samples.count, 0);
	const reorder = pieces.reduce((n, p) => Math.max(n, p.reorder), 0);
	const pictureMs = scaled(frames * step, scale, MOVIE_SCALE);

	const sound = o.sound === null ? null : await readSound(o.sound);

	// Where everything goes, from the start of the media data
	const video: Chunk[] = [];
	const audio: Chunk[] = [];
	const jobs: { piece: number; copies: { from: number; bytes: number; at: number }[] }[] = [];
	const soundCopies: { from: number; bytes: number; at: number }[] = [];
	let at = 0;
	let frame = 0;
	const addSound = (to: number) => {
		if (!sound || to <= sound.done) return;
		const bytes = sound.samples.bytes(sound.done, to);
		audio.push({ samples: to - sound.done, bytes, at });
		soundCopies.push({ from: sound.samples.at + sound.samples.bytes(0, sound.done), bytes, at });
		sound.done = to;
		at += bytes;
	};
	const every = Math.max(1, Math.round(fps.num / fps.den / 2));
	for (const [i, p] of pieces.entries()) {
		const copies: { from: number; bytes: number; at: number }[] = [];
		for (let k = 0; k < p.samples.count; k += every) {
			const to = Math.min(p.samples.count, k + every);
			const bytes = p.samples.bytes(k, to);
			video.push({ samples: to - k, bytes, at });
			copies.push({ from: p.samples.at + p.samples.bytes(0, k), bytes, at });
			at += bytes;
			addSound(sound ? sound.until(((frame + to) * fps.den) / fps.num) : 0);
		}
		jobs.push({ piece: i, copies });
		frame += p.samples.count;
	}
	if (sound) addSound(sound.samples.count);
	const media = at;

	// The index
	const tables: Buffer[] = [
		videoDescription(entry, media, frames, fps),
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
		const offsets = new Float64Array(frames);
		let n = 0;
		for (const p of pieces) {
			for (let k = 0; k < p.samples.count; k++) offsets[n + k] = (p.shown[k]! - k + reorder) * step;
			n += p.samples.count;
		}
		const runs = runLength(frames, (i) => offsets[i]!);
		tables.push(list('ctts', runs.length / 8, runs));
	}
	const sizes = Buffer.concat(pieces.map((p) => numbers(p.sizes)));
	const { moov: b, box: trak } = first.trak;
	const index = (base: number, wide: boolean): Buffer => {
		const stbl = box(
			'stbl',
			...tables,
			...order(chunkBoxes(video, base, wide), box('stsz', u32(0, 0, frames), sizes)),
		);
		const mdia = need(b, trak, 'mdia');
		const minf = rebuilt(b, need(b, mdia, 'minf'), { stbl });
		const pictureTrak = box(
			'trak',
			tkhd(first.trak, 1, pictureMs),
			box('edts', list('elst', 1, u32(pictureMs, reorder * step, 0x10000))),
			rebuilt(b, mdia, { mdhd: mdhd(scale, frames * step, mdhdOf(first.trak).language), minf }),
		);
		const matrix = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
		const length = Math.max(pictureMs, sound?.ms ?? 0);
		return box(
			'moov',
			box(
				'mvhd',
				u32(0, 0, 0, MOVIE_SCALE, length, 0x10000, 0x1000000, 0, 0),
				matrix,
				u32(0, 0, 0, 0, 0, 0, sound ? 3 : 2),
			),
			pictureTrak,
			...(sound ? [sound.trak(chunkBoxes(audio, base, wide))] : []),
		);
	};
	const wide = first.ftyp.length + media + 48 * frames + (o.sound ? 32 * audio.length : 0) + (64 << 20) > U32;
	const head = first.ftyp.length + index(0, wide).length + (wide ? 16 : 8);
	const mdat = Buffer.alloc(wide ? 16 : 8);
	mdat.writeUInt32BE(wide ? 1 : media + 8, 0);
	mdat.write('mdat', 4, 'latin1');
	if (wide) mdat.writeBigUInt64BE(BigInt(media + 16), 8);

	const out = await open(o.output, 'w');
	try {
		await out.truncate(head + media);
		await writeAt(out, Buffer.concat([first.ftyp, index(head, wide), mdat]), 0);
		const buffers: Buffer[] = [];
		const all: { file: string; crc: number | null; piece: number; copies: typeof soundCopies }[] = jobs.map((j) => ({
			...j,
			file: pieces[j.piece]!.file,
			crc: o.pieces[j.piece]!.crc,
		}));
		if (o.sound !== null) all.unshift({ file: o.sound, crc: null, piece: -1, copies: soundCopies });
		await lanes(all, LANES, o.signal, async (job) => {
			const buf = buffers.pop() ?? Buffer.allocUnsafe(BLOCK);
			const crc = await copyRanges(job.file, out, buf, head, job.copies, job.crc !== null, o.signal);
			if (job.crc !== null && crc !== job.crc) throw new DamagedPieceError(job.piece);
			buffers.push(buf);
		});
	} finally {
		await out.close();
	}
	return frames;
}

/** Copies ascending ranges of a file into `out`; the checksum of the whole file when it is asked for. */
async function copyRanges(
	file: string,
	out: FileHandle,
	buf: Buffer,
	head: number,
	copies: readonly { from: number; bytes: number; at: number }[],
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
				if (z > a) await writeAt(out, part.subarray(a - at, z - at), head + r.at + a - r.from);
				if (r.from + r.bytes > stop) break;
			}
			at = stop;
		}
		return crc;
	} finally {
		await fh.close();
	}
}

/** `stsc`, `stsz` and the chunk offsets in the order FFmpeg writes them. */
const order = ([stsc, offsets]: Buffer[], stsz: Buffer): Buffer[] => [stsc!, stsz, offsets!];

function videoDescription(entry: Buffer, media: number, frames: number, fps: Rate): Buffer {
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
	trak: (chunks: Buffer[]) => Buffer;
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
		trak: ([stsc, offsets]) => {
			const stbl = rebuilt(b, need(b, minf, 'stbl'), { stsc: stsc!, stco: offsets!, co64: offsets! });
			return rebuilt(b, from.box, {
				tkhd: tkhd(from, 2, ms),
				edts,
				mdia: rebuilt(b, mdia, { minf: rebuilt(b, minf, { stbl }) }),
			});
		},
	};
}

/** Runs `work` on every item, `n` at a time; the first failure stops the rest and is thrown when none runs. */
async function lanes<T>(
	items: readonly T[],
	n: number,
	signal: AbortSignal | undefined,
	work: (item: T) => Promise<void>,
): Promise<void> {
	let next = 0;
	const failures: unknown[] = [];
	const lane = async () => {
		while (!failures.length && next < items.length)
			try {
				signal?.throwIfAborted();
				await work(items[next++]!);
			} catch (e) {
				failures.push(e);
			}
	};
	await Promise.all(Array.from({ length: Math.min(n, items.length) }, lane));
	if (failures.length) throw failures[0];
}
