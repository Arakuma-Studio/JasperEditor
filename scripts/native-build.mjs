#!/usr/bin/env node
// `node scripts/native-build.mjs <program>...`: release builds of Rust programs in native/. `pnpm raster:build`:
// jasper-raster, which draws text, captions and shapes. `pnpm render:build`: jasper-render, which draws and encodes
// exports on the GPU. Without cargo it prints a notice and exits 0: the engine then takes its other paths.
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
const names = process.argv.slice(2);
if (!names.length) throw new Error('usage: node scripts/native-build.mjs <raster|render>...');
if (!cargo) {
	console.log(`[native-build] ${names.join(', ')} skipped: cargo was not found (https://rustup.rs)`);
	process.exit(0);
}
for (const name of names) {
	const manifest = join(root, 'native', name, 'Cargo.toml');
	const r = spawnSync(cargo, ['build', '--release', '--locked', '--manifest-path', manifest], {
		stdio: 'inherit',
	});
	if (r.status !== 0) process.exit(r.status ?? 1);
	const file = `jasper-${name}${process.platform === 'win32' ? '.exe' : ''}`;
	const exe = join(root, 'native', name, 'target', 'release', file);
	if (!existsSync(exe)) throw new Error(`cargo did not write ${exe}`);
	console.log(`[native-build] built ${exe}`);
}
