// The ranges of the sequence a render plays one after the other, in samples: both engines (mixdown.ts, native/) cut the
// programme here.
import { frameToSample, JOIN_FADE_MS, type RenderSnapshot } from '@jasper/project';

/** One range of a joined mix (`MixdownOptions.pieces`). */
export type MixPiece = { snapshot: RenderSnapshot; range: { start: number; end: number } };

/** The pieces a render plays (one, usually), the first output sample of each and of the end, and the output's length. */
export function piecesOf(
	o: { snapshot: RenderSnapshot; pieces?: readonly MixPiece[]; range: MixPiece['range']; length?: number },
	sr: number,
) {
	const fps = o.snapshot.settings.fps;
	const pieces: readonly MixPiece[] = o.pieces?.length
		? o.pieces
		: [{ snapshot: o.snapshot, range: o.range }];
	// each piece's first output sample: its first frame in the joined file (the pieces' lengths added up)
	const bounds = [0];
	for (const p of pieces) bounds.push(bounds[bounds.length - 1]! + p.range.end - p.range.start);
	const outSample = bounds.map((f) => frameToSample(f, fps, sr));
	const total =
		o.length ??
		(pieces.length > 1
			? outSample[outSample.length - 1]!
			: frameToSample(o.range.end, fps, sr) - frameToSample(o.range.start, fps, sr));
	return { pieces, outSample, total };
}

/** Length of the join fades of a joined mix (`joinFadeGain`). */
export const joinFadeSamples = (sampleRate: number) => Math.round((JOIN_FADE_MS / 1000) * sampleRate);
