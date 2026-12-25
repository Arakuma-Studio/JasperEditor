// Work of a job process (jasper-roto, jasper-proc) on a thread of its own: an object whose methods run one after
// another there, called from the job as promises. Without a thread (tests, or a caller that has none) the same object
// runs in place. The thread loads the module that made it, which calls `servePart` when it is loaded.
import { isMainThread, parentPort, type Transferable, Worker, workerData } from 'node:worker_threads';

// biome-ignore lint/suspicious/noExplicitAny: any method
type Methods = Record<string, (...args: any[]) => Promise<unknown>>;
type Named<O> = { [K in keyof O]: O[K] extends (...args: never[]) => Promise<unknown> ? K : never }[keyof O];
type Args<O, K extends keyof O> = O[K] extends (...args: infer A) => unknown ? A : never;
type Value<O, K extends keyof O> = O[K] extends (...args: never[]) => Promise<infer V> ? V : never;
type Answer = { id: number; value: unknown } | { id: number; error: string; code?: string };

/** The memory of an answer's typed arrays, given away with the message instead of copied. */
const handover = (value: unknown): Transferable[] =>
	(value && typeof value === 'object' && !ArrayBuffer.isView(value) ? Object.values(value) : [value]).flatMap(
		(v) => (ArrayBuffer.isView(v) && v.buffer instanceof ArrayBuffer ? [v.buffer] : []),
	);

export class Part<O extends object> {
	private readonly worker: Worker | null;
	private readonly here: O | null;
	private readonly waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
	private last: Promise<unknown> = Promise.resolve();
	private next = 0;
	private failure: Error | null = null;

	/** `url`: the module that serves `name` on a thread; null: in place. */
	constructor(name: string, make: () => O, url: string | null) {
		this.here = url ? null : make();
		this.worker = url ? new Worker(new URL(url), { workerData: { part: name } }) : null;
		this.worker?.on('message', (m: Answer) => {
			const call = this.waiting.get(m.id);
			this.waiting.delete(m.id);
			if ('error' in m)
				call?.reject(Object.assign(new Error(m.error), m.code === undefined ? {} : { code: m.code }));
			else call?.resolve(m.value);
		});
		const fail = (e: Error) => {
			this.failure ??= e;
			for (const call of this.waiting.values()) call.reject(this.failure);
			this.waiting.clear();
		};
		this.worker?.on('error', fail);
		this.worker?.on('exit', (code) => fail(new Error(`the ${name} thread ended (${code})`)));
	}

	call<K extends Named<O>>(name: K, ...args: Args<O, K>): Promise<Value<O, K>> {
		const { here } = this;
		if (here) {
			const run = this.last.then(() => (here as unknown as Methods)[name as string]!(...args));
			this.last = run.catch(() => undefined);
			return run as Promise<Value<O, K>>;
		}
		if (this.failure) return Promise.reject(this.failure);
		const id = this.next++;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
			this.worker!.postMessage({ id, name, args });
		});
	}

	async close(): Promise<void> {
		await this.worker?.terminate();
	}
}

/** Answers the calls of a `Part` when this module was loaded on its thread. */
export function servePart(name: string, make: () => object): void {
	if (isMainThread || (workerData as { part?: string } | null)?.part !== name) return;
	const methods = make() as Methods;
	let last: Promise<unknown> = Promise.resolve();
	parentPort!.on('message', (m: { id: number; name: string; args: unknown[] }) => {
		last = last.then(async () => {
			try {
				const value = await methods[m.name]!(...m.args);
				parentPort!.postMessage({ id: m.id, value }, handover(value));
			} catch (e) {
				const error = e instanceof Error ? e.message : String(e);
				const code = (e as { code?: unknown } | null)?.code;
				parentPort!.postMessage({ id: m.id, error, ...(typeof code === 'string' ? { code } : {}) });
			}
		});
	});
}
