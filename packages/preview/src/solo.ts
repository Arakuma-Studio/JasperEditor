// One clip alone, for what reads its picture: the scopes and Looks want it whole, the eyedropper where it stands.
import { anim, defaultTransform, type RenderSnapshot, type RenderVisualClip } from '@jasper/project';

/** Clips on screen at a frame that have a picture of their own, the uppermost first. */
export function clipsAt(doc: RenderSnapshot, frame: number): RenderVisualClip[] {
	return doc.videoTracks
		.filter((t) => !t.caption)
		.flatMap((t) => t.clips.filter((c) => c.transform && frame >= c.start && frame < c.start + c.duration))
		.reverse();
}

/**
 * The document with this clip only. `as-is`: as the sequence shows it. `placed`: opaque and without fades, where its
 * Motion puts it. `whole`: the same, and the frame is the clip's own box.
 */
export type Solo = 'as-is' | 'placed' | 'whole';

export function soloDoc(doc: RenderSnapshot, clip: RenderVisualClip, how: Solo): RenderSnapshot {
	const { fades: _, ...rest } = clip;
	const box = clip.intrinsicBox;
	const c: RenderVisualClip =
		how === 'as-is'
			? clip
			: {
					...rest,
					opacity: anim(100),
					blendMode: 'normal',
					...(how === 'whole' ? { transform: defaultTransform(box, box) } : {}),
				};
	const others = doc.videoTracks.filter((t) => t.trackId !== clip.trackId);
	return {
		...doc,
		...(how === 'whole' ? { settings: { ...doc.settings, width: box.width, height: box.height } } : {}),
		videoTracks: [{ trackId: clip.trackId, clips: [c] }],
		// A Track Matte Key still finds its track.
		matteTracks: [...(doc.matteTracks ?? []), ...others.map(({ trackId, clips }) => ({ trackId, clips }))],
	};
}
