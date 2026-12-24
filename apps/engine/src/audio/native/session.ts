// A running `jasper-audio session` (native/audio, main.rs): one JSON request per line on its stdin, one JSON answer per
// line on its stdout. One session renders one programme; it keeps what it computed until it is closed.
import type { ChildProcess } from 'node:child_process';
import type { LoudnessSummary } from '@jasper/audio-dsp';
import { z } from 'zod';
import { spawnTool, ToolError, terminateTree } from '../../tools/process.ts';
import type { DeliveryParams, EncodedMeasure } from '../deliver.ts';
import { DELIVERY_LIMITS } from '../deliver.ts';

/** (JSON has no infinity: silence measures null) */
const db = z
	.number()
	.nullable()
	.transform((v) => v ?? Number.NEGATIVE_INFINITY);
const Loudness = z.object({
	integrated: db,
	lra: z.number(),
	truePeakDb: db,
	samplePeakDb: db,
	maxMomentary: db,
	maxShortTerm: db,
});
const Mix = z.object({
	loudness: Loudness,
	truePeakAt: z.number().int().nonnegative().nullable(),
	id: z.string().regex(/^[0-9a-f]{32}$/),
	decoders: z.number().int(),
});
const Pass = z.object({ loudness: Loudness });
const Stem = z.object({ decoders: z.number().int() });
const Note = z.object({ value: z.string().nullable() });
const Reduction = z.object({ hops: z.array(z.tuple([z.number().int().nonnegative(), z.number()])) });
const Decoded = z.object({
	loudness: Loudness,
	hops: z.array(z.tuple([z.number().int().nonnegative(), z.number()])),
	samples: z.number().int().nonnegative(),
});
const Answer = z.object({ id: z.number(), result: z.unknown().optional(), error: z.string().optional() });

/** Longest answer line (the hops of a day of overshoots stay under it). */
const MAX_LINE = 256 * 1024 * 1024;

/** A cancelled session has this long to write what it finished. */
const STOP_GRACE_MS = 5000;

/** The lowest priority: work nobody waits for. */
const BACKGROUND_NICE = 19;

type Waiting = { resolve(v: unknown): void; reject(e: Error): void };

export class NativeAudioSession {
	private readonly child: ChildProcess;
	private readonly waiting = new Map<number, Waiting>();
	private next = 1;
	private stderr = '';
	private failure: Error | null = null;
	/** Settles when the process is gone. */
	readonly ended: Promise<void>;

