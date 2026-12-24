// Worker threads from the engine's bundle or, in a dev engine running under tsx, from the source tree.
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

/**
 * The module of a worker: the environment's (`override`: a path, or `off`), else the bundled file, else the TypeScript
 * source when this process runs under tsx. Null = no worker (vitest): the work runs in this thread.
 */
export function resolveWorkerModule(override: string | undefined, bundled: URL, source: URL): URL | null {
	if (override === 'off' || override === '0') return null;
	if (override) return override.startsWith('file:') ? new URL(override) : pathToFileURL(override);
	if (existsSync(fileURLToPath(bundled))) return bundled;
	const tsx = process.execArgv.some((a) => a.includes('tsx'));
	return tsx && existsSync(fileURLToPath(source)) ? source : null;
}

/** A worker running a TypeScript module from the source tree registers tsx's hooks itself (Node 20). */
export function startWorker(url: URL): Worker {
	if (!url.pathname.endsWith('.ts')) return new Worker(url);
	const api = import.meta.resolve('tsx/esm/api');
	const code = `import(${JSON.stringify(api)}).then((m) => { m.register(); return import(${JSON.stringify(url.href)}); })`;
	return new Worker(code, { eval: true });
}
