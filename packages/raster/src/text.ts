// The plain text block of a text clip (`packages/compositions/src/layers/text/block.ts`) as a scene. It does not change
// with time.
import { isVerticalText, type TextBox, type TextContent } from '@jasper/project';
import { type FaceList, FontTable } from './fonts.ts';
import type { BlockScene, FillBox, TextScene } from './scene.ts';
import { RasterRefusal } from './refusal.ts';
import { rgba, StyleTable, styledPieces, styleScene, tidy } from './style.ts';

type Source = { text: TextContent; box: TextBox };

/** The filled box behind a text: its box grown by the padding. */
export function backgroundOf(text: TextContent, box: { width: number; height: number }): FillBox | undefined {
	const bg = text.style.background;
	if (!bg || !(bg.color[3]! > 0)) return undefined;
	const p = bg.paddingPx;
	return {
		rect: [tidy(-p), tidy(-p), tidy(box.width + 2 * p), tidy(box.height + 2 * p)],
		color: rgba(bg.color),
		radius: tidy(bg.radiusPx),
	};
}

export function textScene(source: Source, faces: FaceList): TextScene {
	if (isVerticalText(source.text)) throw new RasterRefusal('vertical-text', 'vertical text');
	const fonts = new FontTable(faces);
	const styles = new StyleTable();
	const { text: content, box } = source;
	const base = styles.add(styleScene(content.style, fonts));
	let text = '';
	const spans: NonNullable<BlockScene['spans']> = [];
	for (const p of styledPieces(content)) {
		const from = text.length;
		// Capitals first: they may be longer than the letters (ß → SS).
		text += p.style.allCaps ? p.text.toUpperCase() : p.text;
		// A run that sets no tracking keeps the pixels of the block's, whatever its size (as CSS inherits a length).
		const style = styles.add({
			...styleScene(p.style, fonts),
			...(!p.tracks ? { spacing: tidy((content.style.trackingEm || 0) * content.style.sizePx) } : {}),
		});
		const last = spans.at(-1);
		if (last?.style === style) last.to = text.length;
		else spans.push({ from, to: text.length, style });
	}
	const plain = spans.every((s) => s.style === base);
	const background = backgroundOf(content, box);
	return {
		type: 'text',
		fonts: fonts.names,
		styles: styles.list,
		blocks: [
			{
				text,
				...(plain ? {} : { spans }),
				style: base,
				width: tidy(box.width),
				wrap: box.autoSize !== 'width',
				align: content.style.align,
				direction: content.style.direction,
			},
		],
		...(background ? { background } : {}),
	};
}
