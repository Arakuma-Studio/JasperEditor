// Decoding ahead of the picture. Each wanted stretch of a file is read by a cursor: a decoder that starts at the keyframe
// before it and goes on for as long as what is wanted next lies just ahead.
import {
	ALL_FORMATS,
	type EncodedPacket,
	EncodedPacketSink,
	Input,
	type InputVideoTrack,
	UrlSource,
} from 'mediabunny';
import { patient } from '../shelf.ts';
import type { Choice, FrameCache } from './frames.ts';
import type { Uploader } from './upload.ts';

/**
 * A stretch of a file to have decoded: the moments asked of it in order, microseconds from its first picture. `due`:
 * frames until the first is on screen. `single`: only this picture, as fast as it goes; the decoder stops after it.
 */
export type Want = { file: string; times: number[]; pick: Choice; due: number; single?: boolean };

/** Going on is cheaper than starting again at a keyframe up to this far ahead (µs). */
const REACH = 2_000_000;
/** Packets fed beyond the last wanted picture: what a decoder holds back (reordering, frame threads). */
const BEYOND = 20;
const QUEUE = 8;
const COPIES = 24;
const DECODERS = 6;

type Opened = {
	input: Input;
	sink: EncodedPacketSink;
	config: VideoDecoderConfig;
	/** Seconds of the first picture. */
	first: number;
};

export type DecodeStats = { decoded: number; restarts: number; decoders: number };

class File {
	readonly cursors: Cursor[] = [];
	private opening: Promise<Opened> | null = null;
	error: string | null = null;

	constructor(
		readonly url: string,
		readonly pool: DecodePool,
	) {}

	open(): Promise<Opened> {
		this.opening ??= this.read().catch((e) => {
			this.error = String((e as Error)?.message ?? e);
			throw e;
		});
		return this.opening;
	}

	private async read(): Promise<Opened> {
		const input = new Input({
			formats: ALL_FORMATS,
			source: new UrlSource(this.url, {
				requestInit: { credentials: 'same-origin' },
				fetchFn: patient((input: string | URL | Request, init) => fetch(input, init)),
				getRetryDelay: () => 0.5,
			}),
		});
		const track: InputVideoTrack | null = await input.getPrimaryVideoTrack();
		if (!track) throw new Error('the file has no video');
		const config = await track.getDecoderConfig();
		if (!config) throw new Error(`the browser does not know the codec ${track.codec ?? ''}`);
		if (!(await VideoDecoder.isConfigSupported(config)).supported)
			throw new Error(`the browser cannot decode ${config.codec}`);
		return { input, sink: new EncodedPacketSink(track), config, first: await track.getFirstTimestamp() };
	}

	close(): void {
		for (const c of this.cursors) c.close();
		this.cursors.length = 0;
		void this.opening?.then((o) => o.input.dispose()).catch(() => undefined);
	}
}

class Cursor {
	private decoder: VideoDecoder | null = null;
	/** Of the opacity WebM files keep in a stream of its own. */
	private alpha: VideoDecoder | null = null;
	/** Pictures or opacities whose other half is not decoded yet, by timestamp. */
	private readonly halves = new Map<number, VideoFrame>();
	/** Timestamps of packets with an opacity. */
	private readonly paired = new Set<number>();
	/** End of the last picture that came out: what comes next. -1 = nothing yet. */
	private pos = -1;
	private from = 0;
	private to = 0;
	private running = false;
	private single = false;
	private run = 0;
	private wake: (() => void) | null = null;
	/** The picture before the next one, to learn how long it stays. */
	private before = -1;
	used = 0;

	constructor(readonly file: File) {}

	/** It gets to `from` by going on. */
	reaches(from: number): boolean {
		if (!this.running || (this.single && from > this.to)) return false;
		const at = Math.max(this.before, this.from);
		if (from < at || from - at > REACH) return false;
		// The picture that came out last answers for itself, unless it was dropped since.
		return from >= this.pos || this.before < this.from || this.file.pool.has(this.file.url, this.before);
	}

	assign(from: number, to: number, single: boolean): void {
		this.used = performance.now();
		if (this.reaches(from)) {
			this.single &&= single;
			this.to = Math.max(this.to, to);
			this.wake?.();
			return;
		}
		this.from = from;
		this.to = to;
		this.single = single;
		this.pos = -1;
		this.before = -1;
		this.running = true;
		const run = ++this.run;
		this.wake?.();
		this.decode(run).catch((e) => {
			if (run !== this.run) return;
			this.running = false;
			this.file.pool.fail(this.file, String((e as Error)?.message ?? e));
		});
	}

