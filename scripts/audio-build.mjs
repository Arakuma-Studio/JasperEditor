#!/usr/bin/env node
// `pnpm audio:build`: release build of the jasper-audio mix and delivery engine (native/audio, wp-note audio-native).
// Optional: without it the engine mixes with the JavaScript mixer, the same sound but slower. Flags: cargo-build.mjs.
import { cargoBuild } from './cargo-build.mjs';

process.exit(
	await cargoBuild({
		crate: 'audio',
		bin: 'jasper-audio',
		script: 'audio:build',
		without: 'Sound is mixed by the JavaScript engine (the same result, slower) until jasper-audio is built',
	}),
);
