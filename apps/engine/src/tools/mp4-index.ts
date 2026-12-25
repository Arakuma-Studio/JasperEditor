// The frame index of an ISO BMFF file (MP4, MOV, M4V) read from its `moov` box: the presentation time and the sync
// flag of every sample of the first video track, without demuxing a packet or decoding a frame (a 40-minute 60 fps
// recording takes ≈ 10 ms instead of the seconds ffprobe needs). The times are the ones FFmpeg's demuxer gives the
// packets. A file with anything FFmpeg would time or drop differently — fragments, edit lists that trim or delay,
// recovery-point sample groups, samples past the end of the file — returns null, and the caller asks ffprobe.
import { type FileHandle, open } from 'node:fs/promises';

export type Mp4VideoIndex = {
	/** Presentation time (seconds, on the file's timeline) of every sample, in decode order. */
	times: Float64Array;
	/** 1 for the samples a decoder can start at. */
	key: Uint8Array;
	/** Every sample is a sync sample (intra-only codecs). */
	allKey: boolean;
};

/** A larger `moov` (≈ 10 M samples) is left to ffprobe: it would be held in memory. */
const MAX_MOOV_BYTES = 256 * 1024 * 1024;
const MAX_SAMPLES = 20_000_000;
/** Boxes looked at per level: a damaged file must not keep the walk going. */
const MAX_BOXES = 10_000;
/** Frames past the end of the edit list accepted at the end of a file (OBS leaves its last reordered one there). */
const MAX_LATE = 16;

type Box = { type: string; body: Buffer };

/** The child boxes of `b` from `from`; null when a size runs past the end. */
function children(b: Buffer, from = 0): Box[] | null {
	const out: Box[] = [];
	let pos = from;
	while (pos + 8 <= b.length) {
		let size = b.readUInt32BE(pos);
		let head = 8;
		if (size === 1) {
			if (pos + 16 > b.length) return null;
			size = Number(b.readBigUInt64BE(pos + 8));
			head = 16;
		} else if (size === 0) {
			// a QuickTime atom list may end with 32 zero bits
			if (b.readUInt32BE(pos + 4) === 0) break;
			size = b.length - pos;
		}
		if (size < head || pos + size > b.length || out.length >= MAX_BOXES) return null;
		out.push({
			type: b.toString('latin1', pos + 4, pos + 8),
			body: b.subarray(pos + head, pos + size),
		});
		pos += size;
	}
	return out;
}

const find = (boxes: readonly Box[] | null, type: string): Buffer | null =>
	boxes?.find((b) => b.type === type)?.body ?? null;

/** Entries of a table box (version/flags, count, `width` bytes each); null when the box is shorter than its count. */
function table(b: Buffer | null, width: number): { n: number; at: (i: number) => number } | null {
	if (!b || b.length < 8) return null;
	const n = b.readUInt32BE(4);
	if (n > MAX_SAMPLES || 8 + n * width > b.length) return null;
	return { n, at: (i) => 8 + i * width };
}

/** The whole `moov` box and whether the file is fragmented; null when there is none within bounds. */
async function readMoov(fh: FileHandle, size: number): Promise<Buffer | null> {
	const head = Buffer.alloc(16);
	let pos = 0;
	for (let i = 0; i < MAX_BOXES && pos + 8 <= size; i++) {
		const { bytesRead } = await fh.read(head, 0, 16, pos);
		if (bytesRead < 8) return null;
		let len = head.readUInt32BE(0);
		let skip = 8;
		if (len === 1) {
			if (bytesRead < 16) return null;
			len = Number(head.readBigUInt64BE(8));
			skip = 16;
		} else if (len === 0) len = size - pos;
		if (len < skip) return null;
		const type = head.toString('latin1', 4, 8);
		if (i === 0 && !/^(ftyp|moov|mdat|free|skip|wide|pnot)$/.test(type)) return null;
		if (type === 'moof') return null;
		if (type === 'moov') {
			if (len > MAX_MOOV_BYTES || pos + len > size) return null;
			const body = Buffer.alloc(len - skip);
			let off = 0;
			while (off < body.length) {
				const r = await fh.read(body, off, body.length - off, pos + skip + off);
				if (r.bytesRead === 0) return null;
				off += r.bytesRead;
			}
			return body;
		}
		pos += len;
	}
	return null;
}

