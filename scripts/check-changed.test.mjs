import { describe, expect, it } from 'vitest';
import { changedNames, parseDiff, planTypecheck, selectTests } from './check-changed.mjs';

const all = [[1, Number.POSITIVE_INFINITY]];
const change = (files, file, ranges = all) => ({
	file,
	names: [...changedNames(file, files.get(file), ranges)],
});
const picked = (r) => r.tests.map((t) => t.file);

describe('check-changed', () => {
	it('reads the changed lines of a diff, deleted files included', () => {
		const diff = `--- a/x.ts\n+++ b/x.ts\n@@ -3 +3,2 @@\n@@ -9,2 +10,0 @@\n--- a/gone.ts\n+++ /dev/null\n@@ -1,4 +0,0 @@\n`;
		expect([...parseDiff(diff)]).toEqual([
			[
				'x.ts',
				{
					before: [
						[3, 3],
						[9, 10],
					],
					after: [[3, 4]],
				},
			],
			['gone.ts', { before: [[1, 4]], after: [] }],
		]);
	});

	it('a private helper counts as the exports that use it; an untouched export does not count', () => {
		const text = `function helper() {\n\treturn 1;\n}\nexport const usesIt = () => helper();\nexport const other = 2;\n`;
		expect([...changedNames('a.ts', text, [[2, 2]])]).toEqual(['usesIt']);
	});

	it('names the command or tool a change is registered under, not the strings of plain calls', () => {
		const text = `export function register() {\n\tdefineTool(ctx, 'verify_export', {\n\t\ttitle: say('hello there'),\n\t});\n}\n`;
		expect([...changedNames('a.ts', text, [[3, 3]])].sort()).toEqual(['register', 'verify_export']);
	});

	it('picks the tests that mention, import or are named after the change, and not the rest of the package', () => {
		const files = new Map([
			['packages/project/src/speech/index.ts', 'export function attachPlan() {}'],
			['apps/mcp/src/tools/speech.ts', "import { attachPlan } from '@jasper/project';"],
			['packages/project/test/plan.test.ts', "import { attachPlan } from '../src/index.ts';"],
			['packages/project/test/other.test.ts', "import { other } from '../src/index.ts';"],
			['apps/mcp/test/speech.test.ts', "import { createServer } from '../src/server.ts';"],
		]);
		const r = selectTests([change(files, 'packages/project/src/speech/index.ts')], files);
		expect(picked(r).sort()).toEqual(['apps/mcp/test/speech.test.ts', 'packages/project/test/plan.test.ts']);
	});

	it('keeps to the limit, reports the rest, and always runs changed and pinned tests', () => {
		const files = new Map([['packages/project/src/schema/media.ts', 'export const Media = 1;']]);
		for (let i = 0; i < 20; i++) files.set(`packages/project/test/t${i}.test.ts`, 'Media');
		files.set('packages/project/test/schema-history.test.ts', '');
		files.set('apps/web/test/mine.test.ts', '');
		const r = selectTests(
			[
				change(files, 'packages/project/src/schema/media.ts'),
				{ file: 'apps/web/test/mine.test.ts', names: [] },
			],
			files,
			5,
		);
		expect(picked(r).slice(0, 2)).toEqual([
			'apps/web/test/mine.test.ts',
			'packages/project/test/schema-history.test.ts',
		]);
		expect(r.tests).toHaveLength(6);
		expect(r.more).toBe(16);
	});

	it('typechecks the changed packages with their dependents, everything after a root change', () => {
		const nameOf = (dir) => `@jasper/${dir.split('/')[1]}`;
		expect(planTypecheck(['packages/api/src/a.ts', 'docs/x.md'], nameOf)).toEqual([
			'--filter',
			'...@jasper/api',
		]);
		expect(planTypecheck(['docs/x.md'], nameOf)).toBeNull();
		expect(planTypecheck(['pnpm-lock.yaml'], nameOf)).toEqual(['-r']);
	});
});
