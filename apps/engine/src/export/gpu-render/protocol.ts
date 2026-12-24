// Messages of `jasper-render serve` (native/render/crates/jasper-render/src/serve.rs): u32 job, u32 kind, u32 length,
// then the bytes padded to 4, little-endian. The chunks of a frame range (frame-program's transport) are messages
// without their job number.
import { z } from 'zod';

/** `PROTOCOL` of serve.rs: a program of another number is an old or a newer build, and reads other messages. */
export const PROTOCOL = 1;

export const KIND = {
	setup: 16,
	stored: 18,
	scenes: 19,
	cancel: 32,
	hello: 64,
	progress: 65,
	file: 66,
	picture: 67,
	done: 68,
	failed: 69,
} as const;

/** A message without its job number. */
export function message(kind: number, body: unknown): Uint8Array {
	const bytes = new TextEncoder().encode(JSON.stringify(body));
	const out = new Uint8Array(8 + ((bytes.length + 3) & ~3));
	new Uint32Array(out.buffer, 0, 2).set([kind, bytes.length]);
	out.set(bytes, 8);
	return out;
}

/** Messages in one block, each with its job number. */
export function withJob(job: number, messages: readonly Uint8Array[]): Uint8Array {
	const out = new Uint8Array(messages.reduce((n, m) => n + 4 + m.length, 0));
	const words = new DataView(out.buffer);
	let at = 0;
	for (const m of messages) {
		words.setUint32(at, job, true);
		out.set(m, at + 4);
		at += 4 + m.length;
	}
	return out;
}

const Sizes = z.object({
	maxWidth: z.number(),
	maxHeight: z.number(),
	minWidth: z.number(),
	minHeight: z.number(),
});
const Part = z.object({ ok: z.boolean(), name: z.string().optional() });
export const HelloSchema = z.object({
	version: z.string(),
	protocol: z.number().optional(),
	cuda: Part,
	nvdec: Part,
	nvenc: Part,
	glNvidia: Part,
	glAny: Part,
	glSoftware: Part,
	/** Bytes of the card's memory. */
	gpuMemory: z.object({ total: z.number().nonnegative(), free: z.number().nonnegative() }).nullish(),
	/** Sizes the card encodes. */
	encoders: z.object({ h264: Sizes.nullish(), hevc: Sizes.nullish() }).optional(),
});
export type Hello = z.infer<typeof HelloSchema>;

export const FileSchema = z.object({
	path: z.string(),
	first: z.number().int(),
	frames: z.number().int().nonnegative(),
	bytes: z.number().nonnegative(),
});
export type FileEvent = z.infer<typeof FileSchema>;
export const ProgressSchema = z.object({ frames: z.number().int().nonnegative() });
export const ReportSchema = z.object({
	frames: z.number().int().nonnegative(),
	seconds: z.number().nonnegative(),
	encoder: z.string(),
	renderer: z.string(),
});
export type RenderReport = z.infer<typeof ReportSchema>;
export const FailureSchema = z.object({
	code: z.string(),
	message: z.string(),
	detail: z.string().nullish(),
	retryable: z.boolean().optional(),
});

/** A longer message is not one of ours: 16K x 16K RGBA8 and its header. */
const LONGEST = 16384 * 16384 * 4 + 64;

/** Cuts a stream into messages. `body` belongs to the receiver. */
export function messageReader(
	on: (job: number, kind: number, body: Buffer) => void,
	broken: (why: string) => void,
): (chunk: Buffer) => void {
	const head = Buffer.alloc(12);
	let into = head;
	let filled = 0;
	let dead = false;
	return (chunk) => {
		let at = 0;
		while (at < chunk.length && !dead) {
			const n = Math.min(chunk.length - at, into.length - filled);
			chunk.copy(into, filled, at, at + n);
			at += n;
			filled += n;
			if (filled < into.length) return;
			filled = 0;
			const length = head.readUInt32LE(8);
			if (into === head) {
				if (length > LONGEST) {
					dead = true;
					return broken(`a message of ${length} bytes`);
				}
				if (length) {
					into = Buffer.allocUnsafeSlow((length + 3) & ~3);
					continue;
				}
			}
			const body = into === head ? Buffer.alloc(0) : into.subarray(0, length);
			into = head;
			on(head.readUInt32LE(0), head.readUInt32LE(4), body);
		}
	};
}
