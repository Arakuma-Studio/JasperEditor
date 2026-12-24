// The jasper-raster process: started on the first request, kept, and restarted when it dies. A picture that kills it is
// found by drawing what was left one by one, and refused; the others are drawn. Messages: `native/raster/src/protocol.rs`.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { type Measured, RASTER_VERSION, type Scene } from '@jasper/raster';
import { z } from 'zod';

export type RefusedPicture = { refused: { code: string; detail: string } };
export type DrawItem = {
	key?: string;
	/** The picture is known to need an installed font: its stored copy carries the font set in its name. */
	system?: boolean;
	width: number;
	height: number;
	x: number;
	y: number;
	scale: number;
	scene: Scene;
};
export type DrawnItem = {
	width: number;
	height: number;
	source: 'drawn' | 'disk';
	systemFonts: boolean;
	pixels: Buffer;
};
/** The file of every font name in the scenes. */
export type FontFiles = Record<string, string>;
export type MeasureItem = { scene: Scene; pieces?: [number, number][][] };

const ReplySchema = z.object({
	id: z.number().nullish(),
	i: z.number().int().nonnegative().optional(),
	hello: z.string().optional(),
	rasterVersion: z.number().optional(),
	done: z.boolean().optional(),
	width: z.number().int().positive().optional(),
	height: z.number().int().positive().optional(),
	source: z.enum(['drawn', 'disk']).optional(),
	systemFonts: z.boolean().optional(),
	cacheError: z.string().optional(),
	measured: z.unknown().optional(),
	refused: z.object({ code: z.string(), detail: z.string() }).optional(),
});
type Reply = z.infer<typeof ReplySchema>;

export class RasterUnavailable extends Error {
	readonly code = 'RASTER_UNAVAILABLE';
	readonly status = 503;
	readonly retryable = false;
}

type Batch = {
	op: 'draw' | 'measure';
	items: unknown[];
	extra: Record<string, unknown>;
	/** Items without an answer, by index in `items`. */
	open: Set<number>;
	onReply(i: number, reply: Reply, body: Buffer): void;
	finish(error?: Error): void;
	cancelled: boolean;
};

/** No answer at all for this long while pictures wait: the process hangs. */
const HANG_MS = 60_000;
const START_MS = 15_000;
const MAX_MESSAGE = 64 * 1024 * 1024 * 4 + 1024;

export type RasterProcessOptions = {
	binary: string;
	threads?: number;
	log?(message: string): void;
};

export class RasterProcess {
	private child: ChildProcessWithoutNullStreams | null = null;
	private starting: Promise<ChildProcessWithoutNullStreams> | null = null;
	private recovering: Promise<void> | null = null;
	private readonly batches = new Map<number, Batch>();
	private nextId = 1;
	private closed = false;
	private watchdog: NodeJS.Timeout | null = null;

	constructor(private readonly o: RasterProcessOptions) {}

	get pid(): number | null {
		return this.child?.pid ?? null;
	}

	/** Draws pictures; `on` gets each one as it is ready, in any order. */
	draw(
		items: readonly DrawItem[],
		on: (i: number, r: DrawnItem | RefusedPicture) => void,
		o: { fonts: FontFiles; cache?: string; pixels?: boolean; urgent?: boolean; signal?: AbortSignal },
	): Promise<void> {
		return this.submit(
			'draw',
			items,
			{
				fonts: o.fonts,
				...(o.cache ? { cache: o.cache } : {}),
				...(o.pixels === false ? { pixels: false } : {}),
				...(o.urgent ? { urgent: true } : {}),
			},
			(i, reply, body) => {
				if (reply.refused) return on(i, { refused: reply.refused });
				if (reply.cacheError) this.o.log?.(`[raster] a picture was not stored: ${reply.cacheError}`);
				on(i, {
					width: reply.width ?? 0,
					height: reply.height ?? 0,
					source: reply.source ?? 'drawn',
					systemFonts: !!reply.systemFonts,
					pixels: body,
				});
			},
			o.signal,
		);
	}

	async measure(
		items: readonly MeasureItem[],
		o: { fonts: FontFiles; urgent?: boolean; signal?: AbortSignal },
	): Promise<(Measured | RefusedPicture)[]> {
		const out: (Measured | RefusedPicture)[] = new Array(items.length);
		await this.submit(
			'measure',
			items,
			{ fonts: o.fonts, ...(o.urgent ? { urgent: true } : {}) },
			(i, reply) => {
				out[i] = reply.refused ? { refused: reply.refused } : (reply.measured as Measured);
			},
			o.signal,
		);
		return out;
	}

