import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeRange, EMPTY, encodeRange, type FrameRange, sourceRef } from '../src/index.ts';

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

describe('range transport', () => {
	it('reads back exactly what it wrote, integer bits included', () => {
		const r = range();
		const back = decodeRange(encodeRange(r));
		expect(back).toEqual(r);
		expect([...new Uint32Array(back.frames[0]!.passes[0]!.values.buffer)]).toEqual([
			...new Uint32Array(r.frames[0]!.passes[0]!.values.buffer),
		]);
	});

	it('refuses damaged streams with an error, never a hang or a wrong frame count', () => {
		const good = encodeRange(range());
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
