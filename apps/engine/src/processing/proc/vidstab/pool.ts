// Worker threads for vid.stab, each with its own vidstab.wasm instance.
//   DetectPool: motion detection. A frame is only compared with the one before it, so the workers take chunks of the
//               clip that start one frame early (glue.c vsx_detect_restart): the motions are those of one instance.
//   WarpPool:   16-bit warp, one row band of the frame per worker. The frame travels through SharedArrayBuffers (one
//               copy in, one copy out); every worker only copies the source rows its band can reach (math.ts
//               sourceRows).
// A worker is an eval'd CommonJS string so it works the same from source (tsx/vitest) and from the esbuild bundle (no
// extra file to locate); the compiled WebAssembly.Module is shared with it through workerData.
import { Worker } from 'node:worker_threads';
import { rowBands, sourceRows } from './math.ts';
import { LM_STRIDE, VidstabWasm, type VsDetectParams, type VsTransform } from './wasm.ts';

/** The module's instance inside a worker: `ex` (exports) and `mem`. */
const INSTANCE_SOURCE = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
let mem = null;
const bad = () => 8;
const imports = { wasi_snapshot_preview1: {
	environ_sizes_get: (c, s) => { const v = new DataView(mem.buffer); v.setUint32(c, 0, true); v.setUint32(s, 0, true); return 0; },
	environ_get: () => 0,
	clock_time_get: (_id, _p, out) => { new DataView(mem.buffer).setBigUint64(out, process.hrtime.bigint(), true); return 0; },
	fd_write: (_fd, iovs, n, written) => { const v = new DataView(mem.buffer); let t = 0; for (let i = 0; i < n; i++) t += v.getUint32(iovs + i * 8 + 4, true); v.setUint32(written, t, true); return 0; },
	fd_prestat_get: bad, fd_prestat_dir_name: bad, fd_close: bad, fd_fdstat_get: bad, fd_fdstat_set_flags: bad,
	fd_read: bad, fd_seek: bad, path_open: () => 52,
	proc_exit: (code) => { throw new Error('vidstab.wasm proc_exit(' + code + ')'); },
} };
const ex = new WebAssembly.Instance(workerData.module, imports).exports;
mem = ex.memory;
ex._initialize();
`;

const DETECT_SOURCE = `${INSTANCE_SOURCE}
const { width, height, p } = workerData;
const bytes = width * height;
let ready = false;
parentPort.on('message', (m) => {
	try {
		if (!ready && ex.vsx_detect_init(width, height, p.shakiness, p.accuracy, p.stepSize, p.minContrast) !== 0)
			throw new Error('vid.stab detect init failed');
		ready = true;
		ex.vsx_detect_restart();
		const motions = [];
		for (let i = 0; i < m.count; i++) {
			new Uint8Array(mem.buffer, ex.vsx_detect_luma(), bytes).set(new Uint8Array(m.luma, i * bytes, bytes));
			const n = ex.vsx_detect_frame();
			if (n < 0) throw new Error('vid.stab motion detection failed');
			if (i >= m.skip) motions.push(new Float64Array(mem.buffer, ex.vsx_detect_motions(), n * ${LM_STRIDE}).slice());
		}
		parentPort.postMessage({ motions });
	} catch (e) {
		parentPort.postMessage({ error: String((e && e.stack) || e) });
	}
});
`;

const WARP_SOURCE = `${INSTANCE_SOURCE}
let srcPtr = 0, srcCap = 0, dstPtr = 0, dstCap = 0;
function reserve(ptr, cap, bytes) {
	if (bytes <= cap) return [ptr, cap];
	if (ptr) ex.vsx_free(ptr);
	const p = ex.vsx_malloc(bytes);
	if (!p) throw new Error('vidstab.wasm: out of memory');
	return [p, bytes];
}
parentPort.on('message', (m) => {
	try {
		const rowBytes = m.width * 6;
		const srcLen = (m.row1 - m.row0) * rowBytes;
		const dstLen = (m.y1 - m.y0) * rowBytes;
		[srcPtr, srcCap] = reserve(srcPtr, srcCap, srcLen + 16);
		[dstPtr, dstCap] = reserve(dstPtr, dstCap, dstLen + 16);
		new Uint8Array(mem.buffer, srcPtr, srcLen).set(new Uint8Array(m.src, m.row0 * rowBytes, srcLen));
		ex.vsx_warp_rgb48(srcPtr, m.row0, m.row1 - m.row0, dstPtr, m.width, m.height, m.t.x, m.t.y, m.t.alpha, m.t.zoom, m.border, m.y0, m.y1);
		new Uint8Array(m.dst, m.y0 * rowBytes, dstLen).set(new Uint8Array(mem.buffer, dstPtr, dstLen));
		parentPort.postMessage({ id: m.id });
	} catch (e) {
		parentPort.postMessage({ id: m.id, error: String((e && e.stack) || e) });
	}
});
`;

/** Frames whose motions one detection message returns. */
const DETECT_CHUNK = 16;

/**
 * vid.stab motion detection of a clip: `add` every 8-bit luma frame in order, then `finish` gives each frame's
 * LocalMotions. In worker threads (threads ≥ 2; one chunk per worker plus the one being filled are in memory) or on
 * the calling thread (threads = 1).
 */
export class DetectPool {
	private readonly workers: Worker[] = [];
	private readonly idle: Worker[] = [];
	private readonly running = new Map<Worker, (motions: Float64Array[]) => void>();
	private readonly motions: Float64Array[][] = [];
	private frames: Uint8Array[] = [];
	/** The frame before the chunk being filled. */
	private before: Uint8Array | null = null;
	private failed: Error | null = null;
	private wake: (() => void) | null = null;

	private constructor(
		private readonly frameBytes: number,
		private readonly local: VidstabWasm | null,
	) {}

	static async create(
		module: WebAssembly.Module,
		threads: number,
		size: { width: number; height: number },
		p: VsDetectParams,
	): Promise<DetectPool> {
		const local = threads < 2 ? await VidstabWasm.create(module) : null;
		local?.detectInit(size.width, size.height, p);
		const pool = new DetectPool(size.width * size.height, local);
		for (let i = 0; !local && i < threads; i++) {
			const w = new Worker(DETECT_SOURCE, { eval: true, workerData: { module, ...size, p } });
			w.on('message', (m: { motions?: Float64Array[]; error?: string }) => {
				if (!m.motions) return pool.fail(new Error(m.error));
				pool.running.get(w)?.(m.motions);
				pool.running.delete(w);
				pool.idle.push(w);
				pool.wake?.();
			});
			w.on('error', (e) => pool.fail(e instanceof Error ? e : new Error(String(e))));
			w.on('exit', (code) => pool.fail(new Error(`vid.stab detection worker exited (${code})`)));
			pool.workers.push(w);
			pool.idle.push(w);
		}
		return pool;
	}

	private fail(e: Error): void {
		this.failed ??= e;
		this.wake?.();
	}

	/** Until `done`; throws what a worker failed with. */
	private async until(done: () => boolean): Promise<void> {
		while (!this.failed && !done()) await new Promise<void>((resolve) => (this.wake = resolve));
		if (this.failed) throw this.failed;
	}

	/** Waits while every worker is busy and a whole chunk is ready for the next one. */
	async add(luma: Uint8Array): Promise<void> {
		if (this.local) this.motions.push([this.local.detectFrame(luma)]);
		else if (this.frames.push(luma) === DETECT_CHUNK) await this.send();
	}

	async finish(): Promise<Float64Array[]> {
		if (this.frames.length) await this.send();
		await this.until(() => this.running.size === 0);
		return this.motions.flat();
	}

	private async send(): Promise<void> {
		await this.until(() => this.idle.length > 0);
		const worker = this.idle.pop()!;
		const all = this.before ? [this.before, ...this.frames] : this.frames;
		const luma = new Uint8Array(all.length * this.frameBytes);
		for (const [i, f] of all.entries()) luma.set(f, i * this.frameBytes);
		const at = this.motions.push([]) - 1;
		this.running.set(worker, (motions) => (this.motions[at] = motions));
		worker.postMessage({ luma: luma.buffer, count: all.length, skip: this.before ? 1 : 0 }, [luma.buffer]);
		this.before = all[all.length - 1]!;
		this.frames = [];
	}

	async close(): Promise<void> {
		this.local?.detectFree();
		await Promise.all(this.workers.map((w) => w.terminate()));
	}
}

type Pending = { resolve: () => void; reject: (e: Error) => void };

/** Warps rgb48 frames in place, in parallel (threads ≥ 2) or on the calling thread (threads = 1). */
export class WarpPool {
	private workers: Worker[] = [];
	private pending = new Map<number, Pending>();
	private nextId = 1;
	private src: SharedArrayBuffer | null = null;
	private dst: SharedArrayBuffer | null = null;
	private local: { vs: VidstabWasm; src: number; dst: number; bytes: number } | null = null;
	private failed: Error | null = null;

	private constructor(readonly threads: number) {}

	static async create(module: WebAssembly.Module, threads: number): Promise<WarpPool> {
		const pool = new WarpPool(Math.max(1, Math.floor(threads)));
		if (pool.threads === 1) {
			pool.local = { vs: await VidstabWasm.create(module), src: 0, dst: 0, bytes: 0 };
			return pool;
		}
		for (let i = 0; i < pool.threads; i++) {
			const w = new Worker(WARP_SOURCE, { eval: true, workerData: { module } });
			w.unref();
			w.on('message', (m: { id: number; error?: string }) => {
				const p = pool.pending.get(m.id);
				if (!p) return;
				pool.pending.delete(m.id);
				if (m.error) p.reject(new Error(m.error));
				else p.resolve();
			});
			w.on('error', (e) => pool.fail(e instanceof Error ? e : new Error(String(e))));
			w.on('exit', (code) => {
				if (code !== 0) pool.fail(new Error(`vid.stab warp worker exited (${code})`));
			});
			pool.workers.push(w);
		}
		return pool;
	}

	private fail(e: Error): void {
		this.failed ??= e;
		for (const p of this.pending.values()) p.reject(e);
		this.pending.clear();
	}

	/** Applies `t` to `data` (interleaved rgb48, width·height·3) in place. border 0 = black, 1 = replicate. */
	async warp(data: Uint16Array, width: number, height: number, t: VsTransform, border: 0 | 1): Promise<void> {
		if (this.failed) throw this.failed;
		const bytes = width * height * 6;
		const view = new Uint8Array(data.buffer, data.byteOffset, bytes);
		if (this.local) {
			const l = this.local;
			if (l.bytes < bytes) {
				if (l.src) l.vs.free(l.src);
				if (l.dst) l.vs.free(l.dst);
				l.src = l.vs.malloc(bytes + 16);
				l.dst = l.vs.malloc(bytes + 16);
				l.bytes = bytes;
			}
			l.vs.u8(l.src, bytes).set(view);
			l.vs.warpRaw(l.src, 0, height, l.dst, width, height, t, border, 0, height);
			view.set(l.vs.u8(l.dst, bytes));
			return;
		}
		if (!this.src || this.src.byteLength < bytes) {
			this.src = new SharedArrayBuffer(bytes);
			this.dst = new SharedArrayBuffer(bytes);
		}
		const src = this.src;
		const dst = this.dst as SharedArrayBuffer;
		new Uint8Array(src, 0, bytes).set(view);
		const jobs = rowBands(height, this.workers.length).map(([y0, y1], i) => {
			const [row0, row1] = sourceRows(t, width, height, y0, y1);
			const id = this.nextId++;
			return new Promise<void>((resolve, reject) => {
				this.pending.set(id, { resolve, reject });
				this.workers[i].postMessage({ id, src, dst, width, height, t, border, y0, y1, row0, row1 });
			});
		});
		await Promise.all(jobs);
		view.set(new Uint8Array(dst, 0, bytes));
	}

	async close(): Promise<void> {
		const ws = this.workers;
		this.workers = [];
		this.fail(new Error('warp pool closed'));
		await Promise.all(ws.map((w) => w.terminate()));
		this.local = null;
		this.src = this.dst = null;
	}
}
