// A browser process driven over Chrome's debugging pipe in its CBOR mode (`--remote-debugging-pipe=cbor`): pictures
// arrive as bytes, not as base64 inside JSON, so a capture costs the engine's main thread a copy and no parsing.
//
// Wire format: every message is one CBOR "envelope" (tag 24, a 32-bit byte length, then the value) and messages follow
// each other without separators; objects and arrays are envelopes too, of indefinite length. Only what Chrome's
// encoder (third_party/inspector_protocol) emits is read; anything else is a protocol error, which ends the connection.
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';

export type CdpValue =
	| null
	| boolean
	| number
	| string
	| Buffer
	| CdpValue[]
	| { [key: string]: CdpValue | undefined };
export type CdpObject = { [key: string]: CdpValue | undefined };

const ENVELOPE = 7;
/** A message larger than this is not one of ours (an 8K RGBA picture is 133 MB): the connection ends. */
const MAX_MESSAGE = 512 * 1024 * 1024;
const MAX_DEPTH = 64;

export function encodeCbor(value: CdpValue): Buffer {
	const out: Buffer[] = [];
	const head = (major: number, n: number) => {
		if (n < 24) out.push(Buffer.from([major | n]));
		else {
			const b = Buffer.alloc(5);
			b[0] = major | 26;
			b.writeUInt32BE(n, 1);
			out.push(b);
		}
	};
	const write = (v: CdpValue): void => {
		if (v === null) out.push(Buffer.from([0xf6]));
		else if (typeof v === 'boolean') out.push(Buffer.from([v ? 0xf5 : 0xf4]));
		else if (typeof v === 'number') {
			if (Number.isInteger(v) && Math.abs(v) < 2 ** 31) head(v < 0 ? 0x20 : 0, v < 0 ? -1 - v : v);
			else {
				const b = Buffer.alloc(9);
				b[0] = 0xfb;
				b.writeDoubleBE(v, 1);
				out.push(b);
			}
		} else if (typeof v === 'string') {
			const b = Buffer.from(v, 'utf8');
			head(0x60, b.length);
			out.push(b);
		} else if (Buffer.isBuffer(v)) {
			out.push(Buffer.from([0xd6]));
			head(0x40, v.length);
			out.push(v);
		} else {
			const envelope = Buffer.from([0xd8, 0x18, 0x5a, 0, 0, 0, 0]);
			const at = out.push(envelope);
			if (Array.isArray(v)) {
				out.push(Buffer.from([0x9f]));
				for (const x of v) write(x);
			} else {
				out.push(Buffer.from([0xbf]));
				for (const [k, x] of Object.entries(v)) {
					if (x === undefined) continue;
					write(k);
					write(x);
				}
			}
			out.push(Buffer.from([0xff]));
			envelope.writeUInt32BE(
				out.slice(at).reduce((n, b) => n + b.length, 0),
				3,
			);
		}
	};
	write(value);
	return Buffer.concat(out);
}

/** Decodes one message. Byte strings under tag 22 stay bytes (views of `b`); plain ones are UTF-16 text. */
export function decodeCbor(b: Buffer): CdpValue {
	let p = 0;
	const need = (n: number) => {
		if (n < 0 || p + n > b.length) throw new Error('CDP: truncated message');
		p += n;
		return p - n;
	};
	const length = (info: number): number => {
		if (info < 24) return info;
		if (info === 24) return b[need(1)]!;
		if (info === 25) return b.readUInt16BE(need(2));
		if (info === 26) return b.readUInt32BE(need(4));
		if (info === 27) return Number(b.readBigUInt64BE(need(8)));
		throw new Error(`CDP: unexpected length ${info}`);
	};
	const read = (depth: number, binary: boolean): CdpValue => {
		if (depth > MAX_DEPTH) throw new Error('CDP: message nested too deeply');
		const t = b[need(1)]!;
		const info = t & 31;
		switch (t >> 5) {
			case 0:
				return length(info);
			case 1:
				return -1 - length(info);
			case 2: {
				const n = length(info);
				const at = need(n);
				return binary ? b.subarray(at, at + n) : b.toString('utf16le', at, at + n);
			}
			case 3: {
				const n = length(info);
				const at = need(n);
				return b.toString('utf8', at, at + n);
			}
			case 4: {
				const list: CdpValue[] = [];
				while (b[p] !== 0xff) list.push(read(depth + 1, false));
				p++;
				return list;
			}
			case 5: {
				const o: CdpObject = Object.create(null);
				while (b[p] !== 0xff) {
					const k = read(depth + 1, false);
					if (typeof k !== 'string') throw new Error('CDP: a key is not text');
					o[k] = read(depth + 1, false);
				}
				p++;
				return o;
			}
			case 6: {
				if (info === 22) return read(depth + 1, true);
				if (info !== 24 || b[need(1)] !== 0x18) throw new Error('CDP: unexpected tag');
				length(b[need(1)]! & 31);
				return read(depth + 1, false);
			}
			default:
				if (info === 20) return false;
				if (info === 21) return true;
				if (info === 22) return null;
				if (info === 27) return b.readDoubleBE(need(8));
				throw new Error(`CDP: unexpected value ${t}`);
		}
	};
	return read(0, false);
}

/** Splits the pipe's bytes into messages. */
export class CborSplitter {
	private parts: Buffer[] = [];
	private size = 0;
	private need = 0;

