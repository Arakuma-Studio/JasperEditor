// Segment Anything 2.1 (hiera-tiny) through ONNX Runtime, as the Roto Brush's trained mask model. The image encoder
// runs once per frame (1024 × 1024, ImageNet normalisation, the frame stretched to the square as the SAM 2 processor
// does); its three embeddings are kept for the last few frames so repeated prompts on one frame (stroke after stroke)
// cost only the prompt decoder (~0.1 s). Prompts: positive / negative points and a box, in 1024-space; outputs: three
// candidate masks (256² logits) with predicted IoUs and an object-presence logit. The best-scoring mask is upsampled
// bilinearly to the frame and passed through a sigmoid. An absent object (presence logit < 0) yields an empty mask.
//
// Weights: SAM 2.1 hiera-tiny by Meta Platforms (Apache-2.0), ONNX conversion `onnx-community/sam2.1-hiera-tiny-ONNX`
// (pinned revision, processing/models.json).
import { DESKTOP_VRAM_MB, freeVramMb } from '../../tools/gpu-memory.ts';
import {
	loadOrt,
	type Ort,
	type ProviderId,
	providerOption,
	type OrtSession as Session,
	shortReason,
	type OrtTensor as Tensor,
} from '../../tools/ort.ts';
import { resample } from '../core/image.ts';
import type { MaskModel, ModelPrompt } from '../core/segment.ts';

const SIZE = 1024;
const MASK = 256;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
const KEEP_EMBEDDINGS = 6;
/** Graphics memory of both sessions at work (measured on an RTX 3080 Ti). */
const GPU_NEED_MB = 2500;

type Embedding = { e0: Tensor; e1: Tensor; e2: Tensor };
type Sessions = { provider: ProviderId; encoder: Session; decoder: Session };

export class SamModel implements MaskModel {
	/** Why the model left the GPU for the CPU. */
	fallback: string | null = null;
	private readonly cache = new Map<string, Embedding>();

	private constructor(
		readonly id: string,
		private readonly ort: Ort,
		private readonly open: (provider: ProviderId) => Promise<Sessions>,
		private sessions: Sessions,
	) {}

	/** On `provider`; a GPU that cannot run it leaves it to the CPU. */
	static async load(
		id: string,
		files: { encoder: string; decoder: string },
		threads: number,
		provider: ProviderId = 'cpu',
	): Promise<SamModel> {
		const ort = loadOrt();
		const open = async (on: ProviderId): Promise<Sessions> => {
			const opts = {
				executionProviders: on === 'cpu' ? ['cpu'] : [providerOption(on), 'cpu'],
				intraOpNumThreads: Math.max(1, threads),
				interOpNumThreads: 1,
				graphOptimizationLevel: 'all' as const,
				logSeverityLevel: 3 as const,
			};
			const encoder = await ort.InferenceSession.create(files.encoder, opts);
			try {
				return { provider: on, encoder, decoder: await ort.InferenceSession.create(files.decoder, opts) };
			} catch (e) {
				await encoder.release();
				throw e;
			}
		};
		let fallback: string | null = null;
		const free = provider === 'cpu' ? null : await freeVramMb();
		if (free !== null && free < GPU_NEED_MB + DESKTOP_VRAM_MB)
			fallback = `only ${free} MB of its memory was free`;
		const sessions = await open(fallback ? 'cpu' : provider).catch((e) => {
			if (provider === 'cpu' || fallback) throw e;
			fallback = shortReason(e);
			return open('cpu');
		});
		const model = new SamModel(id, ort, open, sessions);
		model.fallback = fallback;
		return model;
	}

	get provider(): ProviderId {
		return this.sessions.provider;
	}

	async release(): Promise<void> {
		this.cache.clear();
		await this.sessions.encoder.release();
		await this.sessions.decoder.release();
	}

	private async run(part: 'encoder' | 'decoder', feeds: Record<string, Tensor>) {
		try {
			return await this.sessions[part].run(feeds);
		} catch (e) {
			if (this.provider === 'cpu') throw e;
			this.fallback = shortReason(e);
			const gpu = this.sessions;
			this.sessions = await this.open('cpu');
			await Promise.allSettled([gpu.encoder.release(), gpu.decoder.release()]);
			return this.sessions[part].run(feeds);
		}
	}

