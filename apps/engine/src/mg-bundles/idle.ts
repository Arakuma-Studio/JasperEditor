// Compositions made in advance (docs/wp-notes/idle-work.md): the masters an export of the sequence on screen would
// render first. Their frames go through the web capture's store, which the preview and the native renderer read.
import { buildRenderSnapshot } from '@jasper/project';
import type { IdleProject, IdleSource, IdleTask } from '../idle/service.ts';
import { masterRequests } from './native-ext.ts';
import type { MgBundleService } from './service.ts';

/** Slots of one master: the user may start something at any time. */
const IDLE_SLOTS = 2;
/** Tasks of this source come before the ones that read their frames (`IdleTask.order`). */
const LAST_ORDER = 99;

export function compositionIdleSource(svc: MgBundleService): IdleSource {
	return {
		name: 'compositions',
		async plan({ projectId, document, sequenceId, frame }: IdleProject): Promise<IdleTask[]> {
			if (svc.capability().status !== 'ready') return [];
			// (which of its sequences the user works on is known once the playhead moved)
			const sequence = sequenceId ? document.sequences[sequenceId] : undefined;
			if (!sequenceId || !sequence || !Object.values(sequence.clips).some((c) => c.kind === 'composition'))
				return [];
			const snapshot = buildRenderSnapshot(document, sequenceId, {
				resolveMedia: () => null,
				resolveFont: () => null,
			});
			const { num, den } = snapshot.settings.fps;
			const tasks: IdleTask[] = [];
			for (const { req, layerStart } of masterRequests(snapshot, { projectId })) {
				const key = svc.renderKeyOf(req);
				if (!key || svc.masterPath(key)) continue;
				const end = layerStart + req.durationFrames;
				const at = frame ?? 0;
				const distance = at < layerStart ? layerStart - at : Math.max(0, at - end + 1);
				const {
					priority: _p,
					dedupeKey: _d,
					...job
				} = svc.prerenderJob(req, { projectId, origin: { type: 'system' } });
				tasks.push({
					key: `mg-master:${key}`,
					order: Math.min(LAST_ORDER, (distance * den) / num),
					job: { ...job, cpuSlots: IDLE_SLOTS },
				});
			}
			return tasks;
		},
	};
}
