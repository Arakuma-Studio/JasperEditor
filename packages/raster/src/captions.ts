// Caption clips (`packages/compositions/src/layers/CaptionsLayer.tsx`): the page of the current frame, line by line, with
// the spoken words in the highlight colour. One picture per page and set of lit words.
import type { CaptionPageWord, RenderCaptionSource, TextStyle } from '@jasper/project';
import { type FaceList, faceFor, FontTable } from './fonts.ts';
import type { BlockScene, TextScene } from './scene.ts';
import { RasterRefusal } from './refusal.ts';
import { rgba, StyleTable, styleScene, tidy } from './style.ts';

type Style = RenderCaptionSource['style'];

export type CaptionsPayload = {
	kind: 'captions';
	fonts: string[];
	/** The text's style and the same lit. */
	styles: TextScene['styles'];
	pages: { start: number; end: number; lines: CaptionPageWord[][] }[];
	highlight: Style['highlight']['mode'];
	block: Omit<BlockScene, 'text' | 'spans' | 'style'>;
	caps: boolean;
	place: NonNullable<TextScene['place']>;
};

/** Title-safe margin of the frame. */
const SAFE = 0.1;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** A word without its markup. Tags that change how it looks are refused; the others are hidden, as in the browser. */
function shown(text: string): string {
	return text.replace(/<([^>]*)>|\{\\[^}]*\}|&([a-z]+);/g, (all, tag?: string, entity?: string) => {
		if (entity !== undefined) return ENTITIES[entity] ?? all;
		if (tag === undefined) return '';
		const name = tag.trim().toLowerCase().replace(/^\//, '').split(/[\s.]/)[0];
		if (name === 'i' || name === 'b' || name === 'u')
			throw new RasterRefusal('caption-markup', `<${name}> in a caption`);
		return '';
	});
}

export function captionsPayload(
	source: RenderCaptionSource,
	box: { width: number; height: number },
	faces: FaceList,
): CaptionsPayload {
	const { style, pages } = source;
	if (source.standard === 'cea-608' && !faceFor(faces, style.fontId, style.weight, style.italic))
		throw new RasterRefusal('system-font', "the computer's monospace font");
	const fonts = new FontTable(faces);
	const text = style as unknown as TextStyle;
	const styles = [styleScene(text, fonts), styleScene({ ...text, fill: style.highlight.color }, fonts)];
	const { width: W, height: H } = box;
	const width = (Math.min(100, Math.max(1, style.boxWidthPct)) / 100) * W;
	const margin = (Math.min(45, Math.max(0, style.marginPct ?? 0)) / 100) * H;
	const side = style.align === 'left' ? 0 : style.align === 'right' ? 1 : 0.5;
	const x =
		style.positionPct == null
			? (W - width) / 2
			: Math.min(W - width, Math.max(0, (style.positionPct / 100) * W - width * side));
	const [y, height, anchor] =
		style.linePct != null
			? [(style.linePct / 100) * H, 0, 0]
			: style.placement === 'top'
				? [SAFE * H + margin, 0, 0]
				: style.placement === 'middle'
					? [0, H, 0.5]
					: [0, H - SAFE * H - margin, 1];
	const bg = style.background;
	return {
		kind: 'captions',
		fonts: fonts.names,
		styles,
		// Words keep their time and their text; nothing else of them is drawn.
		pages: pages.map((p) => ({
			start: p.start,
			end: p.end,
			lines: p.lines.map((l) => l.map((w) => ({ ...w, text: shown(w.text) }))),
		})),
		highlight: style.highlight.mode,
		block: {
			width: tidy(width),
			wrap: true,
			shrink: true,
			align: style.align === 'justify' ? 'center' : style.align,
			direction: style.direction,
			...(bg
				? {
						lineBox: {
							color: rgba(bg.color),
							padX: tidy(bg.paddingPx),
							padY: tidy(bg.paddingPx * 0.35),
							radius: tidy(bg.radiusPx),
						},
					}
				: {}),
		},
		caps: !!style.allCaps,
		place: { x: tidy(x), y: tidy(y), width: tidy(width), height: tidy(height), anchor, items: side },
	};
}

export const pageAt = (p: Pick<CaptionsPayload, 'pages'>, frame: number) =>
	p.pages.find((x) => x.start <= frame && frame < x.end);

/** The scene at a clip-local frame. */
export function captionsAt(p: CaptionsPayload, frame: number): TextScene {
	const page = pageAt(p, frame);
	const lit = (w: CaptionPageWord) =>
		p.highlight === 'word'
			? w.start <= frame && frame < w.end
			: p.highlight === 'karaoke' && w.start <= frame;
	return {
		type: 'text',
		fonts: p.fonts,
		styles: p.styles,
		blocks: (page?.lines ?? []).map((line): BlockScene => {
			let text = '';
			const spans: NonNullable<BlockScene['spans']> = [];
			const add = (s: string, style: number) => {
				if (!s) return;
				const from = text.length;
				text += p.caps ? s.toUpperCase() : s;
				const last = spans.at(-1);
				if (last?.style === style) last.to = text.length;
				else spans.push({ from, to: text.length, style });
			};
			for (const w of line) {
				if (w.space) add(' ', 0);
				add(w.text, lit(w) ? 1 : 0);
			}
			return { ...p.block, text, style: 0, ...(spans.some((s) => s.style) ? { spans } : {}) };
		}),
		place: p.place,
	};
}
