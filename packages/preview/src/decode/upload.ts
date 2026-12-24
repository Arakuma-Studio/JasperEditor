// VideoFrame → planes on the GPU. `copyTo` gives the exact code values; the frame goes back to the decoder at once.
import type { Executor } from '../gl/executor.ts';
import type { Tex } from '../gl/textures.ts';
import type { Planes } from '../gl/yuv.ts';

type Format = { depth: number; layout: Planes['layout']; sub: [number, number] };

/** The formats decoders give. */
function formatOf(name: string | null): Format | null {
	if (!name) return null;
	if (/^(RGB|BGR)/.test(name)) return { depth: 8, layout: 'rgba', sub: [1, 1] };
	const m = /^(I420|I422|I444|NV12)A?(?:P(10|12))?$/.exec(name);
	if (!m) return null;
	const sub: [number, number] = m[1] === 'I444' ? [1, 1] : m[1] === 'I422' ? [2, 1] : [2, 2];
	return { depth: Number(m[2] ?? 8), layout: m[1] === 'NV12' ? 'semi' : 'planar', sub };
}

export class Uploader {
	private readonly buffers: Uint8Array<ArrayBuffer>[] = [];
	/** Frames being copied. */
	pending = 0;

	constructor(private readonly x: Executor) {}

	/** Copies `f` out and closes it. `opacity`: a picture whose luma is the opacity of `f` (WebM keeps it apart). */
	async planes(f: VideoFrame, opacity: VideoFrame | null = null): Promise<Planes> {
		if (!opacity) return this.one(f);
		const [p, a] = await Promise.all([this.one(f), this.one(opacity)]);
		if (a.chroma) this.x.textures.give(a.chroma);
		if (p.alpha) this.x.textures.give(p.alpha);
		if (a.layout === 'rgba' || a.w !== p.w || a.h !== p.h || a.depth !== p.depth) {
			for (const t of [p.luma, p.chroma, a.luma]) if (t) this.x.textures.give(t);
			throw new Error('its opacity is of another size or kind');
		}
		return { ...p, alpha: a.luma, bytes: p.luma.bytes + (p.chroma?.bytes ?? 0) + a.luma.bytes };
	}

	private async one(f: VideoFrame): Promise<Planes> {
		const fmt = formatOf(f.format);
		const rect = f.visibleRect!;
		const [w, h] = [rect.width, rect.height];
		this.pending++;
		let buf: Uint8Array<ArrayBuffer> | undefined;
		try {
			if (!fmt || fmt.layout === 'rgba') return await this.converted(f, w, h);
			const s = fmt.depth > 8 ? 2 : 1;
			const cw = Math.ceil(w / fmt.sub[0]);
			const ch = Math.ceil(h / fmt.sub[1]);
			const [y, c] = [w * h * s, cw * ch * s];
			const size = y + 2 * c;
			const alpha = f.format!.includes('A') ? w * h * s : 0;
			buf = this.buffers.pop();
			if (!buf || buf.length < size + alpha) buf = new Uint8Array(size + alpha);
			const layout: PlaneLayout[] =
				fmt.layout === 'semi'
					? [
							{ offset: 0, stride: w * s },
							{ offset: y, stride: 2 * cw * s },
							...(alpha ? [{ offset: size, stride: w * s }] : []),
						]
					: [
							{ offset: 0, stride: w * s },
							{ offset: y, stride: cw * s },
							{ offset: y + c, stride: cw * s },
							...(alpha ? [{ offset: size, stride: w * s }] : []),
						];
			await f.copyTo(buf, { layout });
			const luma = this.plane(buf, 0, w, h, s, 1);
			const chroma =
				fmt.layout === 'semi' ? this.plane(buf, y, cw, ch, s, 2) : this.plane(buf, y, cw, 2 * ch, s, 1);
			const clear = alpha ? this.plane(buf, size, w, h, s, 1) : null;
			const bytes = luma.bytes + chroma.bytes + (clear?.bytes ?? 0);
			return { w, h, ...fmt, luma, chroma, alpha: clear, bytes };
		} finally {
			f.close();
			this.pending--;
			if (buf && this.buffers.length < 8) this.buffers.push(buf);
		}
	}

	private plane(b: Uint8Array, at: number, w: number, h: number, size: number, parts: 1 | 2): Tex {
		const { gl } = this.x;
		if (size === 2 && parts === 2) throw new Error('10-bit UV pairs are not known');
		const internal = size === 2 ? gl.R16UI : parts === 2 ? gl.RG8 : gl.R8;
		const format = size === 2 ? gl.RED_INTEGER : parts === 2 ? gl.RG : gl.RED;
		const t = this.x.textures.take(w, h, internal);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, t.t);
		const n = w * h * parts;
		if (size === 2)
			gl.texSubImage2D(
				gl.TEXTURE_2D,
				0,
				0,
				0,
				w,
				h,
				format,
				gl.UNSIGNED_SHORT,
				new Uint16Array(b.buffer, at, n),
			);
		else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, format, gl.UNSIGNED_BYTE, b.subarray(at, at + n));
		return t;
	}

	/** A frame only the browser can read (RGB, or on the GPU in a format of its own): its own conversion. */
	private async converted(f: VideoFrame, w: number, h: number): Promise<Planes> {
		const bitmap = await createImageBitmap(f, { colorSpaceConversion: 'none' });
		const { gl } = this.x;
		const luma = this.x.textures.take(w, h, gl.RGBA8);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, luma.t);
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
		bitmap.close();
		return {
			w,
			h,
			depth: 8,
			layout: 'rgba',
			sub: [1, 1],
			luma,
			chroma: null,
			alpha: null,
			bytes: luma.bytes,
		};
	}
}
