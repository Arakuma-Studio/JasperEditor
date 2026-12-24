// The byte form of a frame range, for the native process. It is a stream: tables grow as the planner meets new things, and
// frames follow, so the reader starts drawing before the range is planned.
//
// Everything is little-endian and 4-byte aligned. A stream is a sequence of chunks:
//   u32 kind, u32 byteLength, payload (byteLength bytes, padded with zeros to a multiple of 4)
//   1 HEAD   JSON `RangeHeader`; the first chunk
//   2 TABLES JSON `{programs?, shapes?, sources?, bakes?, meshes?, refusals?}`: arrays to APPEND to the tables of those names
//   3 DATA   u32 flags (1 = transient), then the bytes of the next `DataBlock`
//   4 FRAME  a frame record, below
//   5 END    u32 number of frames; the last chunk. A stream without it is incomplete
// FRAME, in 32-bit words:
//   i32 frame, u32 flags (1 = same as the previous frame), i32 output, u32 sources, u32 passes, u32 refusals
//   per source:  u32 source, i32 index (-1 with `at`), u32 pick (0 nearest, 1 at), i64 time (low word first)
//   per pass:    u32 shape, u32 width, u32 height, i32 region x, y, width, height, i32 base,
//                u32 vertices, u32 instances, u64 key (low word first),
//                i32 inputs × n, 32-bit values × m   (n and m follow from the shape)
//                and for a shape with `list`: u32 draws, then per draw: u32 shape, i32 mesh,
//                i32 viewport x, y, width, height, i32 inputs × n, 32-bit values × m (of the shape of the draw)
//   per refusal: u32 index into the `refusals` table
import {
	type DataBlock,
	DRAW_LIST_VERSION,
	type DrawRecord,
	FRAME_PROGRAM_VERSION,
	type FrameRange,
	type FrameRecord,
	type PassRecord,
	type PassShape,
	type RangeHeader,
	type RangeTables,
	type Refusal,
	type SourceUse,
	type UniformType,
} from './contract.ts';

// Standard in browsers, workers and Node; the package's type library has neither DOM nor Node.
declare const TextEncoder: new () => { encode(text: string): Uint8Array };
declare const TextDecoder: new () => { decode(bytes: Uint8Array): string };

export const CHUNK = { head: 1, tables: 2, data: 3, frame: 4, end: 5 } as const;

/** 32-bit words of one element of a uniform type. */
export const UNIFORM_WORDS: Readonly<Record<UniformType, number>> = {
	float: 1,
	vec2: 2,
	vec3: 3,
	vec4: 4,
	mat3: 9,
	mat4: 16,
	int: 1,
	bool: 1,
	ivec2: 2,
	ivec3: 3,
	ivec4: 4,
};
/** Resources a record of this shape lists. */
export const shapeInputs = (s: PassShape): number =>
	s.samplers.reduce((n, x) => n + (x.dim === 'array' ? (x.layers ?? 0) : 1), 0);
/** Words of `PassRecord.values` for this shape. */
export const shapeWords = (s: PassShape): number =>
	s.uniforms.reduce((n, u) => n + UNIFORM_WORDS[u.type] * u.count, 0);

const HEAD_WORDS = 6;
const SOURCE_WORDS = 5;
const PASS_WORDS = 12;
const DRAW_WORDS = 6;
const HIGH = 2 ** 32;

/** Writes one range. Every method returns the bytes to send, in order. */
export class RangeWriter {
	private sent = { programs: 0, shapes: 0, sources: 0, bakes: 0, meshes: 0, data: 0 };
	private refusals = new Map<string, number>();
	private fresh: Refusal[] = [];
	private frames = 0;

	constructor(private tables: RangeTables) {}

	head(header: RangeHeader): Uint8Array {
		return json(CHUNK.head, header);
	}

	/** The chunks of a frame: what the tables gained since the last call, then the record. */
	frame(record: FrameRecord): Uint8Array[] {
		const out: Uint8Array[] = [];
		const refusals = record.unsupported.map((r) => {
			const id = JSON.stringify(r);
			let i = this.refusals.get(id);
			if (i === undefined) {
				i = this.refusals.size;
				this.refusals.set(id, i);
				this.fresh.push(r);
			}
			return i;
		});
		const grown: Record<string, unknown[]> = {};
		for (const k of ['programs', 'shapes', 'sources', 'bakes', 'meshes'] as const) {
			if (this.tables[k].length > this.sent[k]) grown[k] = this.tables[k].slice(this.sent[k]);
			this.sent[k] = this.tables[k].length;
		}
		if (this.fresh.length) grown.refusals = this.fresh;
		this.fresh = [];
		for (; this.sent.data < this.tables.data.length; this.sent.data++)
			out.push(data(this.tables.data[this.sent.data]!));
		if (Object.keys(grown).length) out.push(json(CHUNK.tables, grown));
		out.push(this.record(record, refusals));
		this.frames++;
		return out;
	}