	private submit(
		op: Batch['op'],
		items: readonly unknown[],
		extra: Record<string, unknown>,
		onReply: Batch['onReply'],
		signal?: AbortSignal,
	): Promise<void> {
		if (!items.length) return Promise.resolve();
		return new Promise<void>((resolve, reject) => {
			const id = this.nextId++;
			const abort = () => {
				batch.cancelled = true;
				if (this.child) this.write(this.child, { id: 0, op: 'cancel', cancel: id });
				batch.finish(signal?.reason instanceof Error ? signal.reason : new Error('Cancelled'));
			};
			const batch: Batch = {
				op,
				items: [...items],
				extra,
				open: new Set(items.keys()),
				onReply,
				cancelled: false,
				finish: (error) => {
					this.batches.delete(id);
					signal?.removeEventListener('abort', abort);
					if (error) reject(error);
					else resolve();
				},
			};
			if (signal?.aborted) return batch.finish(signal.reason);
			signal?.addEventListener('abort', abort, { once: true });
			this.batches.set(id, batch);
			void this.send(id, batch);
		});
	}

	private async send(id: number, batch: Batch): Promise<void> {
		try {
			await this.recovering;
			const child = await this.start();
			// A crash while it started: recovery answers this batch.
			if (batch.cancelled || !this.batches.has(id) || this.child !== child) return;
			this.request(child, id, batch, batch.items);
			this.watch();
		} catch (e) {
			if (this.batches.has(id)) batch.finish(e instanceof Error ? e : new Error(String(e)));
		}
	}

	private request(child: ChildProcessWithoutNullStreams, id: number, batch: Batch, items: unknown[]): void {
		this.write(child, {
			id,
			op: batch.op,
			...batch.extra,
			[batch.op === 'draw' ? 'pictures' : 'items']: items,
		});
	}

	private write(child: ChildProcessWithoutNullStreams, message: unknown): void {
		const json = Buffer.from(JSON.stringify(message));
		const head = Buffer.alloc(8);
		head.writeUInt32LE(json.length, 0);
		child.stdin.write(Buffer.concat([head, json]));
	}

	private start(): Promise<ChildProcessWithoutNullStreams> {
		if (this.closed) return Promise.reject(new RasterUnavailable('The rasteriser is closed'));
		if (this.child) return Promise.resolve(this.child);
		this.starting ??= this.spawn().finally(() => {
			this.starting = null;
		});
		return this.starting;
	}

	private spawn(): Promise<ChildProcessWithoutNullStreams> {
		return new Promise((resolve, reject) => {
			const args = ['serve', ...(this.o.threads ? [String(this.o.threads)] : [])];
			const child = spawn(this.o.binary, args, { stdio: 'pipe' });
			let ready = false;
			const fail = (why: string) => {
				clearTimeout(timer);
				child.kill('SIGKILL');
				reject(new RasterUnavailable(why));
			};
			const timer = setTimeout(() => fail('jasper-raster did not start in time'), START_MS);
			timer.unref();
			child.on('error', (e) => fail(`jasper-raster could not start: ${e.message}`));
			// A dead process: `exit` handles it.
			child.stdin.on('error', () => undefined);
			child.stderr.on('data', (d: Buffer) =>
				this.o.log?.(`[raster] ${d.toString().trimEnd().slice(0, 2000)}`),
			);
			child.stdout.on(
				'data',
				readMessages(
					(json, body) => {
						const reply = ReplySchema.parse(JSON.parse(json));
						if (ready) return this.receive(reply, body);
						if (reply.hello !== 'jasper-raster' || reply.rasterVersion !== RASTER_VERSION)
							return fail(
								`jasper-raster draws version ${reply.rasterVersion ?? '?'} and this engine needs ${RASTER_VERSION}: rebuild it (pnpm raster:build)`,
							);
						ready = true;
						clearTimeout(timer);
						this.child = child;
						resolve(child);
					},
					(why) => {
						this.o.log?.(`[raster] ${why}`);
						child.kill('SIGKILL');
					},
				),
			);
			child.on('exit', (code, signal) => {
				if (!ready) return fail(`jasper-raster ended while it started (${signal ?? code})`);
				if (this.child === child) this.child = null;
				if (this.watchdog) clearTimeout(this.watchdog);
				this.watchdog = null;
				if (!this.closed && this.batches.size) {
					this.o.log?.(`[raster] the process died (${signal ?? code}); drawing the rest one by one`);
					this.recovering ??= this.recover().finally(() => {
						this.recovering = null;
					});
				}
			});
		});
	}

