// jasper-mg binary resolution and startup probe (ARCHITECTURE §10.2):
// JASPER_MG → native/mg/target/release/jasper-mg (dev checkout) → packaged resources/bin/jasper-mg.
import { execFile } from 'node:child_process';
import { ENV } from '@jasper/config';
import {
	type NativeBinaryResolution,
	type ResolveNativeOptions,
	resolveNativeBinary,
} from '../tools/native-binary.ts';

export type MgBinaryResolution = NativeBinaryResolution;
export type ResolveMgOptions = ResolveNativeOptions;

export function resolveMgBinary(opts: ResolveMgOptions = {}): MgBinaryResolution {
	return resolveNativeBinary({ name: 'jasper-mg', crate: 'mg', env: ENV.MG, build: 'pnpm mg:build' }, opts);
}

type MgVersionInfo = {
	name: string;
	version: string;
	fframes: string;
	renderer: string;
	templates: string[];
};

type MgNativeTemplate = {
	id: string;
	version: number;
	name: string;
	category: string;
	paramsSchema: Record<string, unknown>;
	defaults: Record<string, unknown>;
	introFrames: number;
	outroFrames: number;
	defaultDurationSeconds: number;
	canvases: string[];
};

export type MgProbe =
	| {
			status: 'ready';
			binary: string;
			source: 'env' | 'dev' | 'packaged';
			version: MgVersionInfo;
			templates: MgNativeTemplate[];
	  }
	| { status: 'unavailable'; reason: string; binary: string | null };

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		execFile(file, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) reject(new Error(`${[file, ...args].join(' ')} failed: ${stderr?.trim() || err.message}`));
			else resolvePromise(stdout);
		});
	});
}

/** Runs `--version` and `schema`; any failure yields `unavailable` with a reason (never throws). */
export async function probeMgBinary(resolution: MgBinaryResolution, timeoutMs = 10_000): Promise<MgProbe> {
	if (resolution.path === null) return { status: 'unavailable', reason: resolution.reason, binary: null };
	const binary = resolution.path;
	try {
		const version = JSON.parse(await run(binary, ['--version'], timeoutMs)) as MgVersionInfo;
		if (version?.name !== 'jasper-mg' || typeof version.renderer !== 'string')
			throw new Error('unexpected --version output');
		const schema = JSON.parse(await run(binary, ['schema'], timeoutMs)) as { templates?: MgNativeTemplate[] };
		if (!Array.isArray(schema.templates) || schema.templates.length === 0)
			throw new Error('`schema` returned no templates');
		return { status: 'ready', binary, source: resolution.source, version, templates: schema.templates };
	} catch (e) {
		return { status: 'unavailable', reason: e instanceof Error ? e.message : String(e), binary };
	}
}
