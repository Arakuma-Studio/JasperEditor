// Draw lists (version 2 of the contract) whose pixels are known (expected values in `render.rs`):
// `node --experimental-transform-types list.ts > list.bin`
import {
	type DrawRecord,
	EMPTY,
	type FrameRecord,
	type PassRecord,
	type PassShape,
	type RangeTables,
	RangeWriter,
	sourceRef,
} from '../../../../../packages/frame-program/src/index.ts';

const S = 64;
const head = '#version 300 es\nprecision highp float;\nin vec2 v_uv;\nout vec4 o;\n';
const solid = `#version 300 es
layout(location = 0) in vec3 a_position; uniform mat4 u_m; uniform vec4 u_color; flat out vec4 v_color;
void main() { v_color = u_color; gl_Position = u_m * vec4(a_position, 1.0); }`;
const programs = [
	{ fragment: `${head}uniform vec4 u_color; void main() { o = u_color; }` },
	{
		vertex: solid,
		fragment:
			'#version 300 es\nprecision highp float; flat in vec4 v_color; out vec4 o; void main() { o = v_color; }',
	},
	{
		fragment: `${head}uniform sampler2D u_color; uniform sampler2D u_depth; void main() { o = vec4(texture(u_color, v_uv).rgb + texture(u_depth, v_uv).r * 0.2, 1.0); }`,
	},
	{ fragment: `${head}uniform sampler2D u_in; void main() { o = texture(u_in, v_uv + 1.0); }` },
];
const color = { name: 'u_color', type: 'vec4', count: 1 } as const;
const placed = [{ name: 'u_m', type: 'mat4', count: 1 }, color] as const;
const shape = (program: number, x: Partial<PassShape>): PassShape => ({
	program,
	format: 'rgba8',
	blend: 'replace',
	samplers: [],
	uniforms: [],
	label: `s${program}`,
	...x,
});
const shapes = [
	shape(-1, { format: 'depth24', list: { samples: 1, depth: true } }), // 0
	shape(-1, { list: { samples: 4, depth: true } }), // 1
	shape(1, { format: 'depth24', uniforms: [...placed], draw: { depth: 'write' } }), // 2
	shape(0, { uniforms: [color], draw: { depth: 'none' } }), // 3
	shape(1, { uniforms: [...placed], draw: { depth: 'write' } }), // 4
	shape(1, { uniforms: [...placed], blend: 'over', draw: { depth: 'test' } }), // 5
	shape(2, {
		samplers: [
			{ name: 'u_color', filter: 'nearest' },
			{ name: 'u_depth', filter: 'nearest' },
		],
	}), // 6
	shape(-1, { list: { samples: 1, depth: false } }), // 7
	shape(3, { samplers: [{ name: 'u_in', filter: 'nearest', wrap: 'repeat' }], draw: { depth: 'none' } }), // 8
	shape(1, { uniforms: [...placed], draw: { depth: 'none' } }), // 9
];

const data: { bytes: Uint8Array; transient?: boolean }[] = [];
const block = (x: Float32Array | Uint32Array, transient = false) =>
	data.push({ bytes: new Uint8Array(x.buffer), ...(transient && { transient }) }) - 1;
/** A rectangle at one depth. */
const flat = (x0: number, x1: number, z: number, transient = false) => ({
	vertices: block(Float32Array.of(x0, -1, z, x1, -1, z, x0, 1, z, x1, 1, z), transient),
	stride: 3,
	attributes: [{ location: 0, size: 3 as const, offset: 0 }],
	indices: block(Uint32Array.of(0, 1, 2, 2, 1, 3), transient),
	count: 6,
});
const meshes = [flat(-1, 0, -0.5), flat(-1, 1, 0)];
const same = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const back = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0.9, 1];
const gray = (v: number, a = 1) => [v, v, v, a];
const draw = (shape: number, mesh: number, values: number[], x: Partial<DrawRecord> = {}): DrawRecord => ({
	shape,
	mesh,
	viewport: [0, 0, S, S],
	inputs: [],
	values: Float32Array.from(values),
	...x,
});
let keys = 0;
const pass = (shape: number, x: Partial<PassRecord>): PassRecord => ({
	shape,
	width: S,
	height: S,
	region: [0, 0, S, S],
	base: EMPTY,
	inputs: [],
	values: new Float32Array(0),
	draw: [3, 1],
	key: ++keys,
	...x,
});
const frames: FrameRecord[] = [];
const frame = (passes: PassRecord[], x: Partial<FrameRecord> = {}) =>
	frames.push({
		frame: frames.length,
		same: false,
		sources: [],
		passes,
		output: passes.length - 1,
		unsupported: [],
		...x,
	});

// 0: the depth of the left half is 0.25, elsewhere 1; in the colours the nearer mesh wins whatever the order, and a
// draw behind everything changes nothing. `over` fills the upper half of the target.
frame([
	pass(0, { draws: [draw(2, 0, [...same, ...gray(0)])] }),
	pass(1, {
		draws: [
			draw(3, -1, gray(0.2)),
			draw(4, 0, [...same, ...gray(0.6)]),
			draw(4, 1, [...same, ...gray(0.4)]),
			draw(5, 1, [...same, ...gray(0.25, 0.5)], { viewport: [32, 0, 32, 32] }),
			draw(4, 1, [...back, ...gray(1)]),
		],
	}),
	pass(6, { inputs: [1, 0] }),
]);
// 1: repeated texels under a mesh that lives for one frame.
const two = block(
	Uint8Array.of(0, 0, 0, 255, 102, 102, 102, 255, 204, 204, 204, 255, 51, 51, 51, 255) as never,
);
frame(
	[
		pass(7, {
			draws: [
				draw(8, -1, [], { inputs: [sourceRef(0)] }),
				draw(9, 2, [...same, ...gray(0.5)], { viewport: [0, 32, 64, 32] }),
			],
		}),
	],
	{
		sources: [{ source: 0, pick: 'nearest', index: 0, time: 0 }],
	},
);
// 2: the state a list leaves behind.
frame([pass(6, { inputs: [EMPTY, EMPTY] })]);

const tables: RangeTables = {
	programs,
	shapes,
	sources: [{ kind: 'texels', format: 'rgba8', data: two, width: 2, height: 2, opaque: true }],
	data,
	meshes,
	bakes: [],
};
const writer = new RangeWriter(tables);
process.stdout.write(
	writer.head({
		version: 2,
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
	if (f.frame === 1) meshes.push(flat(0, 1, 0, true));
	for (const bytes of writer.frame(f)) process.stdout.write(bytes);
}
process.stdout.write(writer.end());
