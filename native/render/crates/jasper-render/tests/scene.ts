// Frames whose pixels are known, one feature of the contract each (expected values in `render.rs`):
// `node --experimental-transform-types scene.ts > scene.bin`
import {
	EMPTY,
	type FrameRecord,
	type PassRecord,
	type PassShape,
	type RangeTables,
	RangeWriter,
	type SourceDef,
	sourceRef,
} from '../../../../../packages/frame-program/src/index.ts';

const S = 64;
const head =
	'#version 300 es\nprecision highp float;\nprecision highp sampler3D;\nprecision highp sampler2DArray;\nin vec2 v_uv;\nout vec4 o;\n';
const programs = [
	{
		fragment: `${head}uniform vec4 u_color; uniform float u_more; void main() { o = u_color + vec4(vec3(u_more), 0.0); }`,
	},
	{ fragment: `${head}uniform sampler2D u_in; void main() { o = texture(u_in, v_uv); }` },
	{
		fragment: `${head}uniform sampler2DArray u_l; void main() { o = vec4(texture(u_l, vec3(v_uv, v_uv.x < 0.5 ? 0.0 : 1.0)).rgb, 1.0); }`,
	},
	{
		fragment: `${head}uniform sampler3D u_lut; uniform int u_i[2]; void main() { o = vec4(texelFetch(u_lut, ivec3(u_i[0], 0, u_i[1]), 0).rgb, 1.0); }`,
	},
	{
		fragment: `${head}uniform sampler2D u_in; void main() { o = vec4(textureLod(u_in, v_uv, 1.0).rgb, 1.0); }`,
	},
	{
		// Two instances: the upper and the lower left quarter.
		vertex: `#version 300 es
void main() { vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1); gl_Position = vec4(q.x - 1.0, q.y - 1.0 + float(gl_InstanceID), 0.0, 1.0); }`,
		fragment: '#version 300 es\nprecision highp float; out vec4 o; void main() { o = vec4(0.25); }',
	},
];
const shape = (program: number, x: Partial<PassShape>): PassShape => ({
	program,
	format: 'rgba8',
	blend: 'replace',
	samplers: [],
	uniforms: [],
	label: `p${program}`,
	...x,
});
const color = { name: 'u_color', type: 'vec4', count: 1 } as const;
const input = { name: 'u_in', filter: 'linear' } as const;
const shapes = [
	shape(0, { uniforms: [color, { name: 'u_more', type: 'float', count: 1 }] }), // 0 fill
	shape(0, { uniforms: [color], blend: 'over' }), // 1 fill over: must not see the u_more of shape 0
	shape(1, { samplers: [input], blend: 'add' }), // 2 copy, added
	shape(2, { samplers: [{ name: 'u_l', dim: 'array', filter: 'nearest', layers: 2 }] }), // 3
	shape(3, {
		samplers: [{ name: 'u_lut', dim: '3d', filter: 'nearest' }],
		uniforms: [{ name: 'u_i', type: 'int', count: 2 }],
	}), // 4
	shape(4, { samplers: [{ ...input, mips: true }] }), // 5
	shape(5, { blend: 'add' }), // 6
	shape(0, { uniforms: [color], blend: 'max', format: 'rgba16f' }), // 7
];
const texel = (...v: number[]) => Uint8Array.from(v.flatMap((x) => [x, x, x, 255]));
const lut = new Float32Array(24).map((_, i) => (Math.floor(i / 3) === 5 ? 0.6 : 0));
const data = [{ bytes: texel(0, 255, 255, 0) }, { bytes: new Uint8Array(lut.buffer) }];
const sources: SourceDef[] = [
	{ kind: 'texels', format: 'rgba8', data: 0, width: 2, height: 2, opaque: true },
	{ kind: 'lut3d', size: 2, data: 1, width: 2, height: 2, opaque: true },
	{ kind: 'solid', color: [0.4, 0.4, 0.4, 1], width: 1, height: 1, opaque: true },
];

let keys = 0;
const pass = (shape: number, values: number[], x: Partial<PassRecord> = {}): PassRecord => ({
	shape,
	width: S,
	height: S,
	region: [0, 0, S, S],
	base: EMPTY,
	inputs: [],
	values: Float32Array.from(values),
	draw: [3, 1],
	key: ++keys,
	...x,
});
const gray = (v: number, a = 1) => [v, v, v, a];
const use = (source: number) => ({ source, pick: 'nearest', index: 0, time: 0 }) as const;
const frames: FrameRecord[] = [];
const frame = (passes: PassRecord[], output: number, x: Partial<FrameRecord> = {}) =>
	frames.push({ frame: frames.length, same: false, sources: [], passes, output, unsupported: [], ...x });

const under = pass(0, [...gray(0.1), 0.1]);
const quarter = pass(1, gray(0.5, 0.5), { region: [-9, 0, 41, 32], base: 0 });
const added = (y: number) => pass(2, [], { region: [0, y, 32, 32], base: 1, inputs: [0] });
frame([under, quarter, added(32)], 2); // 0: the base is still read afterwards
frame([], EMPTY, { same: true }); // 1
frame([under, quarter, added(0)], 2); // 2: results kept from frame 0
frame([pass(3, [], { inputs: [EMPTY, sourceRef(0)] })], 0, { sources: [use(3)] }); // 3, a source that arrives with its frame
const ints = new Float32Array(2);
new Int32Array(ints.buffer).set([1, 1]);
frame([pass(4, [], { inputs: [sourceRef(0)], values: ints })], 0, { sources: [use(1)] }); // 4
frame([pass(5, [], { inputs: [sourceRef(0)] })], 0, { sources: [use(0)] }); // 5
frame([pass(6, [], { draw: [3, 2], region: [0, 0, S, 48], base: EMPTY })], 0); // 6
frame([], sourceRef(0), { sources: [use(2)] }); // 7
frame([], EMPTY); // 8
frame(
	[
		pass(7, gray(0.3)),
		pass(7, gray(0.8), { base: 0, region: [0, 0, 32, S] }),
		pass(7, gray(0.1), { base: 1 }),
	],
	2,
); // 9

const tables: RangeTables = { programs, shapes, sources, data, meshes: [], bakes: [] };
const writer = new RangeWriter(tables);
process.stdout.write(
	writer.head({
		version: 1,
		width: S,
		height: S,
		scale: 1,
		sequence: { id: 's', width: S, height: S },
		fps: { num: 25, den: 1 },
		start: 0,
		end: frames.length,
	}),
);
for (const f of frames) {
	if (f.frame === 3) {
		data.push({ bytes: texel(51, 51, 51, 51), transient: true } as (typeof data)[number]);
		sources.push({ kind: 'texels', format: 'rgba8', data: 2, width: 2, height: 2, opaque: true });
	}
	for (const bytes of writer.frame(f)) process.stdout.write(bytes);
}
process.stdout.write(writer.end());
