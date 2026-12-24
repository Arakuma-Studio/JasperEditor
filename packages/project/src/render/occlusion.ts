// Occlusion: the frames in which a video layer is entirely under an opaque full-frame layer of a track above. The
// picture is the same without it, so a preview need not decode or draw it there.

import { cropWindow } from './crop.ts';
import { resolveCachedLayerProps } from './scene.ts';
import type { RenderSnapshot, RenderVisualClip } from './snapshot.ts';

export type FrameSpans = readonly (readonly [start: number, end: number])[];

const EPS = 0.01;

/** Hides everything under it on every frame it covers: decided from its values, never guessed. */
function isOpaqueFullFrame(c: RenderVisualClip, doc: Pick<RenderSnapshot, 'media' | 'settings'>): boolean {
	if (c.kind !== 'video' || !('mediaId' in c.source) || c.blendMode !== 'normal' || c.threeD) return false;
	if (c.masks?.length || c.fades?.length || c.headHandle || c.tailHandle || c.baked) return false;
	if (c.effects.some((fx) => fx.enabled)) return false;
	const m = doc.media[c.source.mediaId];
	if (!m || m.kind !== 'video' || m.alpha || m.pixel || (m.browserDecodable === false && !m.proxyUrl))
		return false;
	const p = resolveCachedLayerProps(c, c.sourceIn);
	// the cache answers with the same object at any time only for a clip without animated values
	if (resolveCachedLayerProps(c, c.sourceIn + 1) !== p) return false;
	if (p.opacity < 100 || p.projective || cropWindow(p.effects) || p.matrix.b !== 0 || p.matrix.c !== 0)
		return false;
	const { x, y, width, height } = p.bounds;
	return (
		x <= EPS && y <= EPS && x + width >= doc.settings.width - EPS && y + height >= doc.settings.height - EPS
	);
}

const cache = new WeakMap<object, Map<RenderVisualClip, FrameSpans>>();

/** The hidden spans (sequence frames, end exclusive) of the video clips that have some. */
export function hiddenSpans(
	doc: Pick<RenderSnapshot, 'videoTracks' | 'matteTracks' | 'media' | 'settings'>,
): ReadonlyMap<RenderVisualClip, FrameSpans> {
	const hit = cache.get(doc);
	if (hit) return hit;
	const out = new Map<RenderVisualClip, FrameSpans>();
	cache.set(doc, out);
	let above: [number, number][] = [];
	for (let i = doc.videoTracks.length - 1; i >= 0; i--) {
		const t = doc.videoTracks[i]!;
		for (const c of t.clips) {
			if (c.kind !== 'video' || !above.length) continue;
			const a = c.start - (c.headHandle ?? 0);
			const b = c.start + c.duration + (c.tailHandle ?? 0);
			const spans = above
				.filter(([s, e]) => e > a && s < b)
				.map(([s, e]) => [Math.max(a, s), Math.min(b, e)] as const);
			if (spans.length) out.set(c, spans);
		}
		const sides = new Set(t.transitions?.flatMap((x) => [x.outgoingClipId, x.incomingClipId]));
		const own = t.clips
			.filter((c) => !sides.has(c.clipId) && isOpaqueFullFrame(c, doc))
			.map((c): [number, number] => [c.start, c.start + c.duration]);
		if (!own.length) continue;
		const merged: [number, number][] = [];
		for (const s of [...above, ...own].sort((p, q) => p[0] - q[0])) {
			const last = merged.at(-1);
			if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
			else merged.push([...s]);
		}
		above = merged;
	}
	return out;
}

/** True when `frame` and the `lead` frames after it are hidden (a layer is mounted `lead` frames before it shows). */
export function hiddenFor(spans: FrameSpans | undefined, frame: number, lead: number, end: number): boolean {
	return !!spans?.some(([s, e]) => frame >= s && frame < e && (frame + lead < e || e >= end));
}
