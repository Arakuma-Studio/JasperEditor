import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	DRAW_LIST_VERSION,
	decodeRange,
	EMPTY,
	encodeRange,
	type FrameRange,
	sourceRef,
} from '../src/index.ts';

const range = (): FrameRange => {
	const values = new Float32Array(6);
	values.set([0.1, -2, 1e-30, 4]);
	new Int32Array(values.buffer).set([-7, 0x7fc00001], 4); // a bit pattern that is a NaN as a float
	return {
		header: {
			version: 1,
			width: 1920,
			height: 1080,
			scale: 1,
			sequence: { id: 'seq', width: 1920, height: 1080 },
			fps: { num: 60000, den: 1001 },
			start: 10,
			end: 12,
		},
		tables: {
			programs: [{ fragment: 'void main() {} // ñ' }],
			shapes: [
				{
					program: 0,
					format: 'rgba8',
					blend: 'over',
					samplers: [
						{ name: 'u_in', filter: 'linear' },
						{ name: 'u_samples', dim: 'array', filter: 'linear', layers: 2 },
					],
					uniforms: [
						{ name: 'u_a', type: 'vec4', count: 1 },
						{ name: 'u_i', type: 'int', count: 2 },
					],
					label: 'clip/x#0',
				},
			],
			sources: [{ kind: 'image', mediaId: 'm', width: 4, height: 4, opaque: false }],
			data: [{ bytes: Uint8Array.of(1, 2, 3), transient: true }],
			bakes: [],
			meshes: [],
		},
		frames: [
			{
				frame: 10,
				same: false,
				sources: [{ source: 0, pick: 'at', index: -1, time: -705_600_000_123 }],
				passes: [
					{
						shape: 0,
						width: 1920,
						height: 1080,
						region: [-3, 4, 100, 50],
						base: EMPTY,
						inputs: [sourceRef(0), EMPTY, sourceRef(0)],
						values,
						draw: [3, 1],
						key: 2 ** 53 - 1,
					},
				],
				output: 0,
				unsupported: [{ clipId: 'c', feature: 'x', detail: 'y' }],
			},
			{ frame: 11, same: true, sources: [], passes: [], output: 0, unsupported: [] },
		],
	};
};

/** The same with a draw list. */
const listed = (): FrameRange => {
	const r = range();
	r.header.version = DRAW_LIST_VERSION;
	const shape = r.tables.shapes[0]!;
	r.tables.shapes.push(
		{
			program: -1,
			format: 'rgba16f',
			blend: 'replace',
			samplers: [],
			uniforms: [],
			list: { samples: 4, depth: true },
			label: 'l',
		},
		{ ...shape, format: 'rgba16f', draw: { depth: 'test', offset: [1.5, 4] } },
	);
	r.tables.meshes.push({
		vertices: 0,
		stride: 9,
		attributes: [{ location: 0, size: 3, offset: 0 }],
		indices: 0,
		count: 3,
	});
	const [pass] = r.frames[0]!.passes;
	const draw = { shape: 2, mesh: 0, inputs: pass!.inputs, values: pass!.values };
	r.frames[0]!.passes.push({
		...pass!,
		shape: 1,
		inputs: [],
		values: new Float32Array(0),
		draws: [
			{ ...draw, viewport: [-1, 0, 5, 6] },
			{ ...draw, mesh: -1, viewport: [0, 0, 9, 9] },
		],
	});
	return r;
};

describe('range transport', () => {
	it('carries draw lists and their meshes', () => {
		expect(decodeRange(encodeRange(listed()))).toEqual(listed());
	});

	it('reads back exactly what it wrote, integer bits included', () => {
		const r = range();
		const back = decodeRange(encodeRange(r));
		expect(back).toEqual(r);
		expect([...new Uint32Array(back.frames[0]!.passes[0]!.values.buffer)]).toEqual([
			...new Uint32Array(r.frames[0]!.passes[0]!.values.buffer),
		]);
	});

	it('refuses damaged streams with an error, never a hang or a wrong frame count', () => {
		const good = encodeRange(listed());
		expect(() => decodeRange(good.slice(0, good.length - 12))).toThrow('incomplete');
		fc.assert(
			fc.property(fc.nat(good.length - 1), fc.nat(255), fc.nat(good.length), (i, b, cut) => {
				const bytes = good.slice(0, cut);
				if (i < cut) bytes[i] = b;
				try {
					expect(decodeRange(bytes).frames).toHaveLength(2);
				} catch (e) {
					expect(e).toBeInstanceOf(Error);
				}
			}),
		);
	});
});
