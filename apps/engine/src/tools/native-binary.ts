// Finds the project's native programs (ARCHITECTURE §10.2): the environment variable → the checkout's release build →
// packaged resources/bin.
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type NativeBinary = {
	/** Program name, also its crate's binary. */
	name: string;
	/** Directory of the crate under `native/`. */
	crate: string;
	env: string;
	/** Script that builds it. */
	build: string;
};

export type NativeResolution =
	| { path: string; source: 'env' | 'dev' | 'packaged' }
	| { path: null; reason: string; tried: string[] };

/** Walks up from `start` looking for a checkout containing the crate. */
function findRepoRoot(start: string, crate: string, maxLevels = 8): string | null {
	let dir = resolve(start);
	for (let i = 0; i <= maxLevels; i++) {
		if (existsSync(join(dir, 'native', crate, 'Cargo.toml'))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function isExecutableFile(p: string): boolean {
	try {
		if (!statSync(p).isFile()) return false;
		if (process.platform !== 'win32') accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export type ResolveNativeOptions = {
	env?: Record<string, string | undefined>;
	/** Directories to search for a dev checkout (default: this module's dir and the cwd). */
	searchFrom?: string[];
	/** Electron `process.resourcesPath` (packaged builds ship `resources/bin/<name>`). */
	resourcesPath?: string | null;
};

export function resolveNativeBinary(bin: NativeBinary, opts: ResolveNativeOptions = {}): NativeResolution {
	const env = opts.env ?? process.env;
	const exe = process.platform === 'win32' ? `${bin.name}.exe` : bin.name;
	const tried: string[] = [];
	const fromEnv = env[bin.env];
	if (fromEnv) {
		// An explicit path is authoritative: never silently fall back to another binary.
		if (isExecutableFile(fromEnv)) return { path: fromEnv, source: 'env' };
		return { path: null, reason: `${bin.env}=${fromEnv} is not an executable file`, tried: [fromEnv] };
	}
	const here = dirname(fileURLToPath(import.meta.url));
	const roots = new Set<string>();
	for (const start of opts.searchFrom ?? [here, process.cwd()]) {
		const root = findRepoRoot(start, bin.crate);
		if (root) roots.add(root);
	}
	for (const root of roots) {
		const candidate = join(root, 'native', bin.crate, 'target', 'release', exe);
		tried.push(candidate);
		if (isExecutableFile(candidate)) return { path: candidate, source: 'dev' };
	}
	const resources =
		opts.resourcesPath ?? (process as unknown as { resourcesPath?: string }).resourcesPath ?? null;
	if (resources) {
		const candidate = join(resources, 'bin', exe);
		tried.push(candidate);
		if (isExecutableFile(candidate)) return { path: candidate, source: 'packaged' };
	}
	return {
		path: null,
		reason:
			roots.size > 0
				? `${bin.name} is not built (run \`${bin.build}\`; needs cargo)`
				: `${bin.name} not found (set ${bin.env})`,
		tried,
	};
}
