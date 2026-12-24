import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { stale } from './start.mjs';

const root = mkdtempSync(join(tmpdir(), 'jasper-start-'));
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('builds again after a source changed or went away, not after a test or an output did', () => {
	const at = (path, t) => utimesSync(join(root, path), t, t);
	for (const d of ['app/src', 'app/test', 'app/dist']) mkdirSync(join(root, d), { recursive: true });
	for (const f of ['app/src/a.ts', 'app/test/a.test.ts', 'app/dist/out.js']) writeFileSync(join(root, f), '');
	const old = () => {
		for (const p of ['app/src/a.ts', 'app/src', 'app/test', 'app']) at(p, 1000);
		at('app/dist/out.js', 2000);
	};
	const again = () => stale('app/dist/out.js', ['app'], root);
	old();
	at('app/test/a.test.ts', 3000);
	expect(again()).toBe(false);
	at('app/src/a.ts', 3000);
	expect(again()).toBe(true);
	old();
	at('app/src', 3000);
	expect(again()).toBe(true);
	expect(stale('app/dist/other.js', ['app'], root)).toBe(true);
});
