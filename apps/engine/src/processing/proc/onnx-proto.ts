// The part of the ONNX protobuf format (onnx.proto, Apache-2.0) jasper-proc writes: enough to make a small model or to
// put nodes around an existing one, without Python and without a dependency.

import { toHalf } from '../../tools/half.ts';

export const FLOAT = 1;
export const UINT16 = 4;
export const FLOAT16 = 10;

function varint(n: number | bigint): Uint8Array {
	let v = BigInt(n);
	const out: number[] = [];
	do {
		let b = Number(v & 0x7fn);
		v >>= 7n;
		if (v > 0n) b |= 0x80;
		out.push(b);
	} while (v > 0n);
	return Uint8Array.from(out);
}

export const vint = (field: number, v: number | bigint) => Buffer.concat([varint(field << 3), varint(v)]);
export const bytes = (field: number, ...parts: Uint8Array[]) => {
	const body = Buffer.concat(parts);
	return Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
};
export const str = (field: number, s: string) => bytes(field, Buffer.from(s, 'utf8'));

/** GraphProto.initializer: a float tensor. */
export function floats(name: string, dims: readonly number[], data: Float32Array): Buffer {
	return bytes(
		5,
		...dims.map((d) => vint(1, d)),
		vint(2, FLOAT),
		str(8, name),
		bytes(9, new Uint8Array(data.buffer, data.byteOffset, data.byteLength)),
	);
}

/** GraphProto.node: one output, attributes as `int`/`ints`/`string` AttributeProtos. */
export function node(
	op: string,
	inputs: readonly string[],
	output: string,
	attributes: Record<string, number | number[] | string> = {},
): Buffer {
	return bytes(
		1,
		...inputs.map((i) => str(1, i)),
		str(2, output),
		str(3, output),
		str(4, op),
		...Object.entries(attributes).map(([name, v]) =>
			typeof v === 'number'
				? bytes(5, str(1, name), vint(3, v), vint(20, 2))
				: typeof v === 'string'
					? bytes(5, str(1, name), str(4, v), vint(20, 3))
					: bytes(5, str(1, name), ...v.map((i) => vint(8, i)), vint(20, 7)),
		),
	);
}

/** GraphProto.input (11) or .output (12): a tensor of `type`, its dimensions fixed or named. */
export function port(field: 11 | 12, name: string, type: number, shape: ReadonlyArray<number | string>) {
	const dims = shape.map((d) => bytes(1, typeof d === 'number' ? vint(1, d) : str(2, d)));
	return bytes(field, str(1, name), bytes(2, bytes(1, vint(1, type), bytes(2, ...dims))));
}

export const floatPort = (field: 11 | 12, name: string, shape: ReadonlyArray<number | string>) =>
	port(field, name, FLOAT, shape);

/** The fields of a message with their bytes (key included), in order. */
export function fields(message: Uint8Array): Array<{ field: number; all: Uint8Array; body: Uint8Array }> {
	const out: Array<{ field: number; all: Uint8Array; body: Uint8Array }> = [];
	let at = 0;
	const read = () => {
		let v = 0n;
		for (let shift = 0n; ; shift += 7n) {
			const b = message[at++];
			if (b === undefined || shift > 63n) throw new Error('not an ONNX model');
			v |= BigInt(b & 0x7f) << shift;
			if (b < 0x80) return v;
		}
	};
	while (at < message.length) {
		const start = at;
		const key = Number(read());
		const wire = key & 7;
		let from = at;
		if (wire === 0) read();
		else {
			const length = wire === 2 ? Number(read()) : wire === 1 ? 8 : wire === 5 ? 4 : Number.NaN;
			from = at;
			at += length;
			if (!(at <= message.length)) throw new Error('not an ONNX model');
		}
		out.push({ field: key >> 3, all: message.subarray(start, at), body: message.subarray(from, at) });
	}
	return out;
}

/** A TensorProto of floats with half-precision values; another tensor as it is. */
function halfTensor(tensor: Uint8Array): Buffer {
	const parts = fields(tensor);
	const type = parts.find((f) => f.field === 2);
	if (type?.body[0] !== FLOAT) return Buffer.from(tensor);
	const values = parts.filter((f) => f.field === 9 || f.field === 4).map((f) => f.body);
	const raw = new Uint8Array(Buffer.concat(values));
	const half = toHalf(new Float32Array(raw.buffer));
	return Buffer.concat([
		...parts.filter((f) => ![2, 4, 9].includes(f.field)).map((f) => f.all),
		vint(2, FLOAT16),
		bytes(9, new Uint8Array(half.buffer)),
	]);
}

/** Operators that work the same on half-precision tensors and name no type themselves. */
const HALF_SAFE = [
	'Constant',
	'Conv',
	'Mul',
	'Add',
	'Sub',
	'Sigmoid',
	'Concat',
	'DepthToSpace',
	'Relu',
	'LeakyRelu',
	'PRelu',
];

/** The nodes and constants of a graph in half precision; null when it holds an operator this does not know. */
export function halfGraph(graph: ReturnType<typeof fields>): Buffer[] | null {
	const text = (b: Uint8Array | undefined) => Buffer.from(b ?? []).toString('utf8');
	const out: Buffer[] = [];
	for (const f of graph) {
		if (f.field === 5) out.push(bytes(5, halfTensor(f.body)));
		if (f.field !== 1) continue;
		const parts = fields(f.body);
		const op = text(parts.find((p) => p.field === 4)?.body);
		if (!HALF_SAFE.includes(op)) return null;
		if (op !== 'Constant') {
			out.push(Buffer.from(f.all));
			continue;
		}
		out.push(
			bytes(
				1,
				...parts.map((p) =>
					p.field === 5
						? bytes(5, ...fields(p.body).map((a) => (a.field === 5 ? bytes(5, halfTensor(a.body)) : a.all)))
						: p.all,
				),
			),
		);
	}
	return out;
}
