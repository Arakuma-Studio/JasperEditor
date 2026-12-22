import { defineConfig } from 'vitest/config';

// The whole suite takes most of an hour of a shared machine: it runs in CI, or here when asked for by name.
const [command, ...args] = process.argv.slice(2);
if (
	command === 'run' &&
	!args.some((a) => !a.startsWith('-')) &&
	!process.env.CI &&
	!process.env.JASPER_ALL_TESTS
) {
	console.error(
		'This would run every test. Run `pnpm check:changed` (the tests of your change) or name the test files; CI runs them all. JASPER_ALL_TESTS=1 runs them here.',
	);
	process.exit(1);
}

export default defineConfig({
	test: {
		// At most 4 test files at once (default: one per core); pass --maxWorkers=N to change.
		maxWorkers: 4,
		projects: ['packages/*', 'apps/*', 'scripts'],
	},
});
