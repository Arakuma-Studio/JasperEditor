#!/usr/bin/env node
// `node scripts/native-build.mjs <crate…|all>` (`pnpm <crate>:build`, `pnpm native:build`): release builds of the Rust
// programs of the engine (`native/<crate>` → `jasper-<crate>`). They are optional: without cargo a build prints what works
// without the program and ends with 0.
//
// Flags: --dev (dev profile, faster incremental builds), --quiet (only the result line).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** What happens without each program. */
const WITHOUT = {
	mg: 'Motion graphics are drawn by Remotion',
	raster: 'Text, captions and shapes are drawn in a browser',
	render: 'Exports are composited by FFmpeg',
	audio: 'Sound is mixed by the JavaScript engine (the same result, slower)',
	track: 'Tracking and picture analyses run in JavaScript (many times slower)',
};

/** Resolves the cargo executable (CARGO env, PATH, then ~/.cargo/bin). */
function findCargo(env = process.env) {
	const candidates = [env.CARGO, 'cargo'];
	const home = env.CARGO_HOME ?? join(env.HOME ?? env.USERPROFILE ?? '', '.cargo');
	candidates.push(join(home, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo'));
	for (const c of candidates) {
		if (!c) continue;
		const probe = spawnSync(c, ['--version'], { encoding: 'utf8' });
		if (probe.status === 0) return { cargo: c, version: probe.stdout.trim() };
	}
	return null;
}

/** Builds `native/<crate>`; resolves with the exit code. */
async function build(crate, args) {
	const [bin, script, without] = [`jasper-${crate}`, `${crate}:build`, WITHOUT[crate]];
	const manifest = join(root, 'native', crate, 'Cargo.toml');
	const dev = args.includes('--dev');
	const quiet = args.includes('--quiet');
	if (!existsSync(manifest)) {
		console.log(`[${script}] skipped: ${manifest} not found`);
		return 0;
	}
	const found = findCargo();
	if (!found) {
		console.log(
			`[${script}] skipped: cargo was not found on PATH. ${without} ` +
				`(install Rust from https://rustup.rs and run \`pnpm ${script}\`).`,
		);
		return 0;
	}
	const cargoArgs = ['build', '--manifest-path', manifest, '--bin', bin, '--locked'];
	if (!dev) cargoArgs.push('--release');
	if (!quiet) console.log(`[${script}] ${found.version}: cargo ${cargoArgs.join(' ')}`);
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn(found.cargo, cargoArgs, { cwd: root, stdio: quiet ? 'ignore' : 'inherit' });
		child.on('error', (e) => {
			console.error(`[${script}] failed to start cargo: ${e.message}`);
			resolve(1);
		});
		child.on('close', (code) => {
			if (code !== 0) {
				console.error(`[${script}] cargo exited with ${code}`);
				resolve(code ?? 1);
				return;
			}
			const exe = process.platform === 'win32' ? `${bin}.exe` : bin;
			const path = join(root, 'native', crate, 'target', dev ? 'debug' : 'release', exe);
			console.log(`[${script}] built ${path} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
			resolve(0);
		});
	});
}

const args = process.argv.slice(2);
const names = args.filter((a) => !a.startsWith('--'));
const crates = names[0] === 'all' ? Object.keys(WITHOUT) : names;
if (!crates.length || crates.some((c) => !Object.hasOwn(WITHOUT, c)))
	throw new Error(
		`usage: node scripts/native-build.mjs <${Object.keys(WITHOUT).join('|')}|all> [--dev] [--quiet]`,
	);
for (const crate of crates) {
	const code = await build(crate, args);
	if (code !== 0) process.exit(code);
}
