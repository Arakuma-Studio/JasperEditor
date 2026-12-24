// The super-resolution model with the pixel work around it in the same graph: 16-bit interleaved RGB goes in and comes
// out, so the provider that runs the model (a GPU, or the CPU's threads) also converts, resizes and mixes, and
// JavaScript only moves bytes. Standard ONNX operators around the unchanged nodes of the model.
import {
	bytes,
	FLOAT,
	FLOAT16,
	fields,
	floatPort,
	floats,
	halfGraph,
	node,
	port,
	UINT16,
} from './onnx-proto.ts';

/** A resize of the lines: `to` samples from `from`, with their matrix (`resampleMatrix`). */
export type Columns = { from: number; to: number; matrix: Float32Array };

/**
 * Inputs of the graph: `rgb` (1 × height × width × 3); `rows` with `resize` and `baseRows` with `mix`, the matrices
 * that make the output rows from the rows of the model and of the input. Output: `rgbOut`.
 *
 * `resize`: the model's result to another width. `mix`: `amount` of the model with 1 − `amount` of the input resized;
 * both are clamped first (a Lanczos kernel overshoots). `half`: the model computes in half precision (about twice as
 * fast on a GPU), when it is made of operators known to allow it.
 */
export function srGraph(
	model: Uint8Array,
	opts: { half?: boolean; resize?: Columns | null; mix?: { amount: number; base: Columns } | null },
): Buffer {
	const top = fields(model);
	const graph = top.find((f) => f.field === 7);
	if (!graph) throw new Error('not an ONNX model');
	const inside = fields(graph.body);
	const nameOf = (field: number) => {
		const ports = inside.filter((f) => f.field === field);
		const name = ports[0] && fields(ports[0].body).find((f) => f.field === 1);
		if (!name || ports.length !== 1) throw new Error('the model needs one input and one output');
		return Buffer.from(name.body).toString('utf8');
	};
	const half = opts.half ? halfGraph(inside) : null;
	const input = half ? 'jasper_input' : nameOf(11);
	const { resize, mix } = opts;
	const scalar = (name: string, v: number) => floats(name, [], Float32Array.of(v));
	const before = [
		node('Cast', ['rgb'], 'jasper_float', { to: FLOAT }),
		node('Mul', ['jasper_float', 'jasper_unit'], 'jasper_unitary'),
		node('Transpose', ['jasper_unitary'], input, { perm: [0, 3, 1, 2] }),
		...(half ? [node('Cast', [input], nameOf(11), { to: FLOAT16 })] : []),
	];
	const after: Buffer[] = [];
	const constants = [scalar('jasper_unit', 1 / 65535), scalar('jasper_zero', 0), scalar('jasper_one', 1)];
	const ports = [port(11, 'rgb', UINT16, [1, 'h', 'w', 3])];
	const resized = (from: string, name: string, c: Columns, rows: string) => {
		const turned = new Float32Array(c.matrix.length);
		for (let i = 0; i < c.to; i++)
			for (let k = 0; k < c.from; k++) turned[k * c.to + i] = c.matrix[i * c.from + k]!;
		constants.push(floats(`${name}_columns`, [c.from, c.to], turned));
		ports.push(floatPort(11, rows, [`${rows}_out`, `${rows}_in`]));
		after.push(node('MatMul', [from, `${name}_columns`], `${name}_wide`));
		after.push(node('MatMul', [rows, `${name}_wide`], name));
		return name;
	};
	const clamped = (from: string) => {
		after.push(node('Clip', [from, 'jasper_zero', 'jasper_one'], `${from}_clamped`));
		return `${from}_clamped`;
	};
	let x = nameOf(12);
	if (half) {
		after.push(node('Cast', [x], 'jasper_output', { to: FLOAT }));
		x = 'jasper_output';
	}
	if (resize) x = resized(x, 'jasper_resized', resize, 'rows');
	x = clamped(x);
	if (mix) {
		const base = clamped(resized(input, 'jasper_base', mix.base, 'baseRows'));
		constants.push(scalar('jasper_amount', mix.amount), scalar('jasper_rest', 1 - mix.amount));
		after.push(node('Mul', [x, 'jasper_amount'], 'jasper_model_part'));
		after.push(node('Mul', [base, 'jasper_rest'], 'jasper_base_part'));
		after.push(node('Add', ['jasper_model_part', 'jasper_base_part'], 'jasper_mixed'));
		x = 'jasper_mixed';
	}
	constants.push(scalar('jasper_codes', 65535), scalar('jasper_half', 0.5));
	after.push(
		node('Mul', [x, 'jasper_codes'], 'jasper_scaled'),
		node('Add', ['jasper_scaled', 'jasper_half'], 'jasper_rounded'),
		node('Transpose', ['jasper_rounded'], 'jasper_rows', { perm: [0, 2, 3, 1] }),
		node('Cast', ['jasper_rows'], 'rgbOut', { to: UINT16 }),
	);
	const nodes = half ?? inside.filter((f) => f.field === 1 || f.field === 5).map((f) => f.all);
	// (13, the types of values inside, would name the old precision)
	const rest = inside.filter((f) => ![1, 5, 11, 12, 13].includes(f.field)).map((f) => f.all);
	return Buffer.concat([
		...top.filter((f) => f !== graph).map((f) => f.all),
		bytes(
			7,
			...before,
			...nodes,
			...after,
			...rest,
			...constants,
			...ports,
			port(12, 'rgbOut', UINT16, [1, 'outH', 'outW', 3]),
		),
	]);
}
