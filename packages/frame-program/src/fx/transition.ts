// The time of a GPU transition: its params and progress at a frame.
import {
	type EffectParams,
	evaluate,
	type RenderTransition,
	type TransitionSpec,
	transitionLinearProgress,
	transitionProgress,
} from '@jasper/project';

/** Opacity factor of a side in the preview fallback: B dissolves in (two-sided, fade in), A fades out (fade out). */
export function transitionFallbackFactor(t: RenderTransition, side: 'out' | 'in', frame: number): number {
	const p = transitionLinearProgress(frame - t.start, t.duration, t.sides);
	if (t.sides === 'both') return side === 'in' ? p : 1;
	return t.sides === 'in' ? p : 1 - p;
}

/** The evaluated params of a transition at frame `local` of its span (keys: flicks from the span start). */
export function transitionParamsAt(t: RenderTransition, local: number, flicksPerFrame: number): EffectParams {
	const out: EffectParams = {};
	for (const [k, a] of Object.entries(t.params)) out[k] = evaluate(a, local * flicksPerFrame);
	return out;
}

/** `u_progress` of a transition at a sequence frame (what the sides' GPU effects see too). */
export function transitionProgressAt(
	t: RenderTransition,
	spec: TransitionSpec,
	frame: number,
	fpf: number,
): number {
	const local = frame - t.start;
	const params = transitionParamsAt(t, local, fpf);
	return transitionProgress(spec.gpu, params, transitionLinearProgress(local, t.duration, t.sides)).progress;
}
