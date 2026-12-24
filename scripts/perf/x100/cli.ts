// Command-line helpers of the x100 tools.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export function arg(name: string): string | undefined {
	const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
	if (eq) return eq.slice(name.length + 3);
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
}
export const flag = (name: string) => process.argv.includes(`--${name}`);

/** Short commit of a checkout, `+dirty` when its tracked files differ from it. */
export function commitOf(dir: string): string {
	const git = (...a: string[]) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }).stdout.trim();
	return `${git('rev-parse', '--short=9', 'HEAD')}${git('status', '--porcelain', '-uno') ? '+dirty' : ''}`;
}
