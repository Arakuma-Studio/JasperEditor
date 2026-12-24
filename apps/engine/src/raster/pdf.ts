// Pages of PDF and Illustrator files: pdf.js, which also draws them in the preview, on a canvas of Skia. The canvas is an
// optional package: without it the pages are refused, and a browser draws them.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { PDFPageProxy } from 'pdfjs-dist';
import { Helper, type HelperMain } from './helper.ts';

type Asked = {
	file: string;
	page: number;
	/** The layer box the page is stretched over. */
	box: [width: number, height: number];
	/** The picture; null = only whether the page can be drawn. */
	picture: { x: number; y: number; scale: number; width: number; height: number } | null;
};

/** In the worker. */
const main: HelperMain<Asked> = (load, args, bring) => {
	const fs = load('node:fs') as typeof import('node:fs');
	const lib = bring(args.pdfjs as string) as Promise<typeof import('pdfjs-dist')>;
	const no = (why: string) => Object.assign(new Error(why), { refusal: 'pdf-feature' });
	let last: { file: string; page: number; proxy: Promise<PDFPageProxy> } | null = null;
	const open = async (file: string, page: number) => {
		const { getDocument, OPS } = await lib;
		const data = new Uint8Array(fs.readFileSync(file));
		const doc = await getDocument({ data, isEvalSupported: false, verbosity: 0 }).promise;
		const proxy = await doc.getPage(Math.min(Math.max(1, page), doc.numPages));
		// Text is set in another way by a browser, and this canvas has no filters, which masks are made with.
		const { fnArray, argsArray } = await proxy.getOperatorList();
		const masks = [
			OPS.paintImageMaskXObject,
			OPS.paintImageMaskXObjectGroup,
			OPS.paintImageMaskXObjectRepeat,
			OPS.paintSolidColorImageMask,
		];
		fnArray.forEach((op, i) => {
			const a = argsArray[i] as unknown[] | null;
			if (op === OPS.setFont) throw no('text');
			if (masks.includes(op)) throw no('an image mask');
			if (
				op === OPS.setGState &&
				((a?.[0] ?? []) as [string, unknown][]).some(([k, v]) => ['SMask', 'TR'].includes(k) && v)
			)
				throw no('a soft mask');
			if ([OPS.setFillColorN, OPS.setStrokeColorN].includes(op) && a?.[0] === 'TilingPattern')
				throw no('a tiled pattern');
		});
		if ((await proxy.getAnnotations()).some((a: { subtype?: string }) => a.subtype !== 'Link'))
			throw no('notes on the page');
		return proxy;
	};
	return async ({ file, page, box, picture }) => {
		if (last?.file !== file || last.page !== page) {
			void last?.proxy.then((p) => p.cleanup()).catch(() => {});
			last = { file, page, proxy: open(file, page) };
		}
		const proxy = await last.proxy;
		if (!picture) return null;
		const { x, y, scale, width, height } = picture;
		const { createCanvas } = load(args.canvas as string) as typeof import('@napi-rs/canvas');
		const canvas = createCanvas(width, height);
		const context = canvas.getContext('2d');
		context.beginPath();
		context.rect(-x * scale, -y * scale, box[0] * scale, box[1] * scale);
		context.clip();
		// pdf.js goes on from the path it finds.
		context.beginPath();
		const base = proxy.getViewport({ scale: 1 });
		const [sx, sy] = [(box[0] * scale) / base.width, (box[1] * scale) / base.height];
		await proxy.render({
			canvasContext: context as unknown as CanvasRenderingContext2D,
			viewport: proxy.getViewport({ scale: sx }),
			transform: [1, 0, 0, sy / sx, -x * scale, -y * scale],
			background: 'rgba(0,0,0,0)',
		}).promise;
		const { data } = context.getImageData(0, 0, width, height);
		for (let i = 0; i < data.length; i += 4) {
			const a = data[i + 3]!;
			if (a < 255) for (let c = 0; c < 3; c++) data[i + c] = Math.round((data[i + c]! * a) / 255);
		}
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	};
};

/** Answers with the premultiplied pixels of a page, or null when none are asked. */
export const pdfPages = () =>
	new Helper<Asked, Uint8Array | null>(main, () => {
		const from = createRequire(import.meta.url);
		const pdfjs = from.resolve('pdfjs-dist/legacy/build/pdf.mjs');
		return { pdfjs: pathToFileURL(pdfjs).href, canvas: from.resolve('@napi-rs/canvas') };
	});
