#!/usr/bin/env node
// `pnpm raster:build`: release build of jasper-raster (native/raster), which draws text, captions and shapes for the
// preview and exports. Without cargo it prints a notice and exits 0: the engine then draws them in a browser.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const own = join(
	process.env.CARGO_HOME ?? join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.cargo'),
	'bin',
	process.platform === 'win32' ? 'cargo.exe' : 'cargo',
);
const cargo = [process.env.CARGO, 'cargo', own].find(
	(c) => c && spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0,
);
if (!cargo) {
	console.log('[raster:build] skipped: cargo was not found (https://rustup.rs)');
	process.exit(0);
}
const manifest = join(root, 'native', 'raster', 'Cargo.toml');
const r = spawnSync(cargo, ['build', '--release', '--locked', '--manifest-path', manifest], {
	stdio: 'inherit',
});
if (r.status !== 0) process.exit(r.status ?? 1);
const exe = join(
	root,
	'native/raster/target/release',
	process.platform === 'win32' ? 'jasper-raster.exe' : 'jasper-raster',
);
if (!existsSync(exe)) throw new Error(`cargo did not write ${exe}`);
console.log(`[raster:build] built ${exe}`);
