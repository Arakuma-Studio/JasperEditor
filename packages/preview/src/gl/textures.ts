// Textures and render targets of the preview, reused by size: making one costs more than drawing into it.
export type Tex = {
	t: WebGLTexture;
	w: number;
	h: number;
	/** Internal format; targets have a framebuffer. */
	format: number;
	levels: number;
	fbo: WebGLFramebuffer | null;
	/** The smaller levels show the current content. */
	mipped: boolean;
	bytes: number;
};

export const levelsOf = (w: number, h: number) => 1 + Math.floor(Math.log2(Math.max(w, h)));

export class Textures {
	private readonly free = new Map<string, Tex[]>();
	private freeBytes = 0;

	constructor(
		readonly gl: WebGL2RenderingContext,
		/** Bytes of unused textures kept for reuse. */
		private readonly spare = 256 * 1024 * 1024,
	) {}

	private pixelBytes(format: number): number {
		const { gl } = this;
		switch (format) {
			case gl.R8:
			case gl.R8UI:
				return 1;
			case gl.RG8:
			case gl.RG8UI:
			case gl.R16UI:
				return 2;
			case gl.RGBA16F:
				return 8;
			case gl.RGBA32F:
				return 16;
			default:
				return 4;
		}
	}

	/** A texture whose content is undefined. */
	take(w: number, h: number, format: number, o: { target?: boolean; mips?: boolean } = {}): Tex {
		const levels = o.mips ? levelsOf(w, h) : 1;
		const list = this.free.get(`${w}x${h}:${format}:${levels}:${!!o.target}`);
		const hit = list?.pop();
		if (hit) {
			this.freeBytes -= hit.bytes;
			hit.mipped = false;
			return hit;
		}
		const { gl } = this;
		const t = gl.createTexture()!;
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, t);
		gl.texStorage2D(gl.TEXTURE_2D, levels, format, w, h);
		let fbo: WebGLFramebuffer | null = null;
		if (o.target) {
			fbo = gl.createFramebuffer();
			gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
			const at = format === gl.DEPTH_COMPONENT24 ? gl.DEPTH_ATTACHMENT : gl.COLOR_ATTACHMENT0;
			gl.framebufferTexture2D(gl.FRAMEBUFFER, at, gl.TEXTURE_2D, t, 0);
		}
		const bytes = Math.round(w * h * this.pixelBytes(format) * (levels > 1 ? 4 / 3 : 1));
		return { t, w, h, format, levels, fbo, mipped: false, bytes };
	}

	give(x: Tex): void {
		if (this.freeBytes + x.bytes > this.spare) {
			// Drop the size that has waited longest rather than the one in use now.
			for (const [k, list] of this.free) {
				while (list.length && this.freeBytes + x.bytes > this.spare) this.drop(list.shift()!);
				if (!list.length) this.free.delete(k);
				if (this.freeBytes + x.bytes <= this.spare) break;
			}
		}
		const key = `${x.w}x${x.h}:${x.format}:${x.levels}:${!!x.fbo}`;
		const list = this.free.get(key) ?? [];
		this.free.delete(key);
		this.free.set(key, list);
		list.push(x);
		this.freeBytes += x.bytes;
	}

	private drop(x: Tex): void {
		this.freeBytes -= x.bytes;
		this.gl.deleteTexture(x.t);
		if (x.fbo) this.gl.deleteFramebuffer(x.fbo);
	}

	/** The smaller levels of `x`, made again if it was written since. */
	mip(x: Tex): void {
		if (x.mipped || x.levels === 1) return;
		this.gl.generateMipmap(this.gl.TEXTURE_2D);
		x.mipped = true;
	}
}