	private stop(): void {
		for (const d of [this.decoder, this.alpha]) if (d && d.state !== 'closed') d.close();
		this.decoder = null;
		this.alpha = null;
		for (const f of this.halves.values()) f.close();
		this.halves.clear();
		this.paired.clear();
	}

	/** Puts a picture and its opacity together. */
	private pair(f: VideoFrame, opacity: boolean, keep: (a: VideoFrame | null, p: VideoFrame) => void): void {
		if (!opacity && !this.paired.has(f.timestamp)) {
			keep(null, f);
			return;
		}
		const other = this.halves.get(f.timestamp);
		if (!other) {
			this.halves.set(f.timestamp, f);
			return;
		}
		this.halves.delete(f.timestamp);
		this.paired.delete(f.timestamp);
		if (opacity) keep(f, other);
		else keep(other, f);
	}

	private async decode(run: number): Promise<void> {
		const { pool } = this.file;
		const { url } = this.file;
		const o = await this.file.open();
		if (run !== this.run) return;
		pool.stats.restarts++;
		this.stop();
		let failure: string | null = null;
		const us = (t: number) => Math.round((t - o.first) * 1e6);
		const error = (e: DOMException) => {
			failure = e.message;
			this.wake?.();
		};
		const arrived = (opacity: boolean) => (f: VideoFrame) => {
			if (run !== this.run) f.close();
			else this.pair(f, opacity, keep);
		};
		const keep = (a: VideoFrame | null, f: VideoFrame) => {
			pool.stats.decoded++;
			const ts = Math.round(f.timestamp - o.first * 1e6);
			const dur = f.duration ?? 0;
			if (this.before >= 0) pool.settle(url, this.before, ts);
			this.before = ts;
			this.pos = ts + dur;
			if (this.pos < this.from - pool.keepBefore) {
				f.close();
				a?.close();
			} else pool.store(url, ts, dur, f, a);
		};
		const config: VideoDecoderConfig = { ...o.config, hardwareAcceleration: 'no-preference' };
		const dec = new VideoDecoder({ output: arrived(false), error });
		this.decoder = dec;
		dec.configure(config);
		const feed = (p: EncodedPacket) => {
			if (p.sideData.alpha) {
				if (!this.alpha) {
					this.alpha = new VideoDecoder({ output: arrived(true), error });
					this.alpha.configure(config);
				}
				this.paired.add(p.toEncodedVideoChunk().timestamp);
				this.alpha.decode(p.alphaToEncodedVideoChunk());
			}
			dec.decode(p.toEncodedVideoChunk());
		};
		const flush = () => Promise.all([dec.flush(), this.alpha?.flush()]);
		let p: EncodedPacket | null =
			(await o.sink.getKeyPacket(o.first + this.from / 1e6 + 1e-6)) ?? (await o.sink.getFirstPacket());
		/** Of a single picture: the packet that holds it. Everything it needs comes before it. */
		const goal = this.single ? await o.sink.getPacket(o.first + this.from / 1e6 + 1e-3) : null;
		/** Packets fed since the one that reached the end of what is wanted. */
		let beyond = 0;
		let to = this.to;
		while (p && run === this.run) {
			if (failure) throw new Error(failure);
			if (this.to !== to) {
				to = this.to;
				beyond = 0;
			}
			feed(p);
			if (us(p.timestamp) >= to) beyond++;
			if (goal && this.single && p.sequenceNumber >= goal.sequenceNumber) {
				await flush();
				if (run !== this.run) return;
				const ts = us(goal.timestamp);
				pool.settle(url, ts, Math.max(ts + us(goal.duration + o.first), this.from + 1));
				this.running = false;
				return;
			}
			p = await o.sink.getNextPacket(p);
			while (
				run === this.run &&
				!failure &&
				(dec.decodeQueueSize > QUEUE || (beyond > BEYOND && this.to === to) || pool.uploader.pending > COPIES)
			) {
				await new Promise<void>((r) => {
					this.wake = r;
					dec.ondequeue = () => r();
					pool.onRoom(r);
				});
				this.wake = null;
			}
		}
		if (failure) throw new Error(failure);
		if (run === this.run) {
			// The end of the file: what the decoder holds back comes out, and nothing follows the last picture.
			await flush();
			if (run !== this.run) return;
			if (this.before >= 0) pool.settle(url, this.before, null);
			this.running = false;
		}
	}

	close(): void {
		this.run++;
		this.running = false;
		this.wake?.();
		this.stop();
	}
}

