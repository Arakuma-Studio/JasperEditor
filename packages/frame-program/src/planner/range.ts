// A range of frames of a sequence as frame programs: everything constant is prepared once, `frame` is cheap.
import type { RenderSnapshot, RenderVisualClip, RGBA } from '@jasper/project';
import {
	DRAW_LIST_VERSION,
	EMPTY,
	FRAME_PROGRAM_VERSION,
	type FrameRange,
	type FrameRecord,
	type RangeHeader,
	type RangeTables,
} from '../contract.ts';
import { PLACE_FS } from '../shaders/layer.ts';
import { Emitter } from './emit.ts';
import { IDENTITY } from './geometry.ts';
import { assumedVideoColor, type VideoFacts } from './media.ts';
import type { PlanOptions } from './options.ts';
import { placeUniforms } from './placed.ts';
import { uniform } from './plan-passes.ts';
import { MAX_DEPTH, SequencePlanner } from './scene.ts';

export type PreparedRange = {
	header: RangeHeader;
	/** Grows while frames are planned; a frame only refers to what is in it when it returns. */
	tables: RangeTables;
	/** The record of a sequence frame. Frames may be asked in any order; `same` compares with the one asked before. */
	frame(n: number): FrameRecord;
};

/** The sequence or one nested in it uses Advanced 3D. */
function drawsLists(doc: RenderSnapshot, depth = 0): boolean {
	if (doc.scene3d?.renderer === 'advanced') return true;
	const nested = (c: RenderVisualClip) => 'nest' in c.source && drawsLists(c.source.nest.snapshot, depth + 1);
	return depth < MAX_DEPTH && doc.videoTracks.some((t) => t.clips.some(nested));
}

/**
 * Prepares a range of a snapshot whose expressions are already bound (`bindSnapshotExpressions`): frames then need no
 * other input. Not reentrant: one prepared range per thread.
 */
export function prepareRange(doc: RenderSnapshot, opts: PlanOptions): PreparedRange {
	const emit = new Emitter(opts.depth === 16);
	const scale = opts.scale !== undefined && opts.scale > 0 ? Math.min(1, opts.scale) : 1;
	const known = new Map<string, VideoFacts>();
	const facts = (
		id: string,
		ask: ((id: string) => VideoFacts | null) | undefined,
		rate: VideoFacts['rate'],
		height: number,
	): VideoFacts => {
		let f = known.get(id);
		if (!f) {
			f = ask?.(id) ?? { rate, frames: null, color: assumedVideoColor(height) };
			known.set(id, f);
		}
		return f;
	};
	const clear = !!opts.transparent;
	const planner = new SequencePlanner(
		{
			emit,
			scale,
			preview: !!opts.preview,
			bakes: opts.bakes,
			assets: opts.assets ?? {},
			facts: (id, rate, height) => facts(id, opts.facts, rate, height),
			fileFacts: (url, rate, height) => facts(url, opts.fileFacts, rate, height),
		},
		clear ? { ...doc, settings: { ...doc.settings, backgroundColor: [0, 0, 0, 0] } } : doc,
	);
	const { out } = planner;
	const { width, height, fps, backgroundColor: bg } = doc.settings;
	const header: RangeHeader = {
		version: drawsLists(doc) ? DRAW_LIST_VERSION : FRAME_PROGRAM_VERSION,
		...out,
		scale,
		sequence: { id: doc.sequenceId, width, height },
		fps,
		...(emit.deep ? { depth: 16 as const } : {}),
		start: opts.start ?? doc.range.start,
		end: opts.end ?? doc.range.end,
	};
	const behind: RGBA = [bg[0] * bg[3], bg[1] * bg[3], bg[2] * bg[3], 1];
	const black = behind[0] === 0 && behind[1] === 0 && behind[2] === 0;
	return {
		header,
		tables: emit.tables,
		frame(n) {
			emit.begin(n);
			const s = planner.compose(n, clear ? null : behind);
			let ref = s.ref;
			if (ref === null)
				ref =
					!s.fill || (black && !clear && s.fill.every((v, i) => v === behind[i]))
						? EMPTY
						: planner.fill(s.fill);
			// Effects cut holes in the stack: the background shows through them. Black needs no pass (premultiplied).
			else if (!s.opaque && !black && !clear)
				ref = emit.pass({
					label: 'background',
					fragment: PLACE_FS,
					size: out,
					inputs: { u_in: { ref, filter: 'nearest' } },
					uniforms: [[...placeUniforms(out, out, IDENTITY, 1), uniform('u_under', ...behind)]],
				});
			return emit.end(ref);
		},
	};
}

/** Every frame of the range, planned. */
export function planRange(doc: RenderSnapshot, opts: PlanOptions): FrameRange {
	const r = prepareRange(doc, opts);
	const frames: FrameRecord[] = [];
	for (let n = r.header.start; n < r.header.end; n++) frames.push(r.frame(n));
	return { header: r.header, tables: r.tables, frames };
}
