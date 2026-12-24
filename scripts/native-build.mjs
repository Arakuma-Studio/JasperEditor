#!/usr/bin/env node
// `node scripts/native-build.mjs <raster|render>`: release builds of the optional Rust programs that draw pictures
// (`pnpm raster:build`, `pnpm render:build`). Flags: cargo-build.mjs.
import { cargoBuild } from './cargo-build.mjs';

const WITHOUT = {
	raster: 'Text, captions and shapes are drawn in a browser until jasper-raster is built',
	render: 'Exports are composited by FFmpeg until jasper-render is built',
};
const [crate, ...args] = process.argv.slice(2);
if (!WITHOUT[crate])
	throw new Error('usage: node scripts/native-build.mjs <raster|render> [--dev] [--quiet]');
process.exit(
	await cargoBuild(
		{ crate, bin: `jasper-${crate}`, script: `${crate}:build`, without: WITHOUT[crate] },
		args,
	),
);