/** `[timescale]` of an mdhd / mvhd box. */
function timescaleOf(b: Buffer | null): number | null {
	if (!b || b.length < 24) return null;
	const ts = b.readUInt32BE(b[0] === 1 ? 20 : 12);
	return ts > 0 ? ts : null;
}

/** The only edit of a track, null when the edit list is anything else; undefined without a list. */
function singleEdit(trak: readonly Box[]): { duration: number; mediaTime: number } | null | undefined {
	const elst = find(children(find(trak, 'edts') ?? Buffer.alloc(0)), 'elst');
	if (!elst) return undefined;
	const v1 = elst[0] === 1;
	const t = table(elst, v1 ? 20 : 12);
	if (t?.n !== 1) return null;
	const at = t.at(0);
	const duration = v1 ? Number(elst.readBigUInt64BE(at)) : elst.readUInt32BE(at);
	const mediaTime = v1 ? Number(elst.readBigInt64BE(at + 8)) : elst.readInt32BE(at + 4);
	const rate = elst.readUInt32BE(at + (v1 ? 16 : 8));
	return rate === 0x10000 ? { duration, mediaTime } : null;
}

/** Whether the last chunk's samples end inside the file (a truncated copy keeps its index). */
function samplesInFile(stbl: readonly Box[], count: number, sizeOf: (i: number) => number, size: number) {
	const co64 = find(stbl, 'co64');
	const offsets = table(co64 ?? find(stbl, 'stco'), co64 ? 8 : 4);
	const stscBox = find(stbl, 'stsc');
	const stsc = table(stscBox, 12);
	const box = co64 ?? find(stbl, 'stco');
	if (!offsets?.n || !box || !stsc?.n || !stscBox) return false;
	const chunk = (i: number) =>
		co64 ? Number(box.readBigUInt64BE(offsets.at(i))) : box.readUInt32BE(offsets.at(i));
	let before = 0;
	for (let i = 0; i < stsc.n; i++) {
		const first = stscBox.readUInt32BE(stsc.at(i));
		const per = stscBox.readUInt32BE(stsc.at(i) + 4);
		const next = i + 1 < stsc.n ? stscBox.readUInt32BE(stsc.at(i + 1)) : offsets.n;
		if (next < first || next > offsets.n + 1) return false;
		// the samples of every chunk but the last one
		before += per * (next - first);
	}
	if (before >= count) return false;
	let end = chunk(offsets.n - 1);
	for (let i = before; i < count; i++) end += sizeOf(i);
	return end <= size;
}

