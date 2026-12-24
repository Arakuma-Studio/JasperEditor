import type { RenderVisualClip } from '@jasper/project';
import { defaultTextStyle } from '@jasper/project';
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { rasterKey, rasterPayload } from '../src/index.ts';

const fonts = [
	{
		fontId: 'f',
		family: 'x',
		weight: 400,
		style: 'normal' as const,
		url: 'http://127.0.0.1:1/fonts/inter/inter-latin-400-normal.woff2?sig=a',
	},
];
const clip = (over: Partial<RenderVisualClip> = {}, text = 'Hello') =>
	({
		clipId: 'c1',
		kind: 'text',
		start: 0,
		duration: 60,
		opacity: 100,
		effects: [],
		intrinsicBox: { width: 800, height: 200 },
		source: {
			text: { text, style: defaultTextStyle('f') },
			box: { width: 800, height: 200, autoSize: 'height' },
		},
		...over,
	}) as unknown as RenderVisualClip;

const key = (c: RenderVisualClip, list = fonts) => {
	const payload = rasterPayload(c, { fonts: list });
	if ('refused' in payload) throw new Error(payload.refused);
	return rasterKey({
		producer: 'text',
		width: 8,
		height: 8,
		rect: [0, 0, 8, 8],
		scale: 1,
		frames: null,
		payload,
	});
};

it('names a picture by what it shows, not by where or when the clip is', () => {
	const base = key(clip());
	fc.assert(
		fc.property(fc.nat(1e6), fc.nat(100), fc.string(), (start, opacity, clipId) => {
			expect(key(clip({ start, opacity, clipId, duration: start + 1 } as Partial<RenderVisualClip>))).toBe(
				base,
			);
		}),
	);
	// Another session signs other URLs for the same file.
	expect(
		key(clip(), [{ ...fonts[0]!, url: 'https://e/fonts/inter/inter-latin-400-normal.woff2?sig=b' }]),
	).toBe(base);
	expect(key(clip({}, 'Hallo'))).not.toBe(base);
});
