// A tiny ONNX super-resolution model (S07:PST-034, tests; also the runtime self-test of ortProviders): a 1×1 convolution (3 → 12 channels) followed by
// DepthToSpace(2, CRD) = a 2× nearest-neighbour upscale. Written as raw protobuf so
// tests need no Python and no downloads. A few hundred bytes.

import { bytes, floatPort, floats, node, str, vint } from './onnx-proto.ts';

/** Builds the model bytes. The runtime uses it to probe execution providers. */
export function tinySrModel(): Uint8Array {
	const weights = new Float32Array(12 * 3);
	for (let c = 0; c < 3; c++) for (let s = 0; s < 4; s++) weights[(c * 4 + s) * 3 + c] = 1;
	return Buffer.concat([
		vint(1, 8),
		str(2, 'jasper-tests'),
		bytes(
			7,
			node('Conv', ['input', 'W'], 'c'),
			node('DepthToSpace', ['c'], 'output', { blocksize: 2, mode: 'CRD' }),
			str(2, 'tiny_sr'),
			floats('W', [12, 3, 1, 1], weights),
			floatPort(11, 'input', ['batch', 3, 'height', 'width']),
			floatPort(12, 'output', ['batch', 3, 'height2', 'width2']),
		),
		bytes(8, str(1, ''), vint(2, 17)),
	]);
}
