// A worker thread that answers one kind of question from the text of its function (as derivatives/peaks.ts): no bundler
// entry is needed. A question that takes too long, or stops the thread, is refused, and the next one starts another.
import { type MessagePort, Worker } from 'node:worker_threads';

export type HelperRefusal = { refused: { code: string; detail: string } };
/** Written into the worker: parameters and globals only. An error's `refusal` is the code of its refusal. */
export type HelperMain<Q> = (
	load: (id: string) => unknown,
	args: Record<string, unknown>,
	/** `import()`: bundlers and test runners rewrite one written in a function. */
	bring: (url: string) => Promise<unknown>,
) => (question: Q) => unknown | Promise<unknown>;

const TIMEOUT = 60_000;

function listen(port: MessagePort, answer: (question: unknown) => unknown): void {
	port.on('message', async ({ id, question }: { id: number; question: unknown }) => {
		try {
			port.postMessage({ id, value: await answer(question) });
		} catch (e) {
			const code = (e as { refusal?: string })?.refusal ?? 'media-failed';
			const detail = String((e as Error)?.message ?? e).slice(0, 200);
			port.postMessage({ id, value: { refused: { code, detail } } });
		}
	});
}

export class Helper<Q, A> {
	private worker: Worker | null = null;
	private next = 1;
	private readonly waiting = new Map<number, { done(a: A | HelperRefusal): void; timer: NodeJS.Timeout }>();

	/** `parts`: functions `main` calls, by name. */
	constructor(
		private readonly main: HelperMain<Q>,
		private readonly args: () => Record<string, unknown>,
		private readonly parts: readonly ((...a: never[]) => unknown)[] = [],
	) {}

	ask(question: Q): Promise<A | HelperRefusal> {
		const id = this.next++;
		return new Promise((done) => {
			const timer = setTimeout(() => this.fail('it takes too long'), TIMEOUT);
			timer.unref();
			this.waiting.set(id, { done, timer });
			try {
				this.start().postMessage({ id, question });
			} catch (e) {
				this.fail((e as Error).message);
			}
		});
	}

	private start(): Worker {
		if (this.worker) return this.worker;
		const source = [
			// The helper of esbuild's keepNames, which it may have put into the functions.
			'var __name = (f) => f;',
			...this.parts.map((f) => f.toString()),
			`(${listen.toString()})(require('node:worker_threads').parentPort, (${this.main.toString()})(require, ${JSON.stringify(this.args())}, (url) => import(url)));`,
		].join('\n');
		const worker = new Worker(source, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 1024 } });
		worker.unref();
		worker.on('message', ({ id, value }: { id: number; value: A | HelperRefusal }) => {
			const w = this.waiting.get(id);
			if (!w) return;
			this.waiting.delete(id);
			clearTimeout(w.timer);
			w.done(value);
		});
		const dead = (why: string) => {
			if (this.worker === worker) this.fail(why);
		};
		worker.on('error', (e) => dead(e.message));
		worker.on('exit', () => dead('its thread stopped'));
		this.worker = worker;
		return worker;
	}

	private fail(why: string): void {
		const w = this.worker;
		this.worker = null;
		void w?.terminate();
		for (const { done, timer } of this.waiting.values()) {
			clearTimeout(timer);
			done({ refused: { code: 'media-failed', detail: why.slice(0, 200) } });
		}
		this.waiting.clear();
	}

	close(): void {
		this.fail('closed');
	}
}
