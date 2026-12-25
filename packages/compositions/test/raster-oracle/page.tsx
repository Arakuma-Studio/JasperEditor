// Browser page of the raster oracle (`apps/engine/test/raster/chrome.ts`): draws one clip with the product's own layer
// component on nothing, its layer box at (margin, margin), and measures where each character went.

import { Thumbnail } from '@remotion/player';
import { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { drawPdfPage, type LayerProps, layerComponentFor, loadFontFace } from '../../src/index.ts';

/** `OracleCase` of `apps/engine/test/raster/chrome.ts`. */
type OracleCase = {
	name: string;
	clip: LayerProps['clip'];
	fonts: LayerProps['fonts'];
	local?: number;
	content?: number;
	media?: LayerProps['media'];
};

const root = createRoot(document.getElementById('root')!);

function Layer({ c, margin, ready }: { c: OracleCase; margin: number; ready: () => void }) {
	const box = c.clip.intrinsicBox;
	const layer = {
		clip: {
			effects: [],
			blendMode: 'normal',
			start: 0,
			sourceIn: 0,
			speed: { rate: 1, reverse: false },
			...(c.clip as object),
		},
		props: {
			transform: null,
			opacity: 100,
			effects: [],
			masks: [],
			matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
			projective: null,
			box,
			crop: null,
		},
		localFrame: c.local ?? 0,
		contentTime: c.content ?? 0,
		fps: 30,
		media: c.media ?? null,
		options: { isPreview: false, useProxies: false, transparentBackground: true },
		fonts: c.fonts,
	} as unknown as LayerProps;
	const Component = layerComponentFor(layer);
	useLayoutEffect(ready);
	return (
		<div style={{ position: 'absolute', left: margin, top: margin }}>
			<Component {...layer} />
		</div>
	);
}

/** Some layers ask for the composition they are in. */
function Page(p: Parameters<typeof Layer>[0]) {
	return (
		<Thumbnail
			component={Layer as never}
			inputProps={p as never}
			frameToDisplay={0}
			durationInFrames={1}
			fps={30}
			compositionWidth={2560}
			compositionHeight={1600}
			style={{ width: 2560, height: 1600 }}
		/>
	);
}

const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

/** Until the media of the layer is on the page. */
async function loaded({ media, clip }: OracleCase): Promise<void> {
	const img = document.querySelector<HTMLImageElement>('img[data-vector]');
	await img?.decode();
	while (media?.lottie && !document.querySelector('[data-lottie] svg')) await frame();
	if (media?.vector?.format !== 'pdf') return;
	// The layer does not say when its page is drawn: another canvas is, by the same function.
	const canvas = document.createElement('canvas');
	const { width, height } = clip.intrinsicBox;
	await drawPdfPage(canvas, media.loaderUrl!, media.vector.page, width, height);
	document.querySelector('canvas[data-vector]')!.replaceWith(canvas);
}

async function show(c: OracleCase, margin: number): Promise<void> {
	await Promise.all((c.fonts ?? []).map((f) => loadFontFace(f)));
	await new Promise<void>((ready, fail) => {
		window.addEventListener('error', (e) => fail(e.error), { once: true });
		root.render(<Page key={c.name} c={c} margin={margin} ready={ready} />);
	});
	await loaded(c);
	// Layers may measure and render again before they paint.
	for (let i = 0; i < 3; i++) await frame();
}

/** `[left, width, top, height]` of every grapheme of the text block, from its box; null = no box. */
function cells(margin: number): ([number, number, number, number] | null)[] {
	const p = document.querySelector('[data-text-block]');
	if (!p) return [];
	const out: ([number, number, number, number] | null)[] = [];
	const nodes = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
	const range = document.createRange();
	for (let n = nodes.nextNode(); n; n = nodes.nextNode()) {
		const text = n.textContent ?? '';
		for (const s of new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(text)) {
			range.setStart(n, s.index);
			range.setEnd(n, s.index + s.segment.length);
			const r = [...range.getClientRects()].find((x) => x.width > 0) ?? range.getClientRects()[0];
			out.push(r ? [r.left - margin, r.width, r.top - margin, r.height] : null);
		}
	}
	return out;
}

Object.assign(window, { oracle: { show, cells } });
