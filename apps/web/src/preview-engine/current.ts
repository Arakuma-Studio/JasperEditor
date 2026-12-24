// Pixels of the Program's picture for the panels that read them. Where the preview engine draws the frame the browser has
// no layer of a clip to read, and the other way round.
import type { PreviewEngine, ReadReply, ReadRequest } from '@jasper/preview';
import { useSyncExternalStore } from 'react';
import { type Frame, findClipSource, readFrame } from '../color/scopes/capture.ts';

let current: PreviewEngine | null = null;
const listeners = new Set<() => void>();
const set = (engine: PreviewEngine | null) => {
	current = engine;
	for (const l of [...listeners]) l();
};
const subscribe = (l: () => void) => {
	listeners.add(l);
	return () => {
		listeners.delete(l);
	};
};

/** The engine of the Program monitor on screen; the result takes it back. */
export function showsProgram(engine: PreviewEngine): () => void {
	set(engine);
	return () => {
		if (current === engine) set(null);
	};
}

export const useProgramEngine = (): PreviewEngine | null => useSyncExternalStore(subscribe, () => current);

/** Undefined = the browser draws the frame. */
function ask(what: ReadRequest): Promise<ReadReply> | undefined {
	const at = current?.shown?.frame;
	return current && at !== undefined && !current.refusedAt(at) ? current.read(what) : undefined;
}

/**
 * The graded picture of a clip at the playhead, at most `max` wide. `waiting`: the clip is there but not its picture yet;
 * `absent`: it does not show at the playhead.
 */
export async function readClip(clipId: string, max: number): Promise<Frame | 'waiting' | 'absent'> {
	const drawn = ask({ kind: 'layer', clipId, max });
	if (drawn) return (await drawn) ?? 'absent';
	const el = findClipSource(clipId);
	return el ? (readFrame(el, max) ?? 'waiting') : 'absent';
}

/** Mean colour (0..1) of `size` × `size` pixels around a point of the frame; undefined = the browser draws the frame. */
export async function sampleFrame(
	clipId: string | null,
	x: number,
	y: number,
	size: number,
): Promise<[number, number, number] | null | undefined> {
	const drawn = ask({ kind: 'sample', clipId, x, y, size });
	if (!drawn) return undefined;
	const px = await drawn;
	if (!px) return null;
	const sum = [0, 0, 0] as [number, number, number];
	let n = 0;
	for (let i = 0; i < px.data.length; i += 4) {
		if (!px.data[i + 3]) continue;
		for (const c of [0, 1, 2] as const) sum[c] += px.data[i + c]!;
		n++;
	}
	return n ? [sum[0] / n / 255, sum[1] / n / 255, sum[2] / n / 255] : null;
}
