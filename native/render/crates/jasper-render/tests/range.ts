// Writes the range `transport.rs` reads, with the reference writer: `node --experimental-transform-types range.ts > range.bin`
import {
	EMPTY,
	encodeRange,
	type FrameRange,
	sourceRef,
} from '../../../../../packages/frame-program/src/index.ts';

const values = new Float32Array(6);
values.set([0.1, -2, 1e-30, 4]);
new Int32Array(values.buffer).set([-7, 0x7fc00001], 4); // a bit pattern that is a NaN as a float
const pass = {
	width: 64,
	height: 36,
	region: [-3, 4, 100, 50],
	base: EMPTY,
	draw: [3, 1],
	key: 2 ** 53 - 1,
} as const;
const color = { matrix: 'bt709', range: 'tv', siting: 'center', bitDepth: 8 } as const;
const range: FrameRange = {
	header: {
		version: 1,
		width: 64,
		height: 36,
		scale: 1,
		sequence: { id: 's', width: 64, height: 36 },
		fps: { num: 60000, den: 1001 },
		start: 10,
		end: 13,
	},
	tables: {
		programs: [{ fragment: 'void main() {} // ñ' }, { fragment: 'f', vertex: 'v' }],
		shapes: [
			{
				program: 0,
				format: 'rgba8',
				blend: 'over',
				samplers: [
					{ name: 'u_in', filter: 'linear', mips: true },
					{ name: 'u_samples', dim: 'array', filter: 'linear', layers: 2 },
					{ name: 'u_lut', dim: '3d', filter: 'nearest' },
				],
				uniforms: [
					{ name: 'u_a', type: 'vec4', count: 1 },
					{ name: 'u_i', type: 'int', count: 2 },
				],
				label: 'clip/x#0',
			},
			{
				program: 1,
				format: 'rgba16f',
				blend: 'replace',
				samplers: [{ name: 'u_in', filter: 'nearest' }],
				uniforms: [],
				label: 'y',
			},
		],
		sources: [
			{ kind: 'image', mediaId: 'm', width: 4, height: 4, opaque: false },
			{
				kind: 'video',
				mediaId: 'v',
				color,
				alpha: 'none',
				rotation: 90,
				store: 'rgba8',
				width: 64,
				height: 36,
				opaque: true,
			},
			{ kind: 'lut3d', size: 2, data: 0, width: 2, height: 2, opaque: true },
			{ kind: 'texels', format: 'rgba8', data: 1, width: 2, height: 1, opaque: true },
			{ kind: 'solid', color: [1, 0, 0, 1], width: 1, height: 1, opaque: true },
			{ kind: 'baked', bake: 0, key: 'k', frames: 2, width: 8, height: 8, opaque: false },
		],
		data: [
			{ bytes: new Uint8Array(96).fill(7) },
			{ bytes: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), transient: true },
		],
		meshes: [],
		bakes: [
			{
				key: 'k',
				producer: 'text',
				clipId: 'c',
				width: 8,
				height: 8,
				rect: [0, 0, 8, 8],
				scale: 1,
				frames: null,
				payload: { a: [1] },
			},
		],
	},
	frames: [
		{
			frame: 10,
			same: false,
			sources: [
				{ source: 1, pick: 'at', index: -1, time: -705_600_000_123 },
				{ source: 2, pick: 'nearest', index: 0, time: 0 },
				{ source: 3, pick: 'nearest', index: 0, time: 0 },
				{ source: 5, pick: 'nearest', index: 1, time: 0 },
			],
			passes: [
				{
					...pass,
					region: [-3, 4, 100, 50],
					draw: [3, 1],
					shape: 0,
					inputs: [sourceRef(0), EMPTY, sourceRef(3), sourceRef(1)],
					values,
				},
				{
					...pass,
					region: [0, 0, 64, 36],
					draw: [6, 1000],
					shape: 1,
					inputs: [0],
					values: new Float32Array(),
				},
			],
			output: 1,
			unsupported: [],
		},
		{ frame: 11, same: true, sources: [], passes: [], output: 0, unsupported: [] },
		{
			frame: 12,
			same: false,
			sources: [{ source: 4, pick: 'nearest', index: 0, time: 0 }],
			passes: [],
			output: sourceRef(0),
			unsupported: [{ clipId: 'c', feature: 'x', detail: 'y' }],
		},
	],
};
process.stdout.write(encodeRange(range));
