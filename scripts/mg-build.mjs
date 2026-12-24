#!/usr/bin/env node
// `pnpm mg:build`: release build of the jasper-mg motion-graphics renderer (native/mg, ARCHITECTURE §10.2). Optional:
// without it the engine reports `render.fframes = 'unavailable'` and previews use the TS twins. Flags: cargo-build.mjs.
import { cargoBuild } from './cargo-build.mjs';

process.exit(
	await cargoBuild({
		crate: 'mg',
		bin: 'jasper-mg',
		script: 'mg:build',
		without:
			'Motion graphics still preview through the TypeScript twins; the engine reports render.fframes = ' +
			'"unavailable" until jasper-mg is built',
	}),
);
