import { describe, expect, it } from 'vitest';
import { hiddenFor, hiddenSpans, type RenderSnapshot, type RenderVisualClip } from '../src/index.ts';

const still = <T>(value: T) => ({ value, keyframes: [] });
const clip = (over: Partial<RenderVisualClip>): RenderVisualClip =>
	({
		clipId: 'c',
		kind: 'video',
		start: 0,
		duration: 100,
		sourceIn: 0,
		speed: { rate: 1, reverse: false },
		source: { mediaId: 'm' },
		transform: {
			position: still([50, 25]),
			anchor: still([50, 25]),
			scale: still(100),
			scaleWidth: still(100),
			uniformScale: true,
			rotation: still(0),
			flipH: false,
			flipV: false,
		},
		opacity: still(100),
		blendMode: 'normal',
		effects: [],
		intrinsicBox: { width: 100, height: 50 },
		...over,
	}) as RenderVisualClip;
const doc = (tracks: RenderVisualClip[][], media: object = {}) =>
	({
		settings: { width: 100, height: 50 },
		media: { m: { url: 'u', proxyUrl: null, kind: 'video', ...media } },
		videoTracks: tracks.map((clips, i) => ({ trackId: `t${i}`, clips })),
	}) as unknown as RenderSnapshot;

describe('hidden video layers', () => {
	const low = clip({ clipId: 'low', duration: 300 });
	it('hides a video where opaque full-frame videos above cover it, joined across cuts', () => {
		const d = doc([[low], [clip({ start: 50, duration: 50 }), clip({ start: 100, duration: 20 })]]);
		const spans = hiddenSpans(d).get(low);
		expect(spans).toEqual([[50, 120]]);
		expect(hiddenFor(spans, 49, 10, 300)).toBe(false);
		expect(hiddenFor(spans, 50, 10, 300)).toBe(true);
		// mounted again `lead` frames before it shows
		expect(hiddenFor(spans, 110, 10, 300)).toBe(false);
		// nothing to show after the end of the clip
		expect(hiddenFor(spans, 119, 10, 120)).toBe(true);
	});
	it.each([
		['translucent', { opacity: still(99) }],
		[
			'moving',
			{
				opacity: {
					value: 100,
					keyframes: [0, 9].map((t) => ({
						id: `k${t}`,
						time: t,
						value: 100,
						interpolation: 'linear',
					})),
				},
			},
		],
		['blended', { blendMode: 'multiply' }],
		['smaller than the frame', { intrinsicBox: { width: 98, height: 50 } }],
		['effected', { effects: [{ id: 'e', effectId: 'x', enabled: true, params: {} }] }],
		['fading', { fades: [{ start: 0, end: 5, from: 0, to: 1 }] }],
		['masked', { masks: [{}] }],
	])('keeps what is under a %s layer', (_n, over) => {
		expect(hiddenSpans(doc([[low], [clip(over as never)]])).size).toBe(0);
	});
	it('keeps what is under media with alpha', () => {
		expect(hiddenSpans(doc([[low], [clip({})]], { alpha: true })).size).toBe(0);
	});
});
