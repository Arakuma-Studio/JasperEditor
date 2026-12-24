// Pictures the engine sends, kept as textures within a budget.
import type { Executor } from './gl/executor.ts';
import type { Tex } from './gl/textures.ts';

export type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Milliseconds before a request is made again, doubled up to `SLOWEST`. */
const AGAIN = 500;
const SLOWEST = 2000;

/** A proxy that does not reach the engine, or an engine on its way out: its own refusals name a code. */
async function away(res: Response): Promise<boolean> {
	if (res.status !== 503) return res.status === 502;
	const body = (await res
		.clone()
		.json()
		.catch(() => null)) as { error?: { code?: string } } | null;
	return !body?.error?.code;
}

/** Waits for an engine that does not answer: it restarts, or the network is gone for a moment. */
export function patient<P>(
	fetcher: (path: P, init?: RequestInit) => Promise<Response>,
	wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): (path: P, init?: RequestInit) => Promise<Response> {
	return async (path, init) => {
		for (let ms = AGAIN; ; ms = Math.min(SLOWEST, ms * 2)) {
			const res = await fetcher(path, init).catch(() => null);
			if (res && !(await away(res))) return res;
			init?.signal?.throwIfAborted();
			await wait(ms);
		}
	};
}

export async function post(fetcher: Fetch, path: string, body: unknown): Promise<Response> {
	const res = await fetcher(path, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
	if (res.ok) return res;
	const e = (await res.json().catch(() => null)) as { error?: { message?: string }; message?: string } | null;
	throw new Error(e?.error?.message ?? e?.message ?? `${path}: HTTP ${res.status}`);
}

export type Entry = { tex: Tex | null; error: string | null; used: number };

let zeros = new Uint8Array(0);
function blank(bytes: number): Uint8Array<ArrayBuffer> {
	if (zeros.length < bytes) zeros = new Uint8Array(bytes);
	return zeros;
}

/** Textures by key, the least used dropped first. */
export class Shelf {
	readonly map = new Map<string, Entry>();
	private bytes = 0;
	private clock = 0;

	constructor(
		private readonly x: Executor,
		private readonly budget: number,
	) {}

	/** Undefined = never asked for. */
	get(key: string): Entry | undefined {
		const e = this.map.get(key);
		if (e) e.used = ++this.clock;
		return e;
	}

	ask(key: string): Entry {
		const e: Entry = { tex: null, error: null, used: ++this.clock };
		this.map.set(key, e);
		return e;
	}

	/** `rect` = where the pixels lie when they are not the whole picture; the rest is transparent. */
	put(
		e: Entry,
		w: number,
		h: number,
		px: Uint8Array<ArrayBuffer> | ImageBitmap,
		rect?: readonly [number, number, number, number],
	): void {
		const { gl, textures } = this.x;
		const t = textures.take(w, h, gl.RGBA8, { mips: true });
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, t.t);
		if (rect && (rect[2] < w || rect[3] < h)) {
			// (textures are used again: what the last picture left has to go)
			gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, blank(w * h * 4));
		}
		const [x, y, pw, ph] = rect ?? [0, 0, w, h];
		if (px instanceof Uint8Array)
			gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, pw, ph, gl.RGBA, gl.UNSIGNED_BYTE, px);
		else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
		e.tex = t;
		this.bytes += t.bytes;
	}

	/** Makes room. Never while a frame is being drawn. */
	tidy(): void {
		if (this.bytes <= this.budget) return;
		const all = [...this.map].filter(([, e]) => e.tex).sort((a, b) => a[1].used - b[1].used);
		for (const [key, e] of all) {
			if (this.bytes <= this.budget * 0.8) break;
			this.bytes -= e.tex!.bytes;
			this.x.textures.give(e.tex!);
			this.map.delete(key);
		}
	}

	clear(): void {
		for (const e of this.map.values()) if (e.tex) this.x.textures.give(e.tex);
		this.map.clear();
		this.bytes = 0;
	}
}
