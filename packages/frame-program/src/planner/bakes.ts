// Pictures that passes cannot draw: text, captions, shapes, vector files, Lottie, HTML, motion graphics, generators. The
// planner asks a `BakePlanner` (the host's) what a clip's picture is, and writes the requests a producer answers.
import type { FxTextSpans, RenderVisualClip } from '@jasper/project';
import type { BakeRequest } from '../contract.ts';
import type { Emitter } from './emit.ts';

/** The picture of a clip before its effects, Motion and opacity. */
export type BakePicture = {
	producer: BakeRequest['producer'];
	/** What the producer draws: no clip id, no place on the timeline, no Motion, so a moved clip keeps its key. */
	payload: unknown;
	/** The rectangle of the layer (whole layer px) that holds everything every frame of the clip draws. */
	rect: [x: number, y: number, width: number, height: number];
	/** The measured layer box, when the snapshot only had an estimate. */
	box?: [width: number, height: number];
	/** The letters of the text at a clip-local frame, for looks that read them. */
	spans?: (local: number) => FxTextSpans | undefined;
	animated: boolean;
	/** Picture pixels per layer pixel of a producer that makes one size only; default the scale of the output. */
	scale?: number;
};

export type BakePlanner = {
	/** Synchronous and called once per clip: text is measured before planning. */
	picture(clip: RenderVisualClip): BakePicture | { refused: string };
	/** Names the pixels: equal keys always mean equal pictures. */
	key(request: Omit<BakeRequest, 'key' | 'clipId'>): string;
	/** For each frame the index of the first frame that shows the same picture (default: all differ). */
	distinct?(payload: unknown, frames: readonly { local: number; content: number }[]): number[];
};

/** Frames of one request of an animated picture, aligned to the clip: keys do not depend on the range asked. */
const BLOCK = 64;

/** The baked pictures of one clip. */
export class Bakes {
	private readonly blocks = new Map<number, { source: number; index: number[] }>();

	constructor(
		private readonly emit: Emitter,
		private readonly planner: BakePlanner,
		private readonly clip: RenderVisualClip,
		readonly picture: BakePicture,
		private readonly scale: number,
		private readonly contentAt: (local: number) => number,
	) {}

	/** The picture at a clip-local frame. */
	at(local: number): number {
		const { clip, picture } = this;
		// A held clip shows one moment, wherever it lies.
		if (picture.animated && clip.frameHold) {
			let held = this.blocks.get(local);
			if (!held) {
				held = this.request(local, local);
				this.blocks.set(local, held);
			}
			return this.emit.use(held.source);
		}
		const first = -(clip.headHandle ?? 0);
		const last = clip.duration + (clip.tailHandle ?? 0) - 1;
		const f = picture.animated ? Math.max(first, Math.min(last, local)) : 0;
		const block = Math.floor(f / BLOCK);
		let b = this.blocks.get(block);
		if (!b) {
			const from = Math.max(first, block * BLOCK);
			const to = Math.min(last, block * BLOCK + BLOCK - 1);
			b = picture.animated ? this.request(from, to) : this.request(0, -1);
			this.blocks.set(block, b);
		}
		if (!picture.animated) return this.emit.use(b.source);
		return this.emit.use(b.source, 'nearest', b.index[f - Math.max(first, block * BLOCK)]!);
	}

	private request(from: number, to: number): { source: number; index: number[] } {
		const { picture, planner, emit } = this;
		const scale = picture.scale ?? this.scale;
		const { rect, producer, payload } = picture;
		const all: { local: number; content: number }[] = [];
		for (let f = from; f <= to; f++) all.push({ local: f, content: this.contentAt(f) });
		const same = picture.animated && planner.distinct ? planner.distinct(payload, all) : all.map((_, i) => i);
		const at = new Map<number, number>();
		const frames = all.filter((_, i) => {
			if (same[i] !== i) return false;
			at.set(i, at.size);
			return true;
		});
		const req = {
			producer,
			width: Math.max(1, Math.ceil(rect[2] * scale)),
			height: Math.max(1, Math.ceil(rect[3] * scale)),
			rect,
			scale,
			frames: picture.animated ? frames : null,
			payload,
		};
		const key = planner.key(req);
		const source = emit.source(`bake:${key}`, () => ({
			kind: 'baked',
			key,
			bake: emit.tables.bakes.push({ key, clipId: this.clip.clipId, ...req }) - 1,
			frames: Math.max(1, frames.length),
			width: req.width,
			height: req.height,
			opaque: false,
		}));
		return { source, index: same.map((i) => at.get(i)!) };
	}
}
