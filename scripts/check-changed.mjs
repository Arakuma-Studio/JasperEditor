#!/usr/bin/env node
// `pnpm check:changed`: lint, the typecheck of the changed packages and their dependents, and the tests closest to the
// change (docs/testing.md "Which checks to run"). The full suite is CI's.
//
// The import graph cannot choose the tests: most files import `@jasper/project` through its index, so it reaches ≈ 86 %
// of them. Each changed line names what it belongs to instead (its top-level declaration, the exported declarations of
// the file that use it, its class member, the string that registers it: a command type, a tool name). A test scores by
// the names it mentions (one that few tests mention counts more), by importing the changed file, and by its own file
// name; the best MAX_TESTS run. Changed test files and the ones in `PINNED` always run.
//
//   node scripts/check-changed.mjs [--base <ref>] [--dry-run] [--max <n>]
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_TESTS = 15;
/** A name more tests than this mention says nothing about which of them matter. */
const MAX_MENTIONS = 40;
const MIN_SCORE = 0.1;

const TEST = /\.test\.[cm]?[jt]sx?$/;
const CODE = /\.[cm]?[jt]sx?$/;
const IDENT = /[A-Za-z_$][\w$]*/g;
const QUOTED = /(['"`])([\w@$][\w@$./:-]{2,80})\1/g;
/** File names that say nothing without their directory. */
const GENERIC = new Set(
	'index types type common util utils helpers model models service schema schemas run core state store main client server view panel data prefs constants registry handlers commands catalog job jobs worker cli'.split(
		' ',
	),
);
/** Tests that pin a whole area and share no name with what breaks them. */
const PINNED = [
	[
		/^packages\/project\/src\/(migrations\.ts|schema\/)/,
		['anime-contracts', 'm2-contracts', 'schema-history', 'source-range'].map(
			(n) => `packages/project/test/${n}.test.ts`,
		),
	],
	[/^apps\/mcp\/(src|eval)\//, ['apps/mcp/eval/cases.test.ts', 'apps/mcp/test/context-budget.test.ts']],
];
/** Root files every package's typecheck reads. */
const ROOT_CONFIG = /^(tsconfig[^/]*\.json|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/;

/** Changed line ranges (1-based, inclusive) per file and side of a `git diff -U0`. */
export function parseDiff(diff) {
	const out = new Map();
	let oldPath = null;
	let file = null;
	for (const line of diff.split('\n')) {
		if (line.startsWith('--- ')) oldPath = line.slice(4).replace(/^a\//, '');
		else if (line.startsWith('+++ ')) {
			const to = line.slice(4).replace(/^b\//, '');
			file = to === '/dev/null' ? oldPath : to;
			out.set(file, { before: [], after: [] });
		} else {
			const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
			if (!m || !file) continue;
			const range = (from, n) => (n === 0 ? [] : [[from, from + n - 1]]);
			out.get(file).before.push(...range(+m[1], m[2] === undefined ? 1 : +m[2]));
			out.get(file).after.push(...range(+m[3], m[4] === undefined ? 1 : +m[4]));
		}
	}
	return out;
}

const declaredNames = (s) => {
	if (ts.isVariableStatement(s))
		return s.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : []));
	return s.name && ts.isIdentifier(s.name) ? [s.name.text] : [];
};

/** The names the changed lines of a source belong to: exported declarations, class members, registration strings. */
export function changedNames(path, text, ranges) {
	const names = new Set();
	if (!ranges.length) return names;
	const src = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
	const lineOf = (pos) => src.getLineAndCharacterOfPosition(pos).line + 1;
	const touched = (n) => {
		const a = lineOf(n.getStart(src));
		const b = lineOf(n.getEnd());
		return ranges.some(([x, y]) => a <= y && b >= x);
	};
	const strings = (n) => {
		if (!touched(n)) return;
		// a registration (`cmd('transcript.attach', {…})`, `defineTool(ctx, 'verify_export', {…}, …)`), not any call
		if (
			ts.isCallExpression(n) &&
			n.arguments.some((a) => ts.isObjectLiteralExpression(a) || ts.isFunctionLike(a))
		)
			for (const a of n.arguments)
				if (ts.isStringLiteralLike(a) && /^[\w@$][\w@$./:-]{3,80}$/.test(a.text)) names.add(a.text);
		if (ts.isPropertyAssignment(n) && ts.isStringLiteralLike(n.name)) names.add(n.name.text);
		if (ts.isClassElement(n) && n.name && ts.isIdentifier(n.name) && n.name.text.length > 4)
			names.add(n.name.text);
		ts.forEachChild(n, strings);
	};
	const top = [];
	for (const s of src.statements) {
		if (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) continue;
		const declared = declaredNames(s);
		const exported = !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		top.push({ declared, exported, words: new Set(s.getText(src).match(IDENT) ?? []), hit: touched(s) });
		strings(s);
	}
	// a private declaration reaches the tests through the exported ones that use it
	for (let grown = true; grown; ) {
		grown = false;
		for (const d of top) {
			if (d.hit) continue;
			if (top.some((x) => x.hit && !x.exported && x.declared.some((n) => d.words.has(n))))
				d.hit = grown = true;
		}
	}
	for (const d of top) if (d.hit && d.exported) for (const n of d.declared) names.add(n);
	return names;
}

const packageDir = (file) => /^(?:apps|packages)\/[^/]+/.exec(file)?.[0] ?? file.split('/')[0];

/** The words of a file name that tests are named after: `speech/service.ts` → `speech`, `export/verify.ts` → `verify`. */
function stemOf(file) {
	const name = basename(file).replace(/\..*$/, '');
	return GENERIC.has(name) || name.length < 3 ? basename(dirname(file)) : name;
}

const namedAfter = (test, stem) =>
	`-${basename(test).replace(/\..*$/, '')}-`.toLowerCase().includes(`-${stem.toLowerCase()}-`);

/**
 * Tests for a change, best first. `changes`: `{file, names}` per changed file. `files`: path → text of every test and
 * source file. Returns the chosen tests, how many more scored, and the names too common to choose by.
 */
export function selectTests(changes, files, max = MAX_TESTS) {
	const tests = [...files.keys()].filter((f) => TEST.test(f));
	const always = changes.map((c) => c.file).filter((f) => TEST.test(f) && files.has(f));
	const mentions = new Map();
	const index = (f) => {
		const text = files.get(f);
		const words = new Set(text.match(IDENT) ?? []);
		for (const m of text.matchAll(QUOTED)) words.add(m[2]);
		return words;
	};
	for (const f of files.keys())
		for (const w of index(f)) {
			if (!mentions.has(w)) mentions.set(w, []);
			mentions.get(w).push(f);
		}
	const scores = new Map();
	const add = (test, points, why) => {
		const s = scores.get(test) ?? { points: 0, why: new Set() };
		s.points += points;
		s.why.add(why);
		scores.set(test, s);
	};
	const importers = (file) => {
		const name = basename(file);
		if (/^index\./.test(name)) return [];
		return tests.filter(
			(t) =>
				files.get(t).includes(name) &&
				[...files.get(t).matchAll(QUOTED)].some(
					(m) => m[2].startsWith('.') && posix.join(posix.dirname(t), m[2]) === file,
				),
		);
	};
	const common = new Set();
	const seen = new Set();
	for (const { file, names } of changes) {
		if (TEST.test(file)) continue;
		const pkg = packageDir(file);
		const stem = stemOf(file);
		const byName = tests.filter((t) => packageDir(t) === pkg && namedAfter(t, stem));
		for (const t of byName) add(t, 1 / Math.sqrt(byName.length), `named ${stem}`);
		const direct = importers(file);
		for (const t of direct) add(t, 1 / Math.sqrt(direct.length), `imports ${basename(file)}`);
		const terms = CODE.test(file) ? names : [basename(file)];
		for (const n of terms) {
			if (seen.has(n)) continue;
			seen.add(n);
			const at = (mentions.get(n) ?? []).filter((f) => f !== file);
			const inTests = at.filter((f) => TEST.test(f));
			if (inTests.length > MAX_MENTIONS) common.add(n);
			else for (const t of inTests) add(t, 1 / inTests.length ** 0.75, n);
			// the sources that use it: the tests named after them
			const users = at.filter((f) => !TEST.test(f) && !/\/(test|index\.ts)/.test(f));
			if (users.length > 8) continue;
			for (const u of users) {
				const of = tests.filter((t) => packageDir(t) === packageDir(u) && namedAfter(t, stemOf(u)));
				for (const t of of) add(t, 0.5 / of.length, `named after ${u}, which uses ${n}`);
			}
		}
	}
	const pinned = new Set(
		PINNED.filter(([path]) => changes.some((c) => path.test(c.file)))
			.flatMap(([, list]) => list)
			.filter((t) => files.has(t) && !always.includes(t)),
	);
	for (const t of [...always, ...pinned]) scores.delete(t);
	const ranked = [...scores]
		.filter(([, s]) => s.points >= MIN_SCORE)
		.sort((a, b) => b[1].points - a[1].points || a[0].localeCompare(b[0]));
	const room = Math.max(0, max - always.length);
	return {
		tests: [
			...always.map((file) => ({ file, why: ['changed'] })),
			...[...pinned].map((file) => ({ file, why: ['pins this area'] })),
			...ranked.slice(0, room).map(([file, s]) => ({ file, why: [...s.why].slice(0, 3) })),
		],
		more: Math.max(0, ranked.length - room),
		common: [...common],
	};
}

/** pnpm arguments of the typecheck: the changed packages and their dependents, everything after a root change, or null. */
export function planTypecheck(changed, nameOf) {
	if (changed.some((f) => ROOT_CONFIG.test(f))) return ['-r'];
	const dirs = new Set(
		changed.filter((f) => /\.[cm]?tsx?$|\.json$/.test(f) && /^(apps|packages)\//.test(f)).map(packageDir),
	);
	const names = [...dirs].map(nameOf).filter(Boolean).sort();
	return names.length ? names.flatMap((n) => ['--filter', `...${n}`]) : null;
}

const git = (...args) =>
	execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
		cwd: ROOT,
		encoding: 'utf8',
		maxBuffer: 1 << 30,
		stdio: ['ignore', 'pipe', 'ignore'],
	});

/** The change since `base` (committed or not, untracked files included) and the texts the selection reads. */
export function readChange(base) {
	const diff = parseDiff(git('diff', '-U0', '--no-renames', '--no-ext-diff', '--no-color', base, '--'));
	const changed = new Set(git('diff', '--name-only', '--no-renames', base, '--').split('\n').filter(Boolean));
	const untracked = git('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean);
	for (const f of untracked) {
		changed.add(f);
		diff.set(f, { before: [], after: [[1, Number.POSITIVE_INFINITY]] });
	}
	const files = new Map();
	for (const f of [...git('ls-files', '--', 'apps', 'packages', 'scripts').split('\n'), ...untracked])
		if (CODE.test(f) && !f.endsWith('.d.ts') && existsSync(join(ROOT, f)))
			files.set(f, readFileSync(join(ROOT, f), 'utf8'));
	const changes = [...changed].sort().map((file) => {
		const names = new Set();
		const ranges = diff.get(file);
		if (CODE.test(file) && !TEST.test(file) && ranges) {
			if (files.has(file)) for (const n of changedNames(file, files.get(file), ranges.after)) names.add(n);
			if (ranges.before.length)
				for (const n of changedNames(file, git('show', `${base}:${file}`), ranges.before)) names.add(n);
		}
		return { file, names: [...names] };
	});
	return { changes, files };
}

function run(name, command, args) {
	return new Promise((resolve) => {
		const started = performance.now();
		const child = spawn(command, args, { cwd: ROOT });
		const output = [];
		child.stdout.on('data', (d) => output.push(d));
		child.stderr.on('data', (d) => output.push(d));
		child.on('error', (e) => output.push(Buffer.from(`${e.message}\n`)));
		child.on('close', (code) => {
			const ok = code === 0;
			console.log(`${ok ? 'pass' : 'FAIL'}  ${name}  ${((performance.now() - started) / 1000).toFixed(0)} s`);
			const text = Buffer.concat(output).toString();
			if (!ok) console.log(text);
			else if (name.startsWith('tests'))
				console.log(text.match(/^.*(?:Test Files|Tests) .*$/gm)?.join('\n') ?? '');
			resolve(ok);
		});
	});
}

async function main(argv) {
	const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
	const base = git('merge-base', 'HEAD', value('--base') ?? 'origin/main').trim();
	const { changes, files } = readChange(base);
	if (!changes.length) {
		console.log(`No changes since ${base.slice(0, 9)}.`);
		return 0;
	}
	const { tests, more, common } = selectTests(changes, files, Number(value('--max') ?? MAX_TESTS));
	const types = planTypecheck(
		changes.map((c) => c.file),
		(dir) =>
			existsSync(join(ROOT, dir, 'package.json')) &&
			JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')).name,
	);
	console.log(`${changes.length} changed files since ${base.slice(0, 9)}; ${tests.length} test files:`);
	for (const t of tests) console.log(`  ${t.file}  (${t.why.join('; ')})`);
	if (!tests.length) console.log('  none found: name the tests of this behaviour yourself, if it has any');
	if (more) console.log(`  ${more} weaker matches are left to CI (--max <n> runs more)`);
	if (common.length) console.log(`  in too many tests to choose by: ${common.slice(0, 8).join(', ')}`);
	console.log(`typecheck: ${types ? types.filter((a) => a !== '--filter').join(' ') : 'nothing to check'}\n`);
	if (argv.includes('--dry-run')) return 0;
	const typecheck = types
		? run('typecheck', 'pnpm', [...types, '--workspace-concurrency=2', '--if-present', 'typecheck'])
		: true;
	const ok = [await run('lint', 'pnpm', ['lint'])];
	if (tests.length)
		ok.push(
			await run(`tests (${tests.length} files)`, 'pnpm', [
				'exec',
				'vitest',
				'run',
				...tests.map((t) => t.file),
				'--maxWorkers=2',
			]),
		);
	ok.push(await typecheck);
	return ok.every(Boolean) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	process.exitCode = await main(process.argv.slice(2));
