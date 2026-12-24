import { defaultTransform, type RenderSnapshot, type RenderVisualClip } from '@jasper/project';

export const FILE_MEDIA = 'file';

/**
 * A sequence that shows a finished picture file and nothing else, from sequence frame `start` on: a piece another path
 * drew, encoded by the encoder that made its neighbours.
 */
export function fileSnapshot(
	like: RenderSnapshot,
	piece: { start: number; end: number },
	picture: { width: number; height: number },
): RenderSnapshot {
	const box = { width: picture.width, height: picture.height };
	const clip: RenderVisualClip = {
		clipId: FILE_MEDIA,
		kind: 'video',
		trackId: FILE_MEDIA,
		name: 'picture file',
		start: piece.start,
		duration: piece.end - piece.start,
		sourceIn: 0,
		speed: { rate: 1, reverse: false, maintainPitch: true },
		source: { mediaId: FILE_MEDIA },
		transform: defaultTransform(box, box),
		opacity: { value: 100, keyframes: [] },
		blendMode: 'normal',
		effects: [],
		intrinsicBox: box,
		engine: 'native',
		bounded: true,
	};
	return {
		version: 1,
		sequenceId: like.sequenceId,
		settings: { ...like.settings, ...box },
		range: piece,
		durationFrames: piece.end,
		videoTracks: [{ trackId: FILE_MEDIA, clips: [clip] }],
		audioClips: [],
		media: {
			[FILE_MEDIA]: {
				...{ url: FILE_MEDIA, proxyUrl: null, kind: 'video', durationFlicks: null, hasAudio: false },
				...{ ...box, rotation: 0 },
			},
		},
		fonts: [],
		master: { volumeDb: { value: 0, keyframes: [] } },
		warnings: [],
	};
}
