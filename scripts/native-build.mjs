#!/usr/bin/env node
// `pnpm raster:build`, `pnpm track:build`: release build of a native program of the engine (native/<name> → jasper-<name>).
// Without cargo it prints a notice and exits 0: the engine then does that work in JavaScript or in a browser.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const name = process.argv[2];
if (name !== 'raster' && name !== 'track') throw new Error('usage: native-build.mjs raster|track');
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
	console.log(`[${name}:build] skipped: cargo was not found (https://rustup.rs)`);
	process.exit(0);
}
const manifest = join(root, 'native', name, 'Cargo.toml');
const r = spawnSync(cargo, ['build', '--release', '--locked', '--manifest-path', manifest], {
	stdio: 'inherit',
});
if (r.status !== 0) process.exit(r.status ?? 1);
const file = `jasper-${name}${process.platform === 'win32' ? '.exe' : ''}`;
const exe = join(root, 'native', name, 'target', 'release', file);
if (!existsSync(exe)) throw new Error(`cargo did not write ${exe}`);
console.log(`[${name}:build] built ${exe}`);
