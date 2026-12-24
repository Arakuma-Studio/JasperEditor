// The programs built from this repository's Rust sources (`native/<crate>` → `jasper-<crate>`, ARCHITECTURE §10.2):
// the environment variable, then a dev checkout's release build, then the packaged `resources/bin`.
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV } from '@jasper/config';

/** `off` in the variable switches a program off: the engine does its work the slower way. */
const VARIABLES = {
	mg: ENV.MG,
	raster: ENV.RASTER,
	render: ENV.RENDER,
	audio: ENV.AUDIO,
	track: ENV.TRACK,
} as const;
export type NativeCrate = keyof typeof VARIABLES;

export type NativeBinaryResolution =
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

export function resolveNativeBinary(
	crate: NativeCrate,
	opts: ResolveNativeOptions = {},
): NativeBinaryResolution {
	const name = `jasper-${crate}`;
	const exe = process.platform === 'win32' ? `${name}.exe` : name;
	const variable = VARIABLES[crate];
	const fromEnv = (opts.env ?? process.env)[variable];
	if (fromEnv === 'off') return { path: null, reason: `${variable}=off`, tried: [] };
	if (fromEnv) {
		// An explicit path is authoritative: never silently fall back to another binary.
		if (isExecutableFile(fromEnv)) return { path: fromEnv, source: 'env' };
		return { path: null, reason: `${variable}=${fromEnv} is not an executable file`, tried: [fromEnv] };
	}
	const tried: string[] = [];
	const here = dirname(fileURLToPath(import.meta.url));
	const roots = new Set<string>();
	for (const start of opts.searchFrom ?? [here, process.cwd()]) {
		const root = findRepoRoot(start, crate);
		if (root) roots.add(root);
	}
	for (const root of roots) {
		const candidate = join(root, 'native', crate, 'target', 'release', exe);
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
				? `${name} is not built (run \`pnpm ${crate}:build\`; needs cargo)`
				: `${name} not found (set ${variable})`,
		tried,
	};
}
