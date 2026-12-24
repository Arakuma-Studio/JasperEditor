// Captured frames as the baked pictures of the native renderer (docs/wp-notes/web-capture.md "Baked pictures"): the
// frames a `BakeRequest` (packages/frame-program) lists, announced as they can be read from the store's file.
import { compositionFrameAt } from '@jasper/project';
import { JobError } from '../jobs/types.ts';
import type { CaptureOptions, CaptureRequest, WebCaptureService } from './service.ts';
import type { StoredPicture } from './store.ts';

/** The fields of a `BakeRequest` a producer of whole-canvas pictures needs. */
export type FrameBake = {
	key: string;
	width: number;
	height: number;
	frames: null | readonly { content: number }[];
};

/** One message to the renderer; several about one key add up, and announced bytes never change. */
export type BakedMessage =
	| {
			key: string;
			path: string;
			pictures: {
				/** Position in `BakeRequest.frames` (0 when it is null). */
				index: number;
				offset: number;
				size: number;
				codec: StoredPicture['codec'];
				x: number;
				y: number;
				width: number;
				height: number;
			}[];
	  }
	| { key: string; error: { code: string; message: string } };

/**
 * Captures what `bake` asks of the page of `page` and sends each picture as soon as it can be read. A failure is sent
 * too, so the renderer stops at the first frame that needs a missing picture; this never rejects.
 */
export async function bakeFrames(
	capture: WebCaptureService,
	bake: FrameBake,
	page: Omit<CaptureRequest, 'spans'>,
	send: (m: BakedMessage) => void,
	o: Pick<CaptureOptions, 'signal' | 'lanes' | 'log'> = {},
): Promise<void> {
	const { key } = bake;
	try {
		if (bake.width !== page.width || bake.height !== page.height)
			throw new JobError(
				'INVALID_SPEC',
				`A page of ${page.width}x${page.height} cannot be captured at ${bake.width}x${bake.height}`,
				false,
			);
		/** Composition frame → the pictures that show it. */
		const wanted = new Map<number, number[]>();
		for (const [index, content] of (bake.frames?.map((f) => f.content) ?? [0]).entries()) {
			const frame = Math.max(0, Math.min(page.frameCount - 1, compositionFrameAt(content, page.fps)));
			const list = wanted.get(frame);
			if (list) list.push(index);
			else wanted.set(frame, [index]);
		}
		await capture.capture(
			{ ...page, spans: [...wanted.keys()].map((f) => ({ start: f, end: f + 1 })) },
			{
				...o,
				onFrame(frame, p, path) {
					const { offset, size, codec, x, y, w: width, h: height } = p;
					const pictures = (wanted.get(frame) ?? []).map((index) => ({
						...{ index, offset, size, codec },
						...{ x, y, width, height },
					}));
					send({ key, path, pictures });
				},
			},
		);
	} catch (e) {
		const code = e instanceof JobError ? e.code : 'MG_RENDER_FAILED';
		send({ key, error: { code, message: String((e as Error)?.message ?? e).slice(0, 2000) } });
	}
}
