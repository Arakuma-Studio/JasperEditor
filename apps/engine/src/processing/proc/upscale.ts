// Super-resolution upscale step (S07:PST-030…034) on ONNX Runtime (onnxruntime-node, MIT): CUDA or WebGPU in half
// precision, or the CPU. The pixel work is part of the model's graph (sr-graph.ts): conversion from and to 16-bit RGB,
// the optional resize to `size` (bicubic, antialiased) and the optional `mix` with a Lanczos resize of the input
// (hybrid). A frame too large for the memory goes through in strips of full width that see past their own rows, so
// their borders match the whole picture and nothing is blended.
import { readFileSync } from 'node:fs';
import type { ProcessStep } from '@jasper/project';
import { DESKTOP_VRAM_MB, freeVramMb } from '../../tools/gpu-memory.ts';
import {
	cudaProviderLibraryPresent,
	loadOrt,
	type Ort,
	outOfMemory,
	probeOrtProviders,
	providerOption,
	type OrtSession as Session,
} from '../../tools/ort.ts';
import { Part, servePart } from '../../tools/part.ts';
import { type Kernel, kernelSupport, resampleMatrix } from './resample.ts';
import { srGraph } from './sr-graph.ts';
import type { FrameStep, ProcDevice, RgbFrame, StepContext } from './types.ts';

/**
 * Execution providers this runtime can really use (for `jasper-proc --version`, the remote probe and
 * capabilities): `cpu` when ONNX Runtime loads; `cuda` only when a session with the CUDA provider can be created
 * (onnxruntime-node lists CUDA as a backend even without the CUDA provider libraries / a GPU). Spec 16 SG-008:
 * the same probe as speech-to-text (`tools/ort.ts` `probeOrtProviders`).
 */
export async function ortProviders(): Promise<string[]> {
	let ort: Ort;
	try {
		ort = loadOrt();
	} catch {
		return [];
	}
	const { tinySrModel } = await import('./tiny-onnx.ts');
	const probe = await probeOrtProviders(
		ort,
		['cuda'],
		tinySrModel(),
		() => ({ input: new ort.Tensor('float32', new Float32Array(48), [1, 3, 4, 4]) }),
		(id) =>
			id === 'cuda' && !cudaProviderLibraryPresent() ? 'the CUDA provider library is not installed' : null,
	);
	return probe.filter((p) => p.available).map((p) => p.id);
}

/**
 * Frames up to this many input pixels go through the model in one piece, larger ones in strips of full width (bounded
 * memory for any size, S07:PST-033).
 */
const PIECE_PIXELS = { cpu: 1_100_000, gpu: 2_300_000 };
/** GPU memory of the bundled model in half precision (measured on an RTX 3080 Ti at 2.1 megapixels: 4.5 and 9.9 GB). */
const MB_PER_MEGAPIXEL = { cuda: 2200, webgpu: 4800 };

async function piecePixels(device: ProcDevice): Promise<number> {
	if (device === 'cpu') return PIECE_PIXELS.cpu;
	const free = await freeVramMb();
	return free === null
		? PIECE_PIXELS.cpu
		: Math.min(PIECE_PIXELS.gpu, ((free - DESKTOP_VRAM_MB) / MB_PER_MEGAPIXEL[device]) * 1e6);
}
/** Rows a strip sees beyond its own: more than the model's convolutions and the resize reach, so no seam shows. */
const marginOf = (s: Sizes) =>
	32 + Math.ceil(kernelSupport('lanczos') * Math.max(0, s.height / s.outHeight - 1));

/** Rows `top … top + height` of the input make the rows `from … to` of the output. */
type Strip = { top: number; from: number; to: number };

/** Strips of `height` rows for a frame of `rows`; the last one ends at the bottom. */
function strips(rows: number, height: number, margin: number, outRows: number): Strip[] {
	const out: Strip[] = [];
	const own = (row: number) => Math.round((row * outRows) / rows);
	for (let top = 0, from = 0; ; top += height - 2 * margin) {
		if (top + height >= rows) return [...out, { top: Math.max(0, rows - height), from, to: outRows }];
		const to = own(top + height - margin);
		out.push({ top, from, to });
		from = to;
	}
}

