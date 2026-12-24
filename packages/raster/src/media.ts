// Vector files and Lottie animations: a clip shows the whole file in its box.
import {
	lottieFrameOfClip,
	type MediaHandle,
	type MediaTimeMap,
	type RenderVisualClip,
} from '@jasper/project';
import { RasterRefusal } from './refusal.ts';
import type { LottieScene, Scene } from './scene.ts';

export type LottiePayload = {
	kind: 'lottie';
	file: string;
	width: number;
	height: number;
	info: Pick<NonNullable<MediaHandle['lottie']>, 'fps' | 'inFrame' | 'outFrame'>;
	mediaTime?: MediaTimeMap;
	loop?: boolean;
};

/** Whether the rasteriser draws the media itself (other media are decoded). */
export const isDrawnMedia = (m: MediaHandle | null | undefined): boolean => !!(m?.vector || m?.lottie);

export function mediaPayload(
	clip: RenderVisualClip,
	media: MediaHandle | null | undefined,
	file: string | null,
): { kind: 'still'; scene: Scene } | LottiePayload {
	if (!media || !file) throw new RasterRefusal('file-missing', 'the media is offline');
	const { width, height } = clip.intrinsicBox;
	if (media.lottie) {
		const { fps, inFrame, outFrame } = media.lottie;
		return {
			kind: 'lottie',
			file,
			width,
			height,
			info: { fps, inFrame, outFrame },
			...(clip.mediaTime ? { mediaTime: clip.mediaTime } : {}),
			...(clip.loop ? { loop: true } : {}),
		};
	}
	const { format, page } = media.vector!;
	const scene: Scene =
		format === 'pdf' ? { type: 'pdf', file, page, width, height } : { type: 'svg', file, width, height };
	return { kind: 'still', scene };
}

export const lottieAt = (p: LottiePayload, content: number): LottieScene => ({
	type: 'lottie',
	file: p.file,
	frame: lottieFrameOfClip(p, p.info, content) - p.info.inFrame,
	width: p.width,
	height: p.height,
});
