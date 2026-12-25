// The frames of one captured page on disk: distinct pictures and a table frame → picture. The byte format is the
// contract with the native renderer: docs/wp-notes/web-capture.md "Frame store". `pictures.bin` only grows and
// `index.bin` is replaced whole, so a reader that opened an index can use it while the capture goes on.
import { type FileHandle, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import type { PackedPicture, PictureCodec } from './pack.ts';

const MAGIC = 0x4643574a; // "JWCF", little endian
export const FRAME_STORE_VERSION = 1;
const HEADER_BYTES = 64;
const PICTURE_BYTES = 48;
const DIGEST_BYTES = 16;
/** Every picture starts at a multiple of this in `pictures.bin`. */
const ALIGN = 8;
export const NO_PICTURE = 0xffffffff;
/** An hour at 240 frames per second; the table is allocated from this number. */
const MAX_FRAMES = 864_000;
const MAX_SIDE = 16_384;

export type StoreShape = {
	width: number;
	height: number;
	fps: { num: number; den: number };
	/** Frames of the whole composition, captured or not. */
	frameCount: number;
};

export type StoredPicture = {
	offset: number;
	size: number;
	codec: PictureCodec;
	x: number;
	y: number;
	w: number;
	h: number;
	/** Two pictures of a store with the same digest have the same pixels. */
	digest: string;
};

export type StoreIndex = StoreShape & {
	/** Bytes of `pictures.bin` the index covers; what lies behind them belongs to a capture that did not finish. */
	dataBytes: number;
	/** Picture of each frame, `NO_PICTURE` = not captured. */
	frames: Uint32Array;
	pictures: StoredPicture[];
};

const tableBytes = (frames: number) => Math.ceil((frames * 4) / 8) * 8;

export function encodeIndex(s: StoreIndex): Buffer {
	const b = Buffer.alloc(HEADER_BYTES + tableBytes(s.frameCount) + s.pictures.length * PICTURE_BYTES);
	b.writeUInt32LE(MAGIC, 0);
	b.writeUInt32LE(FRAME_STORE_VERSION, 4);
	b.writeUInt32LE(s.width, 8);
	b.writeUInt32LE(s.height, 12);
	b.writeUInt32LE(s.frameCount, 16);
	b.writeUInt32LE(s.pictures.length, 20);
	b.writeBigUInt64LE(BigInt(s.dataBytes), 24);
	b.writeUInt32LE(s.fps.num, 32);
	b.writeUInt32LE(s.fps.den, 36);
	for (let i = 0; i < s.frameCount; i++) b.writeUInt32LE(s.frames[i]!, HEADER_BYTES + i * 4);
	let p = HEADER_BYTES + tableBytes(s.frameCount);
	for (const pic of s.pictures) {
		b.writeBigUInt64LE(BigInt(pic.offset), p);
		for (const [i, v] of [pic.size, pic.codec, pic.x, pic.y, pic.w, pic.h].entries())
			b.writeUInt32LE(v, p + 8 + i * 4);
		b.write(pic.digest, p + 32, DIGEST_BYTES, 'hex');
		p += PICTURE_BYTES;
	}
	return b;
}

/** Reads an index; throws when a number in it does not hold (a damaged or foreign file). */
export function decodeIndex(b: Buffer): StoreIndex {
	const bad = (what: string) => new Error(`Damaged frame store: ${what}`);
	if (b.length < HEADER_BYTES || b.readUInt32LE(0) !== MAGIC) throw bad('not an index');
	if (b.readUInt32LE(4) !== FRAME_STORE_VERSION) throw bad(`version ${b.readUInt32LE(4)}`);
	const [width, height, frameCount, count] = [8, 12, 16, 20].map((o) => b.readUInt32LE(o)) as [
		number,
		number,
		number,
		number,
	];
	const dataBytes = Number(b.readBigUInt64LE(24));
	const fps = { num: b.readUInt32LE(32), den: b.readUInt32LE(36) };
	if (!width || !height || width > MAX_SIDE || height > MAX_SIDE) throw bad(`size ${width}x${height}`);
	if (!frameCount || frameCount > MAX_FRAMES || !fps.num || !fps.den) throw bad('frame table');
	if (!Number.isSafeInteger(dataBytes)) throw bad('data size');
	const at = HEADER_BYTES + tableBytes(frameCount);
	if (b.length !== at + count * PICTURE_BYTES) throw bad('length');
	const frames = new Uint32Array(frameCount);
	for (let i = 0; i < frameCount; i++) {
		const f = b.readUInt32LE(HEADER_BYTES + i * 4);
		if (f !== NO_PICTURE && f >= count) throw bad(`picture ${f} of frame ${i}`);
		frames[i] = f;
	}
	const pictures: StoredPicture[] = [];
	for (let i = 0; i < count; i++) {
		const p = at + i * PICTURE_BYTES;
		const [size, codec, x, y, w, h] = [8, 12, 16, 20, 24, 28].map((o) => b.readUInt32LE(p + o)) as [
			number,
			number,
			number,
			number,
			number,
			number,
		];
		const offset = Number(b.readBigUInt64LE(p));
		if (codec > 1 || (codec === 0 && size !== w * h * 4)) throw bad(`picture ${i}`);
		if (x + w > width || y + h > height || offset + size > dataBytes) throw bad(`picture ${i}`);
		pictures.push({
			offset,
			size,
			codec: codec as PictureCodec,
			x,
			y,
			w,
			h,
			digest: b.toString('hex', p + 32, p + 32 + DIGEST_BYTES),
		});
	}
	return { width, height, fps, frameCount, dataBytes, frames, pictures };
}

const sameShape = (a: StoreShape, b: StoreShape) =>
	a.width === b.width &&
	a.height === b.height &&
	a.frameCount === b.frameCount &&
	a.fps.num === b.fps.num &&
	a.fps.den === b.fps.den;

type Decompress = (
	b: Uint8Array,
	o: { maxOutputLength: number },
	done: (e: Error | null, r: Buffer) => void,
) => void;
/** Node.js 22.15 and newer (the type definitions are older). */
const zstdDecompress = (zlib as unknown as { zstdDecompress?: Decompress }).zstdDecompress;

/** Picture `p` of the store file `path`, as it is stored. */
export async function readPicture(path: string, p: StoredPicture): Promise<PackedPicture> {
	const data = Buffer.alloc(p.size);
	const f = await open(path, 'r');
	try {
		const { bytesRead } = await f.read(data, 0, p.size, p.offset);
		if (bytesRead !== p.size) throw new Error('Damaged frame store: a picture is cut short');
	} finally {
		await f.close();
	}
	const { x, y, w, h, codec } = p;
	return { x, y, w, h, codec, data };
}

/** One store of a directory. One writer at a time (`WebCaptureService` serialises them by key). */
export class FrameStore {
	private readonly byDigest = new Map<string, number>();
	private writing: FileHandle | null = null;
	private opening: Promise<FileHandle> | null = null;
	private flushed = true;
	private failed: Error | null = null;
	/** Nothing of `dir` is used. */
	private readonly empty: boolean;

	private constructor(
		readonly dir: string,
		readonly index: StoreIndex,
	) {
		this.empty = index.pictures.length === 0;
		for (const [i, p] of index.pictures.entries()) this.byDigest.set(p.digest, i);
	}

	/** The store of `dir`; a missing, damaged or differently shaped one starts empty. */
	static async open(dir: string, shape: StoreShape): Promise<FrameStore> {
		if (
			!Number.isInteger(shape.frameCount) ||
			shape.frameCount < 1 ||
			shape.frameCount > MAX_FRAMES ||
			shape.width > MAX_SIDE ||
			shape.height > MAX_SIDE
		)
			throw new RangeError(
				`A capture of ${shape.frameCount} frames of ${shape.width}x${shape.height} is too large`,
			);
		const found = await FrameStore.load(dir);
		if (found && sameShape(found.index, shape)) return found;
		return new FrameStore(dir, {
			...shape,
			fps: { ...shape.fps },
			dataBytes: 0,
			frames: new Uint32Array(shape.frameCount).fill(NO_PICTURE),
			pictures: [],
		});
	}

	/** The store of `dir`, null when there is none that can be read. */
	static async load(dir: string): Promise<FrameStore | null> {
		try {
			const index = decodeIndex(await readFile(join(dir, 'index.bin')));
			if ((await stat(join(dir, 'pictures.bin'))).size < index.dataBytes) return null;
			return new FrameStore(dir, index);
		} catch {
			return null;
		}
	}

	/** The file of the pictures. */
	get file(): string {
		return join(this.dir, 'pictures.bin');
	}

	has(frame: number): boolean {
		return (this.index.frames[frame] ?? NO_PICTURE) !== NO_PICTURE;
	}

	pictureOf(digest: string): number | undefined {
		return this.byDigest.get(digest);
	}

	/** Adds a picture (or finds the one with its digest) and returns its number. */
	async add(digest: string, p: PackedPicture): Promise<number> {
		const known = this.byDigest.get(digest);
		if (known !== undefined) return known;
		const { index } = this;
		// (aligned: a reader may map the file and use uncompressed pixels where they are)
		const picture: StoredPicture = {
			offset: Math.ceil(index.dataBytes / ALIGN) * ALIGN,
			size: p.data.length,
			codec: p.codec,
			x: p.x,
			y: p.y,
			w: p.w,
			h: p.h,
			digest,
		};
		// Taken before the write: pictures arrive from several pages at once.
		index.dataBytes = picture.offset + p.data.length;
		const n = index.pictures.push(picture) - 1;
		this.byDigest.set(digest, n);
		this.flushed = false;
		try {
			const f = await this.handle();
			for (let at = 0; at < p.data.length; )
				at += (await f.write(p.data, at, p.data.length - at, picture.offset + at)).bytesWritten;
		} catch (e) {
			this.failed ??= e as Error;
			throw e;
		}
		return n;
	}

	setFrame(frame: number, picture: number): void {
		this.index.frames[frame] = picture;
		this.flushed = false;
	}

	/** Makes what was added readable. Every `add` must have finished; after one that failed the old index stays. */
	async flush(): Promise<void> {
		if (this.failed) throw this.failed;
		if (this.flushed) return;
		this.flushed = true;
		// (a composition whose every picture is empty has no bytes, but the file exists)
		await (await this.handle()).datasync();
		const tmp = join(this.dir, 'index.bin.part');
		const f = await open(tmp, 'w');
		try {
			await f.writeFile(encodeIndex(this.index));
			await f.datasync();
		} finally {
			await f.close();
		}
		await rename(tmp, join(this.dir, 'index.bin'));
	}

	async close(): Promise<void> {
		const f = this.writing;
		this.writing = this.opening = null;
		await f?.close();
	}

	/** A picture as it is stored. */
	async packed(n: number): Promise<PackedPicture> {
		const p = this.index.pictures[n];
		if (!p) throw new RangeError(`The store has no picture ${n}`);
		return readPicture(this.file, p);
	}

	/** The pixels of a picture: `w * h` RGBA, premultiplied. */
	async pixels(n: number): Promise<Buffer> {
		const p = await this.packed(n);
		const size = p.w * p.h * 4;
		let out = Buffer.from(p.data.buffer, p.data.byteOffset, p.data.length);
		if (p.codec === 1) {
			if (!zstdDecompress) throw new Error('This Node.js cannot read zstd (22.15 and newer can)');
			out = await promisify(zstdDecompress)(p.data, { maxOutputLength: Math.max(1, size) });
		}
		if (out.length !== size) throw new Error('Damaged frame store: a picture has the wrong size');
		return out;
	}

	async remove(): Promise<void> {
		await this.close();
		await rm(this.dir, { recursive: true, force: true });
	}

	private handle(): Promise<FileHandle> {
		this.opening ??= (async () => {
			await mkdir(this.dir, { recursive: true });
			const path = this.file;
			// Written from the start again: an index left there describes other bytes.
			if (this.empty) await rm(join(this.dir, 'index.bin'), { force: true });
			// (`r+` does not create the file, `a` does not write at a position)
			await (await open(path, 'a')).close();
			this.writing = await open(path, 'r+');
			return this.writing;
		})();
		return this.opening;
	}
}
