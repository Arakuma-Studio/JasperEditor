// Binaries built from this repository's Rust sources (`native/<crate>`): the environment variable, then a dev
// checkout's release build, then the packaged `resources/bin`.
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type NativeTool = {
	/** File name without `.exe`. */
	name: string;
	/** Folder of its Cargo workspace under `native/`. */
	crate: string;
	/** Environment variable with an explicit path. */
	env: string;
	/** The script that builds it. */
	build: string;
};

export type NativeBinaryResolution =
	| { path: string; source: 'env' | 'dev' | 'packaged' }
	| { path: null; reason: string; tried: string[] };

/** Walks up from `start` looking for a checkout containing the tool's Cargo.toml. */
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
	tool: NativeTool,
	opts: ResolveNativeOptions = {},
): NativeBinaryResolution {
	const exe = process.platform === 'win32' ? `${tool.name}.exe` : tool.name;
	const env = opts.env ?? process.env;
	const tried: string[] = [];
	const fromEnv = env[tool.env];
	if (fromEnv) {
		// An explicit path is authoritative: never silently fall back to another binary.
		if (isExecutableFile(fromEnv)) return { path: fromEnv, source: 'env' };
		return {
			path: null,
			reason: `${tool.env}=${fromEnv} is not an executable file`,
			tried: [fromEnv],
		};
	}
	const here = dirname(fileURLToPath(import.meta.url));
	const roots = new Set<string>();
	for (const start of opts.searchFrom ?? [here, process.cwd()]) {
		const root = findRepoRoot(start, tool.crate);
		if (root) roots.add(root);
	}
	for (const root of roots) {
		const candidate = join(root, 'native', tool.crate, 'target', 'release', exe);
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
				? `${tool.name} is not built (run \`${tool.build}\`; needs cargo)`
				: `${tool.name} not found (set ${tool.env})`,
		tried,
	};
}
