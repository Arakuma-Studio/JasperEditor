// Reused SharedArrayBuffers for the export kernels' frame slots and pictures. V8 gives a SharedArrayBuffer's size no
// weight when it decides to collect, so one per graphic or per clip piles up: 400 full-frame graphics took the engine
// to 4 GB, and glibc kept 3.6 GB of it after a collection (docs/wp-notes/export-performance.md "Engine memory").
// Everything taken here is given back when its stream or worker pool ends.

/** Smallest buffer; sizes are powers of two from here, so pictures of slightly different sizes share buffers. */
const MIN_BYTES = 64 * 1024;

const sizeClass = (bytes: number) => {
	let n = MIN_BYTES;
	while (n < bytes) n *= 2;
	return n;
};

export class SharedFrames {
	/** Free buffers, least recently given back first. */
	private free: SharedArrayBuffer[] = [];
	private readonly out = new Set<SharedArrayBuffer>();
	private freeBytes = 0;
	private outBytes = 0;
	/** Most bytes ever in use at once: what is kept, free and in use together, stays within it. */
	private peakBytes = 0;

	/** Bytes held, in use or free. */
	get heldBytes(): number {
		return this.freeBytes + this.outBytes;
	}

	/** A buffer of at least `bytes` (often longer: view only what was asked for). Its content is undefined. */
	take(bytes: number): SharedArrayBuffer {
		let best = -1;
		for (let i = 0; i < this.free.length; i++) {
			const n = this.free[i]!.byteLength;
			if (n >= bytes && (best < 0 || n < this.free[best]!.byteLength)) best = i;
		}
		let buf: SharedArrayBuffer;
		if (best >= 0) {
			buf = this.free.splice(best, 1)[0]!;
			this.freeBytes -= buf.byteLength;
		} else buf = new SharedArrayBuffer(sizeClass(bytes));
		this.out.add(buf);
		this.outBytes += buf.byteLength;
		this.peakBytes = Math.max(this.peakBytes, this.outBytes);
		this.trim();
		return buf;
	}

	/** Gives a buffer back once nothing writes to it or needs its content. A second call is ignored. */
	give(buf: SharedArrayBuffer): void {
		if (!this.lose(buf)) return;
		this.free.push(buf);
		this.freeBytes += buf.byteLength;
		this.trim();
	}

	/** Forgets a buffer something may still write to (a decode that failed): it is never handed out again. */
	lose(buf: SharedArrayBuffer): boolean {
		if (!this.out.delete(buf)) return false;
		this.outBytes -= buf.byteLength;
		return true;
	}

	private trim(): void {
		while (this.free.length > 0 && this.heldBytes > this.peakBytes)
			this.freeBytes -= this.free.shift()!.byteLength;
	}
}

/** The engine's buffers, shared by every export. */
export const sharedFrames = new SharedFrames();
