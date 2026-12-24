// Which moment of its content a layer shows, and the sizes a retimed picture is worked out at.
import {
	activeRemap,
	analysisFactor,
	analysisSize,
	FLICKS_PER_SECOND,
	fileTimeOf,
	flicksPerFrame,
	type MediaHandle,
	type RenderVisualClip,
	remapSourceAt,
} from '@jasper/project';

/**
 * edit-structure: the clip-local frame whose picture a clip shows at `localFrame` — the held frame of a frame hold
 * (rounded to the frame grid), or the edge frame inside freeze-frame transition handles; else `localFrame`.
 */
export function pictureLocalFrame(
	clip: Pick<
		RenderVisualClip,
		| 'start'
		| 'duration'
		| 'sourceIn'
		| 'speed'
		| 'frameHold'
		| 'headHandle'
		| 'tailHandle'
		| 'freezeHead'
		| 'freezeTail'
	>,
	localFrame: number,
	fps: { num: number; den: number },
): number {
	if (clip.frameHold) {
		const step = flicksPerFrame(fps) * clip.speed.rate;
		const i = Math.round((clip.frameHold.flicks - clip.sourceIn) / step);
		return clip.speed.reverse ? clip.duration - 1 - i : i;
	}
	const firstReal = -(clip.headHandle ?? 0) + (clip.freezeHead ?? 0);
	if (clip.freezeHead && localFrame < firstReal) return firstReal;
	const lastReal = clip.duration + (clip.tailHandle ?? 0) - (clip.freezeTail ?? 0) - 1;
	if (clip.freezeTail && localFrame > lastReal) return lastReal;
	return localFrame;
}

/** Longest side of the frames decoded for the Program monitor (renders decode at full size). */
const PREVIEW_MAX = 1920;

/** Media time (seconds) a clip shows at picture time `pictureTime` (content flicks; frame holds already applied). */
export function retimeMediaSeconds(
	clip: Pick<RenderVisualClip, 'timeRemap' | 'kind' | 'mediaTime'>,
	pictureTime: number,
): number {
	const remap = activeRemap(clip);
	const m = remap ? remapSourceAt(remap, pictureTime) : pictureTime;
	// imports (Interpret Footage): interpreted media time → file time (assumed frame rate, loop).
	return Math.max(0, fileTimeOf(clip.mediaTime, m) / FLICKS_PER_SECOND);
}

/** Decoded size and analysis size of a retimed media (shared rule with the native export, see flow.ts). */
export function retimeSizes(
	media: Pick<MediaHandle, 'width' | 'height'>,
	isPreview: boolean,
): { decode: { w: number; h: number }; analysis: { w: number; h: number } } {
	const mw = Math.max(1, media.width ?? 1280);
	const mh = Math.max(1, media.height ?? 720);
	const k = analysisFactor(mw, mh);
	const analysis = analysisSize(mw, mh, k);
	const j = isPreview
		? Math.max(1, Math.min(k, Math.floor(PREVIEW_MAX / Math.max(analysis.w, analysis.h))))
		: k;
	return { decode: { w: analysis.w * j, h: analysis.h * j }, analysis };
}