	end(): Uint8Array {
		return new Uint8Array(Uint32Array.of(CHUNK.end, 4, this.frames).buffer);
	}

	private record(r: FrameRecord, refusals: number[]): Uint8Array {
		let n = HEAD_WORDS + r.sources.length * SOURCE_WORDS + refusals.length;
		for (const p of r.passes) {
			n += PASS_WORDS + p.inputs.length + p.values.length;
			if (p.draws) for (const d of p.draws) n += DRAW_WORDS + d.inputs.length + d.values.length;
			if (p.draws) n++;
		}
		const u = new Uint32Array(2 + n);
		const f = new Float32Array(u.buffer);
		u[0] = CHUNK.frame;
		u[1] = n * 4;
		u[2] = r.frame;
		u[3] = r.same ? 1 : 0;
		u[4] = r.output;
		u[5] = r.sources.length;
		u[6] = r.passes.length;
		u[7] = refusals.length;
		let o = 2 + HEAD_WORDS;
		for (const s of r.sources) {
			u[o++] = s.source;
			u[o++] = s.index;
			u[o++] = s.pick === 'at' ? 1 : 0;
			u[o++] = s.time; // modulo 2^32: the low word of the two's complement
			u[o++] = Math.floor(s.time / HIGH);
		}
		const { shapes } = this.tables;
		const check = (p: { shape: number; inputs: readonly number[]; values: Float32Array }) => {
			const shape = shapes[p.shape]!;
			if (p.inputs.length !== shapeInputs(shape) || p.values.length !== shapeWords(shape))
				throw new Error(`frame ${r.frame}: a pass does not match its shape (${shape.label})`);
			return shape;
		};
		for (const p of r.passes) {
			if (!!check(p).list !== !!p.draws) throw new Error(`frame ${r.frame}: draws without a list`);
			u[o++] = p.shape;
			u[o++] = p.width;
			u[o++] = p.height;
			for (const x of p.region) u[o++] = x;
			u[o++] = p.base;
			u[o++] = p.draw[0];
			u[o++] = p.draw[1];
			u[o++] = p.key;
			u[o++] = Math.floor(p.key / HIGH);
			for (const x of p.inputs) u[o++] = x;
			f.set(p.values, o);
			o += p.values.length;
			if (!p.draws) continue;
			u[o++] = p.draws.length;
			for (const d of p.draws) {
				check(d);
				u[o++] = d.shape;
				u[o++] = d.mesh;
				for (const x of d.viewport) u[o++] = x;
				for (const x of d.inputs) u[o++] = x;
				f.set(d.values, o);
				o += d.values.length;
			}
		}
		for (const x of refusals) u[o++] = x;
		return new Uint8Array(u.buffer);
	}
}

function chunk(kind: number, prefix: number[], bytes: Uint8Array): Uint8Array {
	const length = prefix.length * 4 + bytes.length;
	const out = new Uint8Array(8 + Math.ceil(length / 4) * 4);
	new Uint32Array(out.buffer).set([kind, length, ...prefix]);
	out.set(bytes, 8 + prefix.length * 4);
	return out;
}
const json = (kind: number, value: unknown) =>
	chunk(kind, [], new TextEncoder().encode(JSON.stringify(value)));
const data = (d: DataBlock) => chunk(CHUNK.data, [d.transient ? 1 : 0], d.bytes);

/**
 * The whole stream of a range at once, every table before the first frame: an executor that frees transient data after the
 * next frame can only draw ranges of one frame written like this. `RangeWriter` writes along with the planner.
 */