	/** `background`: at the lowest priority on this many threads. */
	constructor(
		binary: string,
		job: unknown,
		private readonly o: { signal?: AbortSignal | undefined; background?: number | undefined },
	) {
		// (glibc would keep every freed large block of every thread: they go back to the system at once)
		const env: NodeJS.ProcessEnv = { ...process.env, MALLOC_MMAP_THRESHOLD_: '1000000' };
		if (o.background) env.JASPER_AUDIO_THREADS = String(o.background);
		this.child = spawnTool(binary, ['session'], {
			stdin: 'pipe',
			env,
			...(o.background ? { nice: BACKGROUND_NICE } : {}),
		});
		// A cancelled session is not killed: it stops by itself when its stdin ends, and keeps what it finished.
		const cancel = () => {
			this.close();
			const kill = setTimeout(() => void terminateTree(this.child), STOP_GRACE_MS);
			kill.unref();
			void this.ended.then(() => clearTimeout(kill));
			this.fail(new ToolError('JOB_CANCELLED', 'Cancelled'));
		};
		if (o.signal?.aborted) setImmediate(cancel);
		else o.signal?.addEventListener('abort', cancel, { once: true });
		this.ended = new Promise((resolve) => {
			this.child.once('error', () => resolve());
			this.child.once('close', () => resolve());
		});
		void this.ended.then(() => o.signal?.removeEventListener('abort', cancel));
		this.child.stderr?.setEncoding('utf8').on('data', (c: string) => {
			this.stderr = (this.stderr + c).slice(-4000);
		});
		this.child.once('error', (e) =>
			this.fail(new ToolError('BINARY_MISSING', `Cannot start jasper-audio: ${e.message}`)),
		);
		this.child.once('close', (code, sig) =>
			this.fail(
				new ToolError('TOOL_FAILED', `jasper-audio ended (${code ?? sig}): ${this.stderr.trim()}`, {
					exitCode: code,
					stderr: this.stderr,
				}),
			),
		);
		// (a process that ends early closes its pipe: `close` says why)
		this.child.stdin?.on('error', () => undefined);
		let text = '';
		this.child.stdout?.setEncoding('utf8').on('data', (c: string) => {
			text += c;
			let from = 0;
			for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', from)) {
				this.answer(text.slice(from, i));
				from = i + 1;
			}
			text = text.slice(from);
			if (text.length > MAX_LINE) this.fail(new ToolError('TOOL_FAILED', 'jasper-audio: answer too long'));
		});
		this.child.stdin?.write(`${JSON.stringify(job)}\n`);
	}

	private fail(e: Error): void {
		this.failure ??= this.o.signal?.aborted ? new ToolError('JOB_CANCELLED', 'Cancelled') : e;
		for (const w of this.waiting.values()) w.reject(this.failure);
		this.waiting.clear();
	}

	private answer(line: string): void {
		let a: z.infer<typeof Answer>;
		try {
			a = Answer.parse(JSON.parse(line));
		} catch {
			this.fail(new ToolError('TOOL_FAILED', `jasper-audio: unreadable answer ${line.slice(0, 200)}`));
			return;
		}
		const w = this.waiting.get(a.id);
		this.waiting.delete(a.id);
		if (a.error !== undefined) w?.reject(new ToolError('TOOL_FAILED', `jasper-audio: ${a.error}`));
		else w?.resolve(a.result);
	}

	private async ask<T>(schema: z.ZodType<T>, op: Record<string, unknown>): Promise<T> {
		if (this.failure) throw this.failure;
		const id = this.next++;
		const result = await new Promise<unknown>((resolve, reject) => {
			this.waiting.set(id, { resolve, reject });
			this.child.stdin?.write(`${JSON.stringify({ id, ...op })}\n`);
		});
		return schema.parse(result);
	}

	/** Mixes the job's clips (or some of them) and measures the mix; the passes are over the last mix. */
	mix(clips?: readonly number[]): Promise<z.infer<typeof Mix>> {
		return this.ask(Mix, { op: 'mix', ...(clips ? { clips } : {}) });
	}

	/** Decodes the sources that are not there yet, ahead of `mix`. */
	async decode(): Promise<void> {
		await this.ask(Stem, { op: 'decode' });
	}

	/** Reads, and with `value` replaces, a text kept with the results of earlier runs. */
	async note(name: string, value?: string): Promise<string | null> {
		return (await this.ask(Note, { op: 'note', name, ...(value === undefined ? {} : { value }) })).value;
	}

	/** The loudness of a delivery pass. */
	async pass(p: DeliveryParams): Promise<LoudnessSummary> {
		return (await this.ask(Pass, { op: 'pass', pass: passOf(p) })).loudness;
	}

	/** Writes the mix (`p` null) or a delivery pass as a float32 WAV. */
	async wav(p: DeliveryParams | null, out: string): Promise<LoudnessSummary> {
		return (await this.ask(Pass, { op: 'wav', out, ...(p ? { pass: passOf(p) } : {}) })).loudness;
	}

	/** How much the limiter turns a delivery pass down, per 10 ms hop (dB, at least `count` hops). */
	async reduction(p: DeliveryParams, count: number): Promise<Float32Array> {
		const { hops } = await this.ask(Reduction, { op: 'reduction', pass: passOf(p) });
		const out = new Float32Array(count);
		for (const [h, db] of hops) if (h < count && db > out[h]!) out[h] = db;
		return out;
	}

	/** Writes samples `[from, to)` of the mix of the job's clips `clips` as interleaved float32; returns the decoders so far. */
	async stem(clips: readonly number[], from: number, to: number, out: string): Promise<number> {
		return (await this.ask(Stem, { op: 'stem', clips, from, to, out })).decoders;
	}

	/** Encodes the mix (`p` null) or a delivery pass as AAC (`codec`: the encoder's arguments) in an M4A, measured decoded. */
	async aac(
		p: DeliveryParams | null,
		codec: readonly string[],
		out: string,
		overDb: number,
		sampleRate: number,
	): Promise<EncodedMeasure> {
		return measured(
			await this.ask(Decoded, { op: 'aac', ...(p ? { pass: passOf(p) } : {}), codec, out, overDb }),
			sampleRate,
		);
	}

	/** Measures what ffmpeg writes (interleaved f32le) for `args`. */
	async decoded(
		args: readonly string[],
		channels: number,
		sampleRate: number,
		overDb: number,
	): Promise<EncodedMeasure> {
		return measured(
			await this.ask(Decoded, { op: 'decoded', args, channels, sampleRate, overDb }),
			sampleRate,
		);
	}

	/** Lets the process end (it writes what later runs can use first). */
	close(): void {
		this.child.stdin?.end();
	}
}

/** A pass as the session reads it: the correction as the hops that have one. */
function passOf(p: DeliveryParams): { gainDb: number; ceilingDb: number; correction: [number, number][] } {
	const correction: [number, number][] = [];
	p.correction?.forEach((v, hop) => {
		if (v > 0) correction.push([hop, v]);
	});
	return { gainDb: p.gainDb, ceilingDb: p.ceilingDb, correction };
}

/** The hops under the asked level read −∞: only the ones over it are used. */
function measured(d: z.infer<typeof Decoded>, sampleRate: number): EncodedMeasure {
	const hop = Math.max(1, Math.round(sampleRate * DELIVERY_LIMITS.hopSec));
	const hops = new Float32Array(Math.ceil(d.samples / hop)).fill(Number.NEGATIVE_INFINITY);
	for (const [h, v] of d.hops) if (h < hops.length) hops[h] = v;
	return { loudness: d.loudness, hopTruePeakDb: hops, samples: d.samples };
}