/** Upscales whole frames: the model with the pixel work around it (sr-graph.ts) on one provider. */
class Upscaler {
	private constructor(
		private readonly ort: Ort,
		private readonly create: (device: ProcDevice) => Promise<Session>,
		private session: Session,
		public provider: ProcDevice,
		private readonly size: Sizes,
		private readonly rows: Float32Array | null,
		private readonly baseRows: Float32Array | null,
		private stripRows: number,
	) {}

	static async open(path: string, size: Sizes, opts: { threads: number; device: ProcDevice }) {
		const ort = loadOrt();
		const { width, height, scale, outWidth, outHeight, mix } = size;
		const resizes = width * scale !== outWidth || height * scale !== outHeight;
		const columns = (from: number, kernel: Kernel) => ({
			from,
			to: outWidth,
			matrix: resampleMatrix(from, outWidth, kernel),
		});
		const model = readFileSync(path);
		const create = (device: ProcDevice) =>
			ort.InferenceSession.create(
				srGraph(model, {
					half: device !== 'cpu',
					resize: resizes ? columns(width * scale, 'bicubic') : null,
					mix: mix < 1 ? { amount: mix, base: columns(width, 'lanczos') } : null,
				}),
				{
					executionProviders: device === 'cpu' ? ['cpu'] : [providerOption(device), 'cpu'],
					graphOptimizationLevel: 'all',
					intraOpNumThreads: Math.max(1, opts.threads),
					interOpNumThreads: 1,
				},
			);
		let provider = opts.device;
		const session = await create(provider).catch((e) => {
			if (provider === 'cpu') throw e;
			provider = 'cpu';
			return create(provider);
		});
		return new Upscaler(
			ort,
			create,
			session,
			provider,
			size,
			resizes ? resampleMatrix(height * scale, outHeight, 'bicubic') : null,
			mix < 1 ? resampleMatrix(height, outHeight, 'lanczos') : null,
			Math.max(4 * marginOf(size), Math.floor((await piecePixels(provider)) / width)),
		);
	}

	/**
	 * One frame, 16-bit interleaved RGB. A GPU too full for the strips gets smaller ones (other programs use it too);
	 * one that still fails leaves the rest to the CPU.
	 */
	async frame(data: Uint16Array): Promise<Uint16Array> {
		for (;;) {
			try {
				return await this.inStrips(data);
			} catch (e) {
				if (this.provider === 'cpu') throw e;
				const less = Math.min(this.stripRows, this.size.height) >> 1;
				if (outOfMemory(e) && less >= 4 * marginOf(this.size)) this.stripRows = less;
				else await this.toCpu();
			}
		}
	}

	private async toCpu(): Promise<void> {
		await this.session.release().catch(() => undefined);
		this.session = await this.create('cpu');
		this.provider = 'cpu';
	}

	private async inStrips(data: Uint16Array): Promise<Uint16Array> {
		const { width, height, scale, outWidth, outHeight } = this.size;
		const { Tensor } = this.ort;
		const rows = Math.min(this.stripRows, height);
		const all = strips(height, rows, marginOf(this.size), outHeight);
		let out: Uint16Array | null = null;
		for (const { top, from, to } of all) {
			// without a resize the graph returns every row of the strip
			const [first, last] = this.rows ? [from, to] : [top * scale, (top + rows) * scale];
			const part = (matrix: Float32Array, columns: number, left: number, count: number) => {
				const m = new Float32Array((last - first) * count);
				for (let y = first; y < last; y++)
					m.set(matrix.subarray(y * columns + left, y * columns + left + count), (y - first) * count);
				return new Tensor('float32', m, [last - first, count]);
			};
			const res = await this.session.run({
				rgb: new Tensor('uint16', data.subarray(top * width * 3, (top + rows) * width * 3), [
					1,
					rows,
					width,
					3,
				]),
				...(this.rows ? { rows: part(this.rows, height * scale, top * scale, rows * scale) } : {}),
				...(this.baseRows ? { baseRows: part(this.baseRows, height, top, rows) } : {}),
			});
			const { data: got, dims } = res.rgbOut!;
			if (dims[1] !== last - first || dims[2] !== outWidth)
				throw new Error(`model output ${dims[2]}x${dims[1]} is not ${scale}× of ${width}x${rows}`);
			if (all.length === 1) return got as Uint16Array;
			const line = outWidth * 3;
			out ??= new Uint16Array(line * outHeight);
			out.set((got as Uint16Array).subarray((from - first) * line, (to - first) * line), from * line);
		}
		return out!;
	}

