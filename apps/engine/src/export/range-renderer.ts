// What an export needs of a renderer (docs/wp-notes/export-segment-cache.md): any set of frame ranges of a planned
// sequence, each encoded with the export's picture settings into a file of its own. The segment cache decides which
// ranges are missing and joins the files; it does not know what draws them.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RenderSnapshot } from '@jasper/project';
import type { JobContext } from '../jobs/types.ts';
import { hashTree } from '../remotion/service.ts';
import type { PlannedExport } from './planner.ts';

/** Sequence frames [start, end) and the file they are encoded into. */
export type RangeOutput = { start: number; end: number; file: string };

export interface RangeRenderer {
	/**
	 * Identity of everything besides the plan that decides the pixels and the encoded bytes (code, shaders, browser,
	 * FFmpeg): part of every cached segment's key.
	 */
	id(planned: PlannedExport): Promise<string>;
	/**
	 * Renders every range, picture only, each file starting with a key frame and holding exactly its frames. The ranges
	 * are in order, do not overlap and may leave gaps: nothing outside them needs to be prepared. `done` is awaited as
	 * soon as a file is complete (`exact` false: usable for this export, but not what its inputs should give, such as a
	 * source with decode errors). Returns the ranges it cannot draw, with the reasons: another path has to.
	 */
	renderRanges(
		ctx: JobContext,
		planned: PlannedExport,
		ranges: readonly RangeOutput[],
		done: (range: RangeOutput, exact: boolean) => Promise<void>,
	): Promise<{ start: number; end: number; reasons: string[] }[]>;
}

/** `snapshot` with only what is drawn in some of `ranges` (positions and range unchanged). */
export function snapshotOfRanges(
	snapshot: RenderSnapshot,
	ranges: readonly { start: number; end: number }[],
): RenderSnapshot {
	const drawn = (start: number, end: number) => ranges.some((r) => start < r.end && end > r.start);
	const clips = (list: RenderSnapshot['videoTracks'][number]['clips']) =>
		list.filter((c) => drawn(c.start - (c.headHandle ?? 0), c.start + c.duration + (c.tailHandle ?? 0)));
	const spans = <T extends { start: number; duration: number }>(list: readonly T[]) =>
		list.filter((x) => drawn(x.start, x.start + x.duration));
	return {
		...snapshot,
		videoTracks: snapshot.videoTracks.map((t) => ({
			...t,
			clips: clips(t.clips),
			...(t.mattes ? { mattes: spans(t.mattes) } : {}),
			...(t.transitions ? { transitions: spans(t.transitions) } : {}),
		})),
		...(snapshot.matteTracks
			? {
					matteTracks: snapshot.matteTracks.map((t) => ({
						...t,
						clips: clips(t.clips),
						...(t.transitions ? { transitions: spans(t.transitions) } : {}),
					})),
				}
			: {}),
	};
}

let code: string | null = null;
/**
 * Content hash of the engine's own code: the built file, or from source every workspace package's `src` (a change to
 * a filter graph or a kernel must never be answered with pictures of the old one). Computed once per process.
 */
export function engineCodeId(): string {
	if (code) return code;
	const self = fileURLToPath(import.meta.url);
	const h = createHash('sha256');
	if (!self.endsWith('.ts')) h.update(readFileSync(self));
	else {
		const src = dirname(dirname(self));
		const packages = join(src, '..', '..', '..', 'packages');
		hashTree(src, h);
		if (existsSync(packages)) hashTree(packages, h, (name) => name === 'test' || name === 'dist');
	}
	code = h.digest('hex').slice(0, 16);
	return code;
}

/** Identity of an executable by its path, size and time. */
export function toolId(path: string | null | undefined): string {
	if (!path) return 'none';
	try {
		const s = statSync(path);
		return `${path}|${s.size}|${Math.round(s.mtimeMs)}`;
	} catch {
		return path;
	}
}