/** The index of the first video track of a `moov` body; `size` is the file's length. */
export function parseMp4VideoIndex(moov: Buffer, size: number): Mp4VideoIndex | null {
	const top = children(moov);
	if (!top || top.some((b) => b.type === 'mvex' || b.type === 'cmov')) return null;
	const movieScale = timescaleOf(find(top, 'mvhd'));
	for (const t of top) {
		if (t.type !== 'trak') continue;
		const trak = children(t.body);
		const mdia = children(find(trak, 'mdia') ?? Buffer.alloc(0));
		const hdlr = find(mdia, 'hdlr');
		if (!trak || !mdia || !hdlr || hdlr.length < 12) return null;
		if (hdlr.toString('latin1', 8, 12) !== 'vide') continue;
		const scale = timescaleOf(find(mdia, 'mdhd'));
		const stbl = children(find(children(find(mdia, 'minf') ?? Buffer.alloc(0)), 'stbl') ?? Buffer.alloc(0));
		if (!scale || !movieScale || !stbl) return null;
		// samples FFmpeg marks as keyframes besides `stss`
		if (stbl.some((b) => b.type === 'stps')) return null;
		if (stbl.some((b) => b.type === 'sbgp' && /^(rap |sync)$/.test(b.body.toString('latin1', 4, 8))))
			return null;

		const stsz = find(stbl, 'stsz');
		if (!stsz || stsz.length < 12) return null;
		const fixed = stsz.readUInt32BE(4);
		const n = stsz.readUInt32BE(8);
		if (n === 0 || n > MAX_SAMPLES || (fixed === 0 && 12 + n * 4 > stsz.length)) return null;
		const sizeOf = (i: number) => fixed || stsz.readUInt32BE(12 + i * 4);
		if (!samplesInFile(stbl, n, sizeOf, size)) return null;

		const sttsBox = find(stbl, 'stts');
		const stts = table(sttsBox, 8);
		if (!stts || !sttsBox) return null;
		const cts = new Float64Array(n);
		let k = 0;
		let dts = 0;
		for (let i = 0; i < stts.n; i++) {
			const run = sttsBox.readUInt32BE(stts.at(i));
			const delta = sttsBox.readUInt32BE(stts.at(i) + 4);
			if (run > n - k || delta > 0x7fffffff) return null;
			for (let j = 0; j < run; j++) {
				cts[k++] = dts;
				dts += delta;
			}
		}
		if (k !== n) return null;
		// version 1 offsets are signed (OBS writes them); without an edit FFmpeg then shifts the whole track
		let negative = false;
		const cttsBox = find(stbl, 'ctts');
		if (cttsBox) {
			const ctts = table(cttsBox, 8);
			if (!ctts) return null;
			k = 0;
			for (let i = 0; i < ctts.n; i++) {
				const run = cttsBox.readUInt32BE(ctts.at(i));
				const offset = cttsBox.readInt32BE(ctts.at(i) + 4);
				if (run > n - k) return null;
				if (offset < 0) negative = true;
				for (let j = 0; j < run; j++) cts[k++]! += offset;
			}
			if (k !== n) return null;
		}

		const key = new Uint8Array(n);
		const stssBox = find(stbl, 'stss');
		if (stssBox) {
			const stss = table(stssBox, 4);
			if (!stss?.n) return null;
			for (let i = 0; i < stss.n; i++) {
				const s = stssBox.readUInt32BE(stss.at(i));
				if (s < 1 || s > n) return null;
				key[s - 1] = 1;
			}
		} else key.fill(1);
		const edit = singleEdit(trak);
		// (signed offsets without an edit: FFmpeg shifts the whole track)
		if (edit === null || (negative && !edit)) return null;
		let shift = 0;
		if (edit) {
			let lo = Number.POSITIVE_INFINITY;
			for (const c of cts) if (c < lo) lo = c;
			if (edit.mediaTime !== lo) return null;
			const end = edit.mediaTime + (edit.duration / movieScale) * scale;
			let late = 0;
			for (let i = 0; i < n; i++)
				// a few last frames at or past the end stay in FFmpeg's packets (it only does not show them)
				if (cts[i]! >= end && (key[i] === 1 || ++late > MAX_LATE)) return null;
			shift = lo;
		}
		const times = cts;
		for (let i = 0; i < n; i++) times[i] = (cts[i]! - shift) / scale;
		return { times, key, allKey: !stssBox || key.every((x) => x === 1) };
	}
	return null;
}

/** Reads the first video track's index of a file; null when the file has none this reader is sure about. */
export async function readMp4VideoIndex(path: string): Promise<Mp4VideoIndex | null> {
	const fh = await open(path, 'r');
	try {
		const { size } = await fh.stat();
		const moov = await readMoov(fh, size);
		return moov ? parseMp4VideoIndex(moov, size) : null;
	} finally {
		await fh.close();
	}
}