	release(): Promise<void> {
		return this.session.release();
	}
}

/** `scale`: of the model. `mix`: share of the model's result, the rest is a Lanczos resize of the input. */
type Sizes = {
	width: number;
	height: number;
	scale: number;
	outWidth: number;
	outHeight: number;
	mix: number;
};

function outputSize(
	step: Extract<ProcessStep, { op: 'upscale' }>,
	width: number,
	height: number,
): { width: number; height: number } {
	if (step.size) return { width: step.size.width, height: step.size.height };
	return { width: width * step.scale, height: height * step.scale };
}

/** The upscaler as jasper-proc drives it, on a thread (a run holds its thread until the GPU is done). */
class Operations {
	private upscaler: Upscaler | null = null;

	async open(path: string, size: Sizes, opts: { threads: number; device: ProcDevice }): Promise<ProcDevice> {
		this.upscaler = await Upscaler.open(path, size, opts);
		return this.upscaler.provider;
	}

	async frame(data: Uint16Array): Promise<{ data: Uint16Array; seconds: number }> {
		const t0 = performance.now();
		const out = await this.upscaler!.frame(data);
		return { data: out, seconds: (performance.now() - t0) / 1000 };
	}

	/** Closes the model; returns where it ran at the end. */
	async release(): Promise<ProcDevice | null> {
		const { upscaler } = this;
		this.upscaler = null;
		await upscaler?.release();
		return upscaler?.provider ?? null;
	}
}
servePart('upscale', () => new Operations());

/** Frames with the model while the ones before are written and the ones after decoded. */
const IN_FLIGHT = 2;

export function createUpscaleStep(
	step: Extract<ProcessStep, { op: 'upscale' }>,
	onThread = false,
): FrameStep {
	const part = new Part('upscale', () => new Operations(), onThread ? import.meta.url : null);
	const waiting: Promise<RgbFrame>[] = [];
	let ctxRef: StepContext | null = null;
	let provider: ProcDevice = 'cpu';
	let size = { width: 0, height: 0 };
	let seconds = 0;
	let frames = 0;
	return {
		name: `upscale(${step.model})`,
		async open(ctx) {
			ctxRef = ctx;
			const m = ctx.models[step.model];
			if (!m) {
				const e = new Error(`model ${step.model} is not installed`) as Error & { code: string };
				e.code = 'MODEL_NOT_INSTALLED';
				throw e;
			}
			const scale = m.scale ?? step.scale;
			size = outputSize(step, ctx.width, ctx.height);
			provider = await part.call(
				'open',
				m.path,
				{
					width: ctx.width,
					height: ctx.height,
					scale,
					outWidth: size.width,
					outHeight: size.height,
					mix: step.mix ?? 1,
				},
				{ threads: ctx.threads, device: ctx.device },
			);
			ctx.info('model', { id: step.model, sha256: m.sha256, provider });
			if (ctx.device !== provider)
				ctx.note(`upscale: ${ctx.device} unavailable, ONNX Runtime ran on the CPU`);
			// A 4× model asked for 2× (or the reverse): the resize brings it to the requested size.
			if (scale !== step.scale) ctx.note(`upscale: model scale ${scale}× resized to ${step.scale}×`);
			ctx.info('outputSize', size);
			return size;
		},
		async push(frame: RgbFrame) {
			const { index } = frame;
			const out = part.call('frame', frame.data).then((r) => {
				seconds += r.seconds;
				frames++;
				return { index, ...size, data: r.data };
			});
			// it is reported when its turn comes
			out.catch(() => undefined);
			waiting.push(out);
			return !onThread || waiting.length > IN_FLIGHT ? [await waiting.shift()!] : [];
		},
		async end() {
			const rest = await Promise.all(waiting.splice(0));
			if ((await part.call('release')) !== provider)
				ctxRef?.note(`upscale: ${provider} failed on the way, ONNX Runtime finished on the CPU`);
			ctxRef?.info('secondsPerFrame', frames ? Math.round((seconds / frames) * 1000) / 1000 : null);
			return rest;
		},
		async close() {
			await part.call('release').catch(() => undefined);
			await part.close();
		},
	};
}
