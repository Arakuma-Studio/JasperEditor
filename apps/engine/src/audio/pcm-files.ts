// Decoded audio on disk: interleaved f32le samples and a 16-byte footer (`JPCM1`, the number of samples), so a file
// cut short by a crash is known and made again. Written under a temporary name and renamed. The native engine reads and
// writes the same files (native/audio, files.rs); the cache kind `audio-pcm` (cache/layout.ts) bounds them.
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { endianness } from 'node:os';
import { dirname, join } from 'node:path';

/** The cache's own limit for decoded audio (6 hours of stereo); the least recently used sources go first. */
export const PCM_CACHE_BYTES = 8 * 1024 ** 3;
const FOOTER_BYTES = 16;
const LITTLE_ENDIAN = endianness() === 'LE';
let writes = 0;

/** File `k` of the decoded audio `key` in `dir`. */
export function pcmPath(dir: string, key: string, k: number): string {
	return join(dir, key, `${k}.f32`);
}

/** Bytes of decoded audio in `dir`. */
export async function pcmBytes(dir: string): Promise<number> {
	const files = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
	const sizes = files.map((f) =>
		f.isFile()
			? stat(join(f.parentPath, f.name)).then(
					(s) => s.size,
					() => 0,
				)
			: 0,
	);
	return (await Promise.all(sizes)).reduce((sum, n) => sum + n, 0);
}

type Handle = Awaited<ReturnType<typeof open>>;

/** The number of samples of a complete file, else null; one that is counts as used now (the oldest are removed first). */
async function framesOf(f: Handle): Promise<number | null> {
	const { size } = await f.stat();
	if (size < FOOTER_BYTES) return null;
	const b = Buffer.alloc(FOOTER_BYTES);
	await f.read(b, 0, FOOTER_BYTES, size - FOOTER_BYTES);
	if (b.toString('latin1', 0, 8) !== 'JPCM1\0\0\0') return null;
	await f.utimes(new Date(), new Date()).catch(() => undefined);
	return Number(b.readBigUInt64LE(8));
}

async function using<T>(path: string, run: (f: Handle) => Promise<T | null>): Promise<T | null> {
	try {
		const f = await open(path, 'r');
		try {
			return await run(f);
		} finally {
			await f.close();
		}
	} catch {
		return null;
	}
}

/** Whether `path` is a complete file. */
export async function pcmReady(path: string): Promise<boolean> {
	return (await using(path, framesOf)) !== null;
}

/** Samples `[from, from + n)` of a file, interleaved (fewer at its end); null: no complete file of `channels`. */
export function readPcm(
	path: string,
	channels: number,
	from = 0,
	n = Infinity,
): Promise<Float32Array | null> {
	return using(path, async (f) => {
		const frames = await framesOf(f);
		const frame = channels * 4;
		if (frames === null || (await f.stat()).size !== frames * frame + FOOTER_BYTES) return null;
		const out = new Float32Array(Math.max(0, Math.min(n, frames - from)) * channels);
		const bytes = Buffer.from(out.buffer);
		const { bytesRead } = await f.read(bytes, 0, bytes.length, from * frame);
		if (bytesRead !== bytes.length) return null;
		if (!LITTLE_ENDIAN) bytes.swap32();
		return out;
	});
}

/** Makes a file: `write` puts its samples into the path it is given, `frames` of them (null: as many as there are). */
export async function writePcm(
	path: string,
	channels: number,
	frames: number | null,
	write: (tmp: string) => Promise<unknown>,
): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}-${Date.now()}-${++writes}.partial`;
	try {
		await write(tmp);
		const f = await open(tmp, 'a');
		try {
			const have = (await f.stat()).size / (channels * 4);
			if (!Number.isInteger(have) || (frames !== null && have !== frames))
				throw new Error('decoded audio of another length');
			const footer = Buffer.alloc(FOOTER_BYTES);
			footer.write('JPCM1', 0, 'latin1');
			footer.writeBigUInt64LE(BigInt(have), 8);
			await f.write(footer);
		} finally {
			await f.close();
		}
		await rename(tmp, path);
	} catch (e) {
		await rm(tmp, { force: true });
		throw e;
	}
}
