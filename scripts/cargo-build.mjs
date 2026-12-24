// Release builds of the Rust tools under `native/` (mg-build.mjs, audio-build.mjs). The tools are optional: without
// cargo a build prints what works without it and ends with 0.
//
// Flags: --dev (dev profile, faster incremental builds), --quiet (only the result line).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Resolves the cargo executable (CARGO env, PATH, then ~/.cargo/bin). */
function findCargo(env = process.env) {
	const candidates = [env.CARGO, 'cargo'];
	const home = env.CARGO_HOME ?? (env.HOME ? join(env.HOME, '.cargo') : null);
	if (home) candidates.push(join(home, 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo'));
	for (const c of candidates) {
		if (!c) continue;
		const probe = spawnSync(c, ['--version'], { encoding: 'utf8' });
		if (probe.status === 0) return { cargo: c, version: probe.stdout.trim() };
	}
	return null;
}

/**
 * Builds `native/<crate>`'s binary `bin`; `script` is the pnpm script's name, `without` what happens without the binary.
 * Resolves with the exit code.
 */
export async function cargoBuild({ crate, bin, script, without }, args = process.argv.slice(2)) {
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