export function encodeRange(range: FrameRange): Uint8Array {
	const w = new RangeWriter(range.tables);
	const parts = [w.head(range.header), ...range.frames.flatMap((f) => w.frame(f)), w.end()];
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

/** Reads a stream back: the reference for the native reader, and for passing ranges between threads. */
export function decodeRange(bytes: Uint8Array): FrameRange {
	const bad = (m: string): never => {
		throw new Error(`frame range: ${m}`);
	};
	// Words are read in place, so the stream must lie on a 4-byte boundary.
	const src = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
	if (src.length % 4) bad('truncated');
	const u = new Uint32Array(src.buffer, src.byteOffset, src.length / 4);
	const i32 = new Int32Array(src.buffer, src.byteOffset, src.length / 4);
	const f = new Float32Array(src.buffer, src.byteOffset, src.length / 4);
	const text = new TextDecoder();
	let header: RangeHeader | null = null;
	const tables: RangeTables = { programs: [], shapes: [], sources: [], data: [], bakes: [], meshes: [] };
	const refusals: Refusal[] = [];
	const frames: FrameRecord[] = [];
	const sizes: { inputs: number; words: number; list: boolean }[] = [];
	let done = false;
	let at = 0;
	while (at < u.length && !done) {
		if (at + 2 > u.length) bad('truncated chunk');
		const kind = u[at]!;
		const length = u[at + 1]!;
		const body = at + 2;
		const next = body + Math.ceil(length / 4);
		if (next > u.length) bad('truncated chunk');
		const payload = src.subarray(body * 4, body * 4 + length);
		if (kind === CHUNK.head) {
			header = JSON.parse(text.decode(payload)) as RangeHeader;
			if (header.version !== FRAME_PROGRAM_VERSION && header.version !== DRAW_LIST_VERSION)
				bad(`version ${header.version}`);
		} else if (!header) bad('no header');
		else if (kind === CHUNK.tables) {
			const t = JSON.parse(text.decode(payload)) as Partial<RangeTables> & { refusals?: Refusal[] };
			for (const k of ['programs', 'shapes', 'sources', 'bakes', 'meshes'] as const)
				for (const x of t[k] ?? []) (tables[k] as unknown[]).push(x);
			for (const s of t.shapes ?? [])
				sizes.push({ inputs: shapeInputs(s), words: shapeWords(s), list: !!s.list });
			refusals.push(...(t.refusals ?? []));
		} else if (kind === CHUNK.data)
			tables.data.push({ bytes: payload.slice(4), ...(u[body]! & 1 ? { transient: true } : {}) });
		else if (kind === CHUNK.frame) {
			let o = body;
			const need = (n: number) => (o + n > next ? bad('truncated frame') : undefined);
			need(HEAD_WORDS);
			const [frame, flags, output] = [i32[o]!, u[o + 1]!, i32[o + 2]!];
			const [ns, np, nr] = [u[o + 3]!, u[o + 4]!, u[o + 5]!];
			o += HEAD_WORDS;
			need(ns * SOURCE_WORDS);
			const sources: SourceUse[] = [];
			for (let i = 0; i < ns; i++, o += SOURCE_WORDS) {
				if (!tables.sources[u[o]!]) bad('unknown source');
				sources.push({
					source: u[o]!,
					index: i32[o + 1]!,
					pick: u[o + 2] ? 'at' : 'nearest',
					time: i32[o + 4]! * HIGH + u[o + 3]!,
				});
			}
			const passes: PassRecord[] = [];
			for (let i = 0; i < np; i++) {
				need(PASS_WORDS);
				const size = sizes[u[o]!] ?? bad('unknown pass shape');
				const p = o + PASS_WORDS;
				need(PASS_WORDS + size.inputs + size.words);
				passes.push({
					shape: u[o]!,
					width: u[o + 1]!,
					height: u[o + 2]!,
					region: [i32[o + 3]!, i32[o + 4]!, i32[o + 5]!, i32[o + 6]!],
					base: i32[o + 7]!,
					draw: [u[o + 8]!, u[o + 9]!],
					key: u[o + 11]! * HIGH + u[o + 10]!,
					inputs: Array.from(i32.subarray(p, p + size.inputs)),
					values: f.slice(p + size.inputs, p + size.inputs + size.words),
				});
				o = p + size.inputs + size.words;
				if (!size.list) continue;
				need(1);
				const draws: DrawRecord[] = [];
				for (let n = u[o++]!; n > 0; n--) {
					need(DRAW_WORDS);
					const own = sizes[u[o]!] ?? bad('unknown draw shape');
					const mesh = i32[o + 1]!;
					if (mesh !== -1 && !tables.meshes[mesh]) bad('unknown mesh');
					const d = o + DRAW_WORDS;
					need(DRAW_WORDS + own.inputs + own.words);
					draws.push({
						shape: u[o]!,
						mesh,
						viewport: [i32[o + 2]!, i32[o + 3]!, i32[o + 4]!, i32[o + 5]!],
						inputs: Array.from(i32.subarray(d, d + own.inputs)),
						values: f.slice(d + own.inputs, d + own.inputs + own.words),
					});
					o = d + own.inputs + own.words;
				}
				passes[passes.length - 1]!.draws = draws;
			}
			need(nr);
			const unsupported = Array.from(u.subarray(o, o + nr), (x) => refusals[x] ?? bad('unknown refusal'));
			frames.push({ frame, same: (flags & 1) === 1, sources, passes, output, unsupported });
		} else if (kind === CHUNK.end) {
			if (u[body] !== frames.length) bad('missing frames');
			done = true;
		} else bad(`unknown chunk ${kind}`);
		at = next;
	}
	if (!done || !header) return bad('incomplete stream');
	return { header, tables, frames };
}
