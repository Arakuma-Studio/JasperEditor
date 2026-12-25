import { type FrameRecord, type RangeTables, sourceRef, type VideoColor } from '@jasper/frame-program';
import { Uploader } from '../src/decode/upload.ts';
import { Display } from '../src/gl/display.ts';
import { Executor, RangeState } from '../src/gl/executor.ts';
import { toRgb } from '../src/gl/yuv.ts';

type Input = { planes: number[]; w: number; h: number; alpha: boolean; color: VideoColor };

declare global {
	var toPixels: (o: Input) => Promise<number[]>;
	/** The first pixel of one frame drawn from a stand-in, and again when its picture is there. */
	var standInThenRight: () => number[][];
	/** The canvas after a half-transparent frame and after an empty one. */
	var shown: (open: boolean) => number[][];
}
globalThis.toPixels = async ({ planes, w, h, alpha, color }) => {
	const x = new Executor(document.createElement('canvas').getContext('webgl2')!);
	const f = new VideoFrame(Uint8Array.from(planes), {
		format: alpha ? 'I420A' : 'I420',
		codedWidth: w,
		codedHeight: h,
		timestamp: 0,
	});
	const p = await new Uploader(x).planes(f);
	return [...x.read(toRgb(x, p, color, 0, { alpha: alpha ? 'straight' : 'none', invert: false }))];
};

globalThis.standInThenRight = () => {
	const gl = document.createElement('canvas').getContext('webgl2')!;
	const x = new Executor(gl);
	const plain = (...rgba: number[]) => {
		const t = x.textures.take(1, 1, gl.RGBA8);
		gl.bindTexture(gl.TEXTURE_2D, t.t);
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.from(rgba));
		return t;
	};
	const [small, right] = [plain(255, 0, 0, 255), plain(0, 255, 0, 255)];
	const fragment = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_in;
out vec4 o_color;
void main() { o_color = texelFetch(u_in, ivec2(0), 0); }
`;
	const tables = {
		programs: [{ fragment }],
		shapes: [
			{
				program: 0,
				format: 'rgba8',
				blend: 'replace',
				samplers: [{ name: 'u_in', filter: 'nearest' }],
				uniforms: [],
				label: 'layer',
			},
		],
		sources: [{ kind: 'image', mediaId: 'm' }],
		data: [],
		bakes: [],
		meshes: [],
	} as unknown as RangeTables;
	const rec: FrameRecord = {
		frame: 0,
		same: false,
		sources: [{ source: 0, pick: 'nearest', index: 0, time: 0 }],
		passes: [
			{
				shape: 0,
				width: 1,
				height: 1,
				region: [0, 0, 1, 1],
				base: -1,
				inputs: [sourceRef(0)],
				values: new Float32Array(),
				draw: [3, 1],
				key: 1,
			},
		],
		output: 0,
		unsupported: [],
	};
	const state = new RangeState(tables);
	return [
		[...x.read(x.draw(state, rec, { get: () => small, loose: true })!)],
		[...x.read(x.draw(state, rec, { get: () => right })!)],
	];
};

globalThis.shown = (open) => {
	const canvas = new OffscreenCanvas(1, 1);
	const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true })!;
	const x = new Executor(gl);
	const t = x.textures.take(1, 1, gl.RGBA8);
	gl.bindTexture(gl.TEXTURE_2D, t.t);
	gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, Uint8Array.of(100, 0, 0, 128));
	const display = new Display(x);
	return [t, null].map((tex) => {
		display.show(canvas, tex, { width: 1, height: 1, lut: null, open });
		const px = new Uint8Array(4);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		return [...px];
	});
};