export class DecodePool {
	private readonly files = new Map<string, File>();
	private room: (() => void)[] = [];
	private readonly copying = new Set<string>();
	readonly stats: DecodeStats = { decoded: 0, restarts: 0, decoders: 0 };
	/** Pictures before the wanted one that are kept while decoding up to it (µs): a scrub goes back over them. */
	keepBefore = 0;

	constructor(
		readonly cache: FrameCache,
		readonly uploader: Uploader,
		private readonly on: { frame(): void; error(file: string, message: string): void },
	) {}

	private file(url: string): File {
		let f = this.files.get(url);
		if (!f) {
			f = new File(url, this);
			this.files.set(url, f);
		}
		return f;
	}

	/** Why a file cannot be decoded, once known. */
	broken(url: string): string | null {
		return this.files.get(url)?.error ?? null;
	}

	fail(f: File, message: string): void {
		f.error = message;
		this.on.error(f.url, message);
	}

	private warming = 0;

	/** Reads the headers of files, from the end of the list, so that their first pictures come sooner. */
	warm(urls: string[]): void {
		while (this.warming < 2 && urls.length) {
			const f = this.file(urls.pop()!);
			if (f.error) continue;
			this.warming++;
			f.open()
				.catch(() => this.on.error(f.url, f.error ?? ''))
				.finally(() => {
					this.warming--;
					this.on.frame();
				});
		}
	}

	onRoom(f: () => void): void {
		this.room.push(f);
	}

	private key = (file: string, ts: number) => `${file}\n${ts}`;

	store(file: string, ts: number, dur: number, f: VideoFrame, opacity: VideoFrame | null): void {
		const key = this.key(file, ts);
		if (this.cache.has(file, ts) || this.copying.has(key)) {
			f.close();
			opacity?.close();
			return;
		}
		this.copying.add(key);
		this.uploader
			.planes(f, opacity)
			.then((planes) => {
				this.cache.add({ file, ts, dur, planes });
				const told = this.told.get(key);
				if (told !== undefined) this.cache.settle(file, ts, told);
			})
			.catch((e) => this.on.error(file, `a frame could not be read: ${(e as Error)?.message ?? e}`))
			.finally(() => {
				this.copying.delete(key);
				this.told.delete(key);
				const { room } = this;
				this.room = [];
				for (const r of room) r();
				this.on.frame();
			});
	}

	/** The picture at `ts` is decoded: here or on its way to the GPU. */
	has(file: string, ts: number): boolean {
		return this.copying.has(this.key(file, ts)) || this.cache.has(file, ts);
	}

	/** What `settle` said about frames still being copied. */
	private readonly told = new Map<string, number | null>();

	settle(file: string, ts: number, next: number | null): void {
		const key = this.key(file, ts);
		if (this.copying.has(key)) this.told.set(key, next);
		else this.cache.settle(file, ts, next);
	}

	/** What to decode, given anew whenever it changes. A stretch keeps its cursor; cursors nothing needs are reused. */
	want(list: readonly Want[]): void {
		const taken = new Set<Cursor>();
		for (const w of [...list].sort((a, b) => a.due - b.due)) {
			const f = this.file(w.file);
			if (f.error) continue;
			const from = w.times.find((t) => !this.cache.find(w.file, t, w.pick));
			if (from === undefined) continue;
			const mine = f.cursors.filter((c) => !taken.has(c));
			let c = mine.find((x) => x.reaches(from));
			if (!c) {
				const all = [...this.files.values()].flatMap((x) => x.cursors);
				const old = (l: Cursor[]) => l.sort((a, b) => a.used - b.used)[0];
				c = old(mine);
				if (!c || (all.length < DECODERS && w.due > 0)) {
					if (all.length >= DECODERS) {
						const other = old(all.filter((x) => !taken.has(x)));
						if (!other) continue;
						other.close();
						other.file.cursors.splice(other.file.cursors.indexOf(other), 1);
					}
					c = new Cursor(f);
					f.cursors.push(c);
				}
			}
			taken.add(c);
			c.assign(from, w.times.at(-1)!, !!w.single);
		}
		this.stats.decoders = [...this.files.values()].reduce((n, f) => n + f.cursors.length, 0);
	}

	/** Closes files that are not in `keep`. */
	retain(keep: ReadonlySet<string>): void {
		for (const [url, f] of this.files) {
			if (keep.has(url)) continue;
			f.close();
			this.files.delete(url);
			this.cache.forget(url);
		}
	}
}
