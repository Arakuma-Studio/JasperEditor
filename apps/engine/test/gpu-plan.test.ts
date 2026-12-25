// What a planning thread answers, without a renderer: expressions before their engine was ever asked for, and files
// that are another one under the same path.
import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	applyTransaction,
	buildRenderSnapshot,
	createCounterIdSource,
	createEmptyProject,
	defaultRegistries,
	type RenderSnapshot,
} from '@jasper/project';
import { expect, it } from 'vitest';
import { Assets } from '../src/export/gpu-render/assets.ts';
import { type PlanHost, planPiece } from '../src/export/gpu-render/plan.ts';
import { tempAppdir } from './helpers.ts';

const never = async () => {
	throw new Error('not asked for');
};
const host = {
	fonts: async () => ({ files: {}, ids: {} }),
	measure: never,
	drawnFile: never,
	plainScenes: never,
	storedBake: never,
	bakePicture: never,
	decodePicture: never,
} as unknown as PlanHost;

it('the first piece of a new thread is planned with its expressions', async () => {
	const ids = createCounterIdSource(1);
	const empty = createEmptyProject({ ids, name: 'Expressions', preset: 'hd-1080p-30' });
	const sequenceId = Object.keys(empty.sequences)[0]!;
	const { document, result } = applyTransaction(
		empty,
		{
			label: 'test',
			origin: 'user',
			sequenceId,
			commands: [
				{ type: 'clip.addSolid', at: 0, duration: 60, track: 'V1', color: [1, 0, 0, 1], ref: '$a' },
				{ type: 'expression.set', target: ['clip', '$a', 'transform', 'rotation'], text: 'time * 40' },
			],
		} as Parameters<typeof applyTransaction>[1],
		{ ids, now: () => '2026-01-01T00:00:00.000Z', revision: 0, registries: defaultRegistries() },
	);
	expect(result.ok).toBe(true);
	const plan = async (snapshot: RenderSnapshot) => {
		const frames = [{ start: 30, end: 32 }];
		const o = { job: 1, scale: 0.5, depth: 8 as const, transparent: false, frames, facts: {}, assets: {} };
		return Buffer.from((await planPiece({ ...o, snapshot }, host)).data);
	};
	const snapshot = structuredClone(
		buildRenderSnapshot(document, sequenceId, { resolveMedia: () => null, resolveFont: () => null }),
	);
	const first = await plan(snapshot);
	const { expressions: _, ...without } = snapshot;
	expect(first.equals(await plan(without))).toBe(false);
	expect(first.equals(await plan(structuredClone(snapshot)))).toBe(true);
});

it('a colour table replaced under the same path is read again', async () => {
	const path = join(tempAppdir('jasper-lut-'), 'look.cube');
	const read = async (value: number) => {
		const row = `${value} ${value} ${value}`;
		writeFileSync(path, `LUT_3D_SIZE 2\n${Array(8).fill(row).join('\n')}\n`);
		utimesSync(path, value * 100, value * 100);
		const assets = new Assets({ lut: path }, host);
		return assets.settled(() => assets.forPlanner.lut!('lut'));
	};
	const before = await read(0.25);
	expect(before).not.toBeNull();
	expect(await read(0.75)).not.toEqual(before);
});