	/** After a crash: what has no answer yet is asked again one by one, so the picture that kills the process is known. */
	private async recover(): Promise<void> {
		for (const [id, batch] of [...this.batches]) {
			for (const i of [...batch.open]) {
				if (batch.cancelled || !this.batches.has(id)) break;
				await this.alone(batch, i).catch((e: Error) => batch.finish(e));
			}
			if (this.batches.has(id)) batch.finish();
		}
	}

	private async alone(batch: Batch, i: number): Promise<void> {
		const child = await this.start();
		const id = this.nextId++;
		await new Promise<void>((resolve) => {
			let timer: NodeJS.Timeout | undefined;
			const over = () => {
				clearTimeout(timer);
				child.off('exit', died);
				this.batches.delete(id);
				resolve();
			};
			const died = () => {
				answer(
					{ refused: { code: 'crashed', detail: 'the rasteriser crashed on this picture' } },
					Buffer.alloc(0),
				);
				over();
			};
			const answer = (reply: Reply, body: Buffer) => {
				batch.open.delete(i);
				if (!batch.cancelled) batch.onReply(i, reply, body);
			};
			child.once('exit', died);
			timer = setTimeout(() => child.kill('SIGKILL'), HANG_MS);
			this.batches.set(id, {
				...batch,
				items: [batch.items[i]],
				open: new Set([0]),
				onReply: (_, reply, body) => answer(reply, body),
				finish: over,
			});
			this.request(child, id, batch, [batch.items[i]]);
		});
	}

	private receive(reply: Reply, body: Buffer): void {
		this.watch();
		const batch = reply.id == null ? undefined : this.batches.get(reply.id);
		if (!batch) return;
		if (reply.i !== undefined) {
			if (batch.open.delete(reply.i)) batch.onReply(reply.i, reply, body);
			return;
		}
		if (reply.done)
			batch.finish(reply.refused ? new Error(`jasper-raster: ${reply.refused.detail}`) : undefined);
	}

	/** Restarts the time a silent process gets. */
	private watch(): void {
		if (this.watchdog) this.watchdog.refresh();
		else {
			this.watchdog = setTimeout(() => {
				this.watchdog = null;
				if (this.batches.size && !this.recovering) this.child?.kill('SIGKILL');
			}, HANG_MS);
			this.watchdog.unref();
		}
	}

	close(): void {
		this.closed = true;
		if (this.watchdog) clearTimeout(this.watchdog);
		this.child?.kill();
		this.child = null;
		for (const b of [...this.batches.values()]) b.finish(new RasterUnavailable('The rasteriser is closed'));
	}
}

/** Cuts the stream into messages: two little-endian lengths, the JSON, the body. */
function readMessages(on: (json: string, body: Buffer) => void, broken: (why: string) => void) {
	let into = Buffer.allocUnsafe(8);
	let filled = 0;
	let lengths: [json: number, body: number] | null = null;
	let dead = false;
	return (chunk: Buffer) => {
		let at = 0;
		while (at < chunk.length && !dead) {
			const n = Math.min(chunk.length - at, into.length - filled);
			chunk.copy(into, filled, at, at + n);
			at += n;
			filled += n;
			if (filled < into.length) return;
			filled = 0;
			if (!lengths) {
				lengths = [into.readUInt32LE(0), into.readUInt32LE(4)];
				const size = lengths[0] + lengths[1];
				if (size === 0 || size > MAX_MESSAGE) {
					dead = true;
					return broken('a message of an impossible size');
				}
				// Not from the pool: the caller keeps the pixels.
				into = Buffer.allocUnsafeSlow(size);
				continue;
			}
			const message = into;
			const json = message.toString('utf8', 0, lengths[0]);
			const body = message.subarray(lengths[0]);
			lengths = null;
			into = Buffer.allocUnsafe(8);
			try {
				on(json, body);
			} catch (e) {
				dead = true;
				return broken(`an unreadable message: ${e instanceof Error ? e.message : e}`);
			}
		}
	};
}