	push(chunk: Buffer): Buffer[] {
		this.parts.push(chunk);
		this.size += chunk.length;
		const out: Buffer[] = [];
		for (;;) {
			if (this.need === 0) {
				if (this.size < ENVELOPE) return out;
				const head = this.join(ENVELOPE);
				if (head[0] !== 0xd8 || head[1] !== 0x18 || head[2] !== 0x5a)
					throw new Error('CDP: not a CBOR envelope');
				this.need = ENVELOPE + head.readUInt32BE(3);
				if (this.need > MAX_MESSAGE) throw new Error('CDP: message too large');
			}
			if (this.size < this.need) return out;
			const all = this.join(this.need);
			out.push(all.subarray(0, this.need));
			const rest = all.subarray(this.need);
			this.parts[0] = rest;
			if (rest.length === 0) this.parts.shift();
			this.size -= this.need;
			this.need = 0;
		}
	}

	/** The first buffer, joined with the next ones until it holds `n` bytes. */
	private join(n: number): Buffer {
		if (this.parts[0]!.length < n) this.parts = [Buffer.concat(this.parts)];
		return this.parts[0]!;
	}
}

type Waiting = { method: string; resolve(v: CdpObject): void; reject(e: Error): void };
type Listener = (method: string, params: CdpObject) => void;

/** The browser process ended or its pipe broke. */
export class BrowserGoneError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BrowserGoneError';
	}
}

export class CdpBrowser {
	private id = 0;
	private readonly waiting = new Map<number, Waiting>();
	private readonly listeners = new Map<string, Set<Listener>>();
	private gone: BrowserGoneError | null = null;
	private stderr = '';
	private readonly exited: Promise<void>;

	private constructor(
		readonly process: ChildProcess,
		private readonly profile: string,
	) {
		const splitter = new CborSplitter();
		const input = process.stdio[4] as Readable;
		input.on('data', (chunk: Buffer) => {
			try {
				for (const message of splitter.push(chunk)) this.receive(decodeCbor(message));
			} catch (e) {
				this.end((e as Error).message);
			}
		});
		input.on('error', () => undefined);
		(process.stdio[3] as Writable).on('error', (e) => this.end(e.message));
		process.stderr?.setEncoding('utf8').on('data', (s: string) => {
			this.stderr = (this.stderr + s).slice(-2000);
		});
		this.exited = new Promise((resolve) => {
			process.once('error', (e) => {
				this.end(e.message);
				resolve();
			});
			process.once('close', (code, signal) => {
				this.end(`exited (${signal ?? code}) ${this.stderr.trim().split('\n').at(-1) ?? ''}`.trim());
				resolve();
			});
		});
		void this.exited.then(() => rm(profile, { recursive: true, force: true }).catch(() => undefined));
	}

	/** Starts `executable`; its profile is a temporary directory removed when it ends. */
	static async launch(executable: string, args: readonly string[], nice = 0): Promise<CdpBrowser> {
		const profile = await mkdtemp(join(tmpdir(), 'jasper-web-capture-'));
		const child = spawn(executable, [...args, `--user-data-dir=${profile}`, '--remote-debugging-pipe=cbor'], {
			stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
		});
		const browser = new CdpBrowser(child, profile);
		try {
			// (its own children start later and inherit it)
			if (nice && child.pid !== undefined) setPriority(child.pid, nice);
			await browser.send('Target.setDiscoverTargets', { discover: false });
			return browser;
		} catch (e) {
			await browser.close();
			throw e;
		}
	}

	get closed(): boolean {
		return this.gone !== null;
	}

	send(method: string, params: CdpObject = {}, sessionId?: string): Promise<CdpObject> {
		if (this.gone) return Promise.reject(this.gone);
		const id = ++this.id;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { method, resolve, reject });
			(this.process.stdio[3] as Writable).write(
				encodeCbor({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
			);
		});
	}

	/** Events of one page (`sessionId`); returns the function that stops listening. */
	on(sessionId: string, listener: Listener): () => void {
		const set = this.listeners.get(sessionId) ?? new Set();
		this.listeners.set(sessionId, set);
		set.add(listener);
		return () => {
			set.delete(listener);
			if (set.size === 0) this.listeners.delete(sessionId);
		};
	}

	async close(): Promise<void> {
		this.end('closed');
		if (this.process.exitCode === null && this.process.signalCode === null) this.process.kill('SIGKILL');
		if (this.process.pid !== undefined) await this.exited;
		await rm(this.profile, { recursive: true, force: true }).catch(() => undefined);
	}

	private receive(message: CdpValue): void {
		if (!message || typeof message !== 'object' || Array.isArray(message) || Buffer.isBuffer(message)) return;
		if (typeof message.id === 'number') {
			const w = this.waiting.get(message.id);
			this.waiting.delete(message.id);
			if (!w) return;
			const error = message.error as CdpObject | undefined;
			if (error) w.reject(new Error(`${w.method}: ${String(error.message)}`));
			else w.resolve((message.result as CdpObject | undefined) ?? {});
			return;
		}
		if (typeof message.method !== 'string' || typeof message.sessionId !== 'string') return;
		for (const l of [...(this.listeners.get(message.sessionId) ?? [])])
			l(message.method, (message.params as CdpObject | undefined) ?? {});
	}

	private end(why: string): void {
		if (this.gone) return;
		this.gone = new BrowserGoneError(`The capture browser is gone: ${why}`);
		for (const w of this.waiting.values()) w.reject(this.gone);
		this.waiting.clear();
	}
}
