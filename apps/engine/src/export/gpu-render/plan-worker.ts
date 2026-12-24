// A planning thread (pool.ts): plans one piece after the other and asks the engine to measure texts.
import { parentPort } from 'node:worker_threads';
import { loadExpressionEngine } from '@jasper/expressions';
import { type PlanHost, type PlanRequest, planPiece } from './plan.ts';

export type ToWorker = { plan: PlanRequest } | { answer: number; value?: unknown; error?: string };
export type FromWorker =
	| { ready: true }
	| { ask: number; what: keyof PlanHost; with: unknown }
	| { planned: number; result?: unknown; error?: string };

const port = parentPort!;
const send = (m: FromWorker, move: ArrayBuffer[] = []) => port.postMessage(m, move);
const asked = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
let next = 1;
const ask = (what: keyof PlanHost, body: unknown) =>
	new Promise<unknown>((resolve, reject) => {
		const id = next++;
		asked.set(id, { resolve, reject });
		send({ ask: id, what, with: body });
	});
const host: PlanHost = {
	measure: (items) => ask('measure', items) as ReturnType<PlanHost['measure']>,
	fonts: (names) => ask('fonts', names) as ReturnType<PlanHost['fonts']>,
	drawnFile: (media) => ask('drawnFile', media) as ReturnType<PlanHost['drawnFile']>,
};

port.on('message', (m: ToWorker) => {
	if ('answer' in m) {
		const a = asked.get(m.answer);
		asked.delete(m.answer);
		if (m.error === undefined) a?.resolve(m.value);
		else a?.reject(new Error(m.error));
		return;
	}
	const { job } = m.plan;
	planPiece(m.plan, host).then(
		(result) => send({ planned: job, result }, [result.data.buffer as ArrayBuffer]),
		(e: Error) => send({ planned: job, error: e?.stack ?? String(e) }),
	);
});
await loadExpressionEngine();
send({ ready: true });