	/** The image embeddings of a frame (cached by `key` when given). */
	async embed(rgb: Float32Array | null, w: number, h: number, key?: string): Promise<Embedding> {
		const hit = key ? this.cache.get(key) : undefined;
		if (hit) {
			this.cache.delete(key!);
			this.cache.set(key!, hit);
			return hit;
		}
		if (!rgb) throw new Error(`the model was not given picture ${key}`);
		const sq = resample(rgb, w, h, 3, SIZE, SIZE);
		const px = new Float32Array(3 * SIZE * SIZE);
		const plane = SIZE * SIZE;
		for (let i = 0; i < plane; i++)
			for (let c = 0; c < 3; c++) px[c * plane + i] = (sq[i * 3 + c]! - MEAN[c]!) / STD[c]!;
		const out = await this.run('encoder', {
			pixel_values: new this.ort.Tensor('float32', px, [1, 3, SIZE, SIZE]),
		});
		const e: Embedding = {
			e0: out['image_embeddings.0']!,
			e1: out['image_embeddings.1']!,
			e2: out['image_embeddings.2']!,
		};
		if (key) {
			this.cache.set(key, e);
			while (this.cache.size > KEEP_EMBEDDINGS) this.cache.delete(this.cache.keys().next().value!);
		}
		return e;
	}

	/** `rgb` null: the picture was given to `embed` under `prompt.imageKey`. */
	async segment(
		rgb: Float32Array | null,
		w: number,
		h: number,
		prompt: ModelPrompt & { imageKey?: string },
	): Promise<Float32Array | null> {
		const pts = prompt.points.slice(0, 64);
		if (pts.length === 0 && !prompt.box) return null;
		const emb = await this.embed(rgb, w, h, prompt.imageKey);
		const sx = SIZE / w;
		const sy = SIZE / h;
		// SAM 2 pads point lists with label −1 at (−10, −10) (`point_pad_value`); with no points one pad point.
		const coords = new Float32Array(Math.max(1, pts.length) * 2).fill(-10);
		const labels = new BigInt64Array(Math.max(1, pts.length)).fill(-1n);
		pts.forEach((p, i) => {
			coords[i * 2] = p.x * sx;
			coords[i * 2 + 1] = p.y * sy;
			labels[i] = p.fg ? 1n : 0n;
		});
		const boxes = prompt.box
			? new Float32Array([prompt.box[0] * sx, prompt.box[1] * sy, prompt.box[2] * sx, prompt.box[3] * sy])
			: new Float32Array(0);
		const out = await this.run('decoder', {
			input_points: new this.ort.Tensor('float32', coords, [1, 1, labels.length, 2]),
			input_labels: new this.ort.Tensor('int64', labels, [1, 1, labels.length]),
			input_boxes: new this.ort.Tensor('float32', boxes, [1, prompt.box ? 1 : 0, 4]),
			'image_embeddings.0': emb.e0,
			'image_embeddings.1': emb.e1,
			'image_embeddings.2': emb.e2,
		});
		const presence = (out.object_score_logits!.data as Float32Array)[0]!;
		const scores = out.iou_scores!.data as Float32Array;
		const masks = out.pred_masks!.data as Float32Array;
		const dims = out.pred_masks!.dims;
		const mh = Number(dims[3] ?? MASK);
		const mw = Number(dims[4] ?? MASK);
		const n = Math.min(3, scores.length);
		let best = 0;
		for (let k = 1; k < n; k++) if (scores[k]! > scores[best]!) best = k;
		if (presence < 0) return new Float32Array(w * h);
		const logits = masks.subarray(best * mw * mh, (best + 1) * mw * mh);
		const up = resample(Float32Array.from(logits), mw, mh, 1, w, h);
		for (let i = 0; i < up.length; i++) up[i] = 1 / (1 + Math.exp(-up[i]!));
		return up;
	}
}
