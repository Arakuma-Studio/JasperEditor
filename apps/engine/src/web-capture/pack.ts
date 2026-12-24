// Chrome's PNG → a stored picture, on worker threads: the painted box, premultiplied, compressed. Chrome keeps its
// surfaces premultiplied and divides by alpha only to write the PNG; multiplying again gives back exactly the bytes it
// had (|error| <= alpha / 510 < 0.5 before rounding; the test goes through every pair).
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { ExportWorkerPool } from '../export/worker-pool.ts';

/** 0 = the pixels as they are, 1 = one zstd frame with a content checksum. */
export type PictureCodec = 0 | 1;

export type PackedPicture = {
	/** The painted box in the frame; `w` = `h` = 0 for an empty picture. */
	x: number;
	y: number;
	w: number;
	h: number;
	codec: PictureCodec;
	data: Uint8Array;
};

type Request =
	| { png: Uint8Array; width: number; height: number }
	| { stored: PackedPicture; width: number; height: number };
type Reply = { ok: true; picture?: PackedPicture; frame?: Uint8Array } | { ok: false; message: string };

/**
 * Plain JS (a worker's `eval` source). Rows are unfiltered in 32-bit words where Chrome's fast encoder is used (filter
 * "up" on every row); other filters go byte by byte.
 */
const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const zlib = require('node:zlib');
const ZSTD = typeof zlib.zstdCompressSync === 'function'
	? { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1, [zlib.constants.ZSTD_c_checksumFlag]: 1 } } : null;
