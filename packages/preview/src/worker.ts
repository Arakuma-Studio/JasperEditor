// Entry of the preview worker.
import './worker-globals.ts';
import type { RenderSnapshot } from '@jasper/project';
import { Player } from './player.ts';
import type { FromWorker, ToWorker } from './protocol.ts';
import { patient } from './shelf.ts';

const scope = self as unknown as {
	postMessage(m: FromWorker, transfer?: Transferable[]): void;
	onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};
const post = (m: FromWorker, transfer: Transferable[] = []) => scope.postMessage(m, transfer);
const problem = (e: unknown) =>
	post({ type: 'problem', message: String((e as Error)?.stack ?? e).slice(0, 2000) });

let player: Player | null = null;
let origin = '';

function bind(doc: RenderSnapshot): RenderSnapshot | Promise<RenderSnapshot> {
	if (!doc.expressions) return doc;
	return import('@jasper/expressions').then(async (m) => {
		await m.loadExpressionEngine();
		return m.bindSnapshotExpressions(doc);
	});
}

let lastStats = 0;
function handle(m: ToWorker): void {
	if (m.type === 'open') {
		origin = m.origin;
		try {
			player = new Player(
				m.canvas,
				{
					post,
					bind,
					// (read to the end here: an engine that stops in the middle of an answer is asked again as well)
					fetch: patient(async (path, init) => {
						const res = await fetch(new URL(path, origin), { credentials: 'same-origin', ...init });
						const body = await res.arrayBuffer();
						return new Response(body.byteLength ? body : null, res);
					}),
				},
				m.cache,
			);
		} catch (e) {
			post({ type: 'unavailable', reason: String((e as Error)?.message ?? e) });
			return;
		}
		m.canvas.addEventListener('webglcontextlost', () =>
			post({ type: 'unavailable', reason: 'the graphics driver was reset' }),
		);
		post({ type: 'opened' });
		return;
	}
	if (!player) return;
	switch (m.type) {
		case 'doc':
			player.setDoc(m).catch(problem);
			break;
		case 'gesture':
			player.setGesture(m).catch(problem);
			break;
		case 'seek':
			player.seek(m.frame, m.moving);
			break;
		case 'play':
			player.play(m.frame, m.at, m.fps);
			break;
		case 'pause':
			player.pause(m.frame);
			break;
		case 'fonts':
			player.fontsChanged();
			break;
		case 'read': {
			const reply = player.read(m.what);
			post({ type: 'read', id: m.id, reply }, reply ? [reply.data.buffer] : []);
			break;
		}
		case 'view':
			player.setView(m.id, m.view);
			break;
		case 'ping':
			post({ type: 'pong', id: m.id });
			if (performance.now() - lastStats > 900) {
				lastStats = performance.now();
				post({ type: 'stats', stats: player.stats() });
			}
	}
}
scope.onmessage = (e) => {
	try {
		handle(e.data);
	} catch (err) {
		problem(err);
	}
};
