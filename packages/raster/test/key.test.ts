import type { RenderVisualClip } from '@jasper/project';
import { defaultTextStyle } from '@jasper/project';
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { type Measured, rasterKey, rasterPicture } from '../src/index.ts';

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

const measured: Measured = { ink: [0, 0, 8, 8], width: 8, height: 8, lines: [], cells: [], metrics: [] };

const key = async (c: RenderVisualClip, list = fonts, file = 'a') => {
	const p = await rasterPicture(c, {
		fonts: list,
		fps: { num: 30, den: 1 },
		frame: { width: 1920, height: 1080 },
		measure: async () => measured,
	});
	if ('refused' in p) throw new Error(p.refused);
	return rasterKey(
		{ width: 8, height: 8, rect: [0, 0, 8, 8], scale: 1, frames: null, payload: p.payload },
		(name) => `${file} ${name}`,
	);
};

it('names a picture by what it shows, not by where or when the clip is', async () => {
	const base = await key(clip());
	await fc.assert(
		fc.asyncProperty(fc.nat(1e6), fc.nat(100), fc.string(), async (start, opacity, clipId) => {
			const other = { start, opacity, clipId, duration: start + 1 } as unknown as Partial<RenderVisualClip>;
			expect(await key(clip(other))).toBe(base);
		}),
	);
	// Another session signs other URLs for the same file.
	expect(
		await key(clip(), [{ ...fonts[0]!, url: 'https://e/fonts/inter/inter-latin-400-normal.woff2?sig=b' }]),
	).toBe(base);
	expect(await key(clip({}, 'Hallo'))).not.toBe(base);
	expect(await key(clip(), fonts, 'replaced file')).not.toBe(base);
});
