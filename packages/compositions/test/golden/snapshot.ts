import {
	applyTransaction,
	buildRenderSnapshot,
	type Command,
	createCounterIdSource,
	createEmptyProject,
	defaultRegistries,
	type RenderSnapshot,
} from '@jasper/project';
import { GH, GW } from './scenes.ts';

/** The snapshot of a golden scene: its commands on an empty GW × GH sequence. */
export function goldenSnapshot(
	commands: readonly Command[],
	resolvers: Parameters<typeof buildRenderSnapshot>[2],
): RenderSnapshot {
	const ids = createCounterIdSource(1);
	const project = createEmptyProject({ ids, name: 'golden', preset: 'hd-720p-30' });
	const sequenceId = Object.keys(project.sequences)[0]!;
	const size = {
		type: 'sequence.updateSettings',
		sequenceId,
		settings: { width: GW, height: GH },
	} as Command;
	const { document, result } = applyTransaction(
		project,
		{ label: 'golden', origin: 'user', sequenceId, commands: [size, ...commands] },
		{ ids, now: () => '2026-10-08T00:00:00.000Z', revision: 0, registries: defaultRegistries() },
	);
	if (!result.ok) throw new Error(JSON.stringify(result.errors, null, 1));
	return buildRenderSnapshot(document, sequenceId, resolvers);
}
