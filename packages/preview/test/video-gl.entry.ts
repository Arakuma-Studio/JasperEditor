import type { VideoColor } from '@jasper/frame-program';
import { Uploader } from '../src/decode/upload.ts';
import { Executor } from '../src/gl/executor.ts';
import { toRgb } from '../src/gl/yuv.ts';

type Input = { planes: number[]; w: number; h: number; alpha: boolean; color: VideoColor };

declare global {
	var toPixels: (o: Input) => Promise<number[]>;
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
