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
 * The document with this clip only, opaque and without fades. `placed`: in the frame, where its Motion puts it; else the
 * frame is the clip's own box.
 */
export function soloDoc(doc: RenderSnapshot, clip: RenderVisualClip, placed: boolean): RenderSnapshot {
	const { fades: _, ...rest } = clip;
	const box = clip.intrinsicBox;
	const c: RenderVisualClip = {
		...rest,
		opacity: anim(100),
		blendMode: 'normal',
		...(placed ? {} : { transform: defaultTransform(box, box) }),
	};
	const others = doc.videoTracks.filter((t) => t.trackId !== clip.trackId);
	return {
		...doc,
		...(placed ? {} : { settings: { ...doc.settings, width: box.width, height: box.height } }),
		videoTracks: [{ trackId: clip.trackId, clips: [c] }],
		// A Track Matte Key still finds its track.
		matteTracks: [...(doc.matteTracks ?? []), ...others.map(({ trackId, clips }) => ({ trackId, clips }))],
	};
}