function chunks(png) {
	if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(4) !== 0x0d0a1a0a) throw new Error('not a PNG');
	const idat = [];
	let head = null;
	for (let p = 8; p + 12 <= png.length; ) {
		const n = png.readUInt32BE(p), type = png.readUInt32BE(p + 4);
		if (p + 12 + n > png.length) throw new Error('the PNG is cut short');
		if (type === 0x49484452) head = { w: png.readUInt32BE(p + 8), h: png.readUInt32BE(p + 12), depth: png[p + 16], color: png[p + 17], interlace: png[p + 20] };
		else if (type === 0x49444154) idat.push(png.subarray(p + 8, p + 8 + n));
		p += 12 + n;
	}
	if (!head || head.depth !== 8 || (head.color !== 6 && head.color !== 2) || head.interlace) throw new Error('unexpected PNG format');
	return { ...head, idat };
}
function pack(png, width, height) {
	const { w, h, color, idat } = chunks(png);
	if (w !== width || h !== height) throw new Error('the picture is ' + w + 'x' + h + ', not ' + width + 'x' + height);
	const bpp = color === 6 ? 4 : 3, stride = w * bpp;
	const size = (stride + 1) * h;
	const raw = zlib.inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { chunkSize: size + 64, maxOutputLength: size });
	if (raw.length !== size) throw new Error('the PNG is cut short');
	const out = new Uint32Array(w * h);
	const row = new Uint8Array(w * 4 + 8), row32 = new Uint32Array(row.buffer, 0, w);
	const prev = new Uint8Array(w * 4 + 8), prev32 = new Uint32Array(prev.buffer, 0, w);
	let x0 = w, x1 = -1, y0 = -1, y1 = -1;
	for (let y = 0; y < h; y++) {
		const at = y * (stride + 1), filter = raw[at];
		row.set(raw.subarray(at + 1, at + 1 + stride));
		if (filter === 2 && bpp === 4) {
			for (let x = 0; x < w; x++) {
				const a = row32[x], b = prev32[x];
				if (a !== 0) prev32[x] = ((a & 0x7f7f7f7f) + (b & 0x7f7f7f7f)) ^ ((a ^ b) & 0x80808080);
			}
		} else {
			// (prev is the row above until the end; one loop per filter: a test per byte costs more than the filter)
			if (filter === 1) for (let i = bpp; i < stride; i++) row[i] += row[i - bpp];
			else if (filter === 2) for (let i = 0; i < stride; i++) row[i] += prev[i];
			else if (filter === 3) for (let i = 0; i < stride; i++) row[i] += ((i < bpp ? 0 : row[i - bpp]) + prev[i]) >> 1;
			else if (filter === 4) for (let i = 0; i < stride; i++) {
				const left = i < bpp ? 0 : row[i - bpp], up = prev[i], corner = i < bpp ? 0 : prev[i - bpp];
				const p = left + up - corner;
				const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - corner);
				row[i] += pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
			} else if (filter !== 0) throw new Error('unexpected PNG filter');
			prev.set(row.subarray(0, stride));
		}
		const o = y * w;
		if (bpp === 3) {
			for (let x = 0, i = 0; x < w; x++, i += 3) out[o + x] = 0xff000000 | (prev[i + 2] << 16) | (prev[i + 1] << 8) | prev[i];
			continue;
		}
		let painted = false;
		for (let x = 0; x < w; x++) {
			let v = prev32[x];
			const a = v >>> 24;
			if (a === 0) continue;
			if (a !== 255) {
				let t = (v & 255) * a + 128;
				const r = (t + (t >> 8)) >> 8;
				t = ((v >> 8) & 255) * a + 128;
				const g = (t + (t >> 8)) >> 8;
				t = ((v >> 16) & 255) * a + 128;
				v = (a << 24) | (((t + (t >> 8)) >> 8) << 16) | (g << 8) | r;
			}
			out[o + x] = v;
			painted = true;
			if (x < x0) x0 = x;
			if (x > x1) x1 = x;
		}
		if (painted) { if (y0 < 0) y0 = y; y1 = y; }
	}
	// (a picture without an alpha channel is opaque everywhere)
	if (bpp === 3) x0 = y0 = 0, x1 = w - 1, y1 = h - 1;
	if (y0 < 0) return { x: 0, y: 0, w: 0, h: 0, codec: 0, data: new Uint8Array(0) };
	const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
	const bytes = Buffer.from(out.buffer);
	let crop = bytes;
	if (cw !== w || ch !== h) {
		crop = Buffer.allocUnsafeSlow(cw * ch * 4);
		for (let y = 0; y < ch; y++) bytes.copy(crop, y * cw * 4, ((y + y0) * w + x0) * 4, ((y + y0) * w + x0 + cw) * 4);
	}
	if (!ZSTD) return { x: x0, y: y0, w: cw, h: ch, codec: 0, data: new Uint8Array(crop) };
	return { x: x0, y: y0, w: cw, h: ch, codec: 1, data: new Uint8Array(zlib.zstdCompressSync(crop, ZSTD)) };
}
/** A stored picture as a whole frame with straight alpha (what ffmpeg's encoders take). */
function unpack(p, width, height) {
	const frame = new Uint32Array(width * height);
	const size = p.w * p.h * 4;
	if (size === 0) return new Uint8Array(frame.buffer);
	const data = p.codec === 1 ? zlib.zstdDecompressSync(p.data, { maxOutputLength: size }) : p.data;
	if (data.length !== size) throw new Error('a picture has the wrong size');
	const px = new Uint32Array(new Uint8Array(data).buffer);
	for (let y = 0, i = 0; y < p.h; y++) {
		let o = (p.y + y) * width + p.x;
		for (let x = 0; x < p.w; x++, i++, o++) {
			const v = px[i], a = v >>> 24;
			if (a === 255 || a === 0) { frame[o] = v; continue; }
			const half = a >> 1;
			const r = ((v & 255) * 255 + half) / a | 0, g = (((v >> 8) & 255) * 255 + half) / a | 0, b = (((v >> 16) & 255) * 255 + half) / a | 0;
			frame[o] = (a << 24) | (b << 16) | (g << 8) | r;
		}
	}
	return new Uint8Array(frame.buffer);
}
parentPort.on('message', (m) => {
	try {
		if (m.stored) {
			const frame = unpack(m.stored, m.width, m.height);
			parentPort.postMessage({ ok: true, frame }, [frame.buffer]);
			return;
		}
		const picture = pack(Buffer.from(m.png.buffer, m.png.byteOffset, m.png.byteLength), m.width, m.height);
		parentPort.postMessage({ ok: true, picture }, [picture.data.buffer]);
	} catch (e) {
		parentPort.postMessage({ ok: false, message: String((e && e.message) || e) });
	}
});
`;

export class PicturePacker {
	private readonly pool: ExportWorkerPool<Request, Reply>;

	constructor(workers: number) {
		const n = Math.max(1, Math.min(workers, availableParallelism()));
		this.pool = new ExportWorkerPool('web-capture', n, () => new Worker(WORKER_SOURCE, { eval: true }));
	}

	get size(): number {
		return this.pool.size;
	}

	async pack(png: Uint8Array, width: number, height: number): Promise<PackedPicture> {
		// (a copy: `png` is a view of the whole message it came in, which would go along)
		const own = new Uint8Array(png);
		const reply = await this.pool.run({ png: own, width, height }, [own.buffer]);
		if (!reply.ok || !reply.picture)
			throw new Error(`Chrome's picture cannot be read: ${reply.ok ? 'no answer' : reply.message}`);
		return reply.picture;
	}

	/** The whole `width` × `height` frame of a stored picture: RGBA with straight alpha, as Chrome's PNG had it. */
	async straight(stored: PackedPicture, width: number, height: number): Promise<Uint8Array> {
		const reply = await this.pool.run({ stored, width, height });
		if (!reply.ok || !reply.frame)
			throw new Error(`Damaged frame store: ${reply.ok ? 'no answer' : reply.message}`);
		return reply.frame;
	}

	close(): Promise<void> {
		return this.pool.close();
	}
}
