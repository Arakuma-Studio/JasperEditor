// The parts of a roto job that do not wait for the frame before: the optical flow into a frame, the trained model's
// look at its picture, and the edge matting and files of a segmented frame. In the `jasper-roto` process each kind
// has a thread of its own, so while one frame is cut the next ones are prepared and the last one is written; without
// threads (tests) they run in place, with the same results.
import { loadOpenCv } from '../../tools/opencv.ts';
import type { ProviderId } from '../../tools/ort.ts';
import { Part, servePart } from '../../tools/part.ts';
import { encodeGreyPng, encodeSeg } from '../core/codec.ts';
import { resample, rgbFloat } from '../core/image.ts';
import { type EdgeOpts, type FrameSeg, type ModelPrompt, matteAlpha } from '../core/segment.ts';
import { SamModel } from '../models/sam.ts';
import { RotoStore } from '../store.ts';

/** Longest side of the optical flow computation. */
const FLOW_MAX_SIDE = 960;

/** One frame's picture, 8-bit RGB (shared with the threads, not copied). */
export type Picture = { rgb: Uint8Array; w: number; h: number };
export type ModelFiles = {
	id: string;
	encoder: string;
	decoder: string;
	threads: number;
	provider: ProviderId;
};

function quantize(alpha: Float32Array): Uint8Array {
	const out = new Uint8Array(alpha.length);
	for (let i = 0; i < alpha.length; i++) out[i] = Math.round(Math.min(1, Math.max(0, alpha[i]!)) * 255);
	return out;
}

export function areaOf(m: Uint8Array): number {
	let s = 0;
	for (let i = 0; i < m.length; i++) s += m[i]!;
	return Math.round((s / (255 * Math.max(1, m.length))) * 1e6) / 1e6;
}

class Operations {
	private model: SamModel | null = null;

	/**
	 * Dense optical flow next → prev (per pixel of `next`, where it was in `prev`), matte px, by Farnebäck on grey
	 * images at ≤ FLOW_MAX_SIDE, upsampled.
	 */
	async flow(prev: Picture, next: Picture): Promise<Float32Array> {
		const { cv } = await loadOpenCv();
		const { w, h } = next;
		const s = Math.min(1, FLOW_MAX_SIDE / Math.max(w, h));
		const fw = Math.max(8, Math.round(w * s));
		const fh = Math.max(8, Math.round(h * s));
		const grey = ({ rgb }: Picture) => {
			const g = new Float32Array(w * h);
			for (let i = 0; i < w * h; i++)
				g[i] = (0.2126 * rgb[i * 3]! + 0.7152 * rgb[i * 3 + 1]! + 0.0722 * rgb[i * 3 + 2]!) / 255;
			const r = resample(g, w, h, 1, fw, fh);
			const m = new cv.Mat(fh, fw, cv.CV_8UC1);
			const data = m.data;
			for (let i = 0; i < fw * fh; i++) data[i] = Math.round(Math.min(1, Math.max(0, r[i]!)) * 255);
			return m;
		};
		const a = grey(next);
		const b = grey(prev);
		const f = new cv.Mat();
		try {
			cv.calcOpticalFlowFarneback(a, b, f, 0.5, 4, 21, 3, 5, 1.2, 0);
			const small = Float32Array.from(f.data32F);
			const up = resample(small, fw, fh, 2, w, h);
			for (let i = 0; i < up.length; i++) up[i] = up[i]! / s;
			return up;
		} finally {
			a.delete();
			b.delete();
			f.delete();
		}
	}

	async load(files: ModelFiles): Promise<void> {
		this.model = await SamModel.load(files.id, files, files.threads, files.provider);
	}

	/** Prepares the model for prompts on a frame. */
	async embed(p: Picture, key: string): Promise<void> {
		await this.model!.embed(rgbFloat(p.rgb), p.w, p.h, key);
	}

	/** The model's matte for a prompt on a picture it was given (`embed`). */
	async segment(p: Picture, prompt: ModelPrompt): Promise<Float32Array | null> {
		return this.model!.segment(null, p.w, p.h, prompt);
	}

	async used(): Promise<{ provider: ProviderId; fallback: string | null }> {
		return { provider: this.model!.provider, fallback: this.model!.fallback };
	}

	async release(): Promise<void> {
		await this.model?.release();
		this.model = null;
	}

	/** Writes a segmented frame: its record and its soft matte. Returns the share of the frame it covers. */
	async matte(
		p: Picture,
		seg: FrameSeg,
		edge: EdgeOpts,
		refineRadius: number,
		to: { store: string; seg: string; png: string },
	): Promise<number> {
		const alpha = quantize(matteAlpha(rgbFloat(p.rgb), seg, edge, refineRadius));
		const store = new RotoStore(to.store);
		await store.write(to.seg, encodeSeg(seg));
		await store.write(to.png, encodeGreyPng(alpha, p.w, p.h));
		return areaOf(alpha);
	}
}

/** Runs operations one after another: on a thread, or in place. */
export const rotoPart = (threads: boolean): Part<Operations> =>
	new Part('roto', () => new Operations(), threads ? import.meta.url : null);

servePart('roto', () => new Operations());
