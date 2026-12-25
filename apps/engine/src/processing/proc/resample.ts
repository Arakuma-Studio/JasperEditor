// Separable resampling for the upscale step (S07:PST-033):
// bicubic (Catmull-Rom-like, a = -0.5) and Lanczos-3, antialiased when downscaling (kernel support scaled by
// the reduction factor, like ffmpeg's swscale / PIL). Pure and deterministic.

export type Kernel = 'bicubic' | 'lanczos';

/** Samples a kernel reaches to each side (more by the reduction factor when it shrinks the picture). */
export const kernelSupport = (kernel: Kernel) => (kernel === 'bicubic' ? 2 : 3);

function bicubic(x: number): number {
	const a = -0.5;
	const t = Math.abs(x);
	if (t < 1) return (a + 2) * t * t * t - (a + 3) * t * t + 1;
	if (t < 2) return a * t * t * t - 5 * a * t * t + 8 * a * t - 4 * a;
	return 0;
}

function sinc(x: number): number {
	if (x === 0) return 1;
	const p = Math.PI * x;
	return Math.sin(p) / p;
}

function lanczos3(x: number): number {
	const t = Math.abs(x);
	return t < 3 ? sinc(t) * sinc(t / 3) : 0;
}

/**
 * The matrix (`dst` rows × `src` columns) that resizes a line of `src` samples to `dst`. Edges replicate. The upscale
 * step multiplies with it inside the model's graph, so the GPU resizes (sr-graph.ts).
 */
export function resampleMatrix(src: number, dst: number, kernel: Kernel): Float32Array {
	const fn = kernel === 'bicubic' ? bicubic : lanczos3;
	const scale = dst / src;
	const stretch = scale < 1 ? 1 / scale : 1;
	const radius = kernelSupport(kernel) * stretch;
	const count = Math.ceil(radius) * 2 + 1;
	const out = new Float32Array(dst * src);
	const weights = new Float64Array(count);
	for (let i = 0; i < dst; i++) {
		const center = (i + 0.5) / scale - 0.5;
		const first = Math.floor(center - radius) + 1;
		let sum = 0;
		for (let k = 0; k < count; k++) sum += weights[k] = fn((first + k - center) / stretch);
		for (let k = 0; k < count; k++)
			out[i * src + Math.min(src - 1, Math.max(0, first + k))] += weights[k] / sum;
	}
	return out;
}
