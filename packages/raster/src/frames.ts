// Clips whose frames cannot be told from their data alone (expressions, a camera): their scenes, evaluated beforehand.
import { expressionBindingOf, hasActiveExpression } from '@jasper/project';
import { RasterRefusal } from './refusal.ts';
import type { Scene } from './scene.ts';

export type FramesPayload = {
	kind: 'frames';
	/** The clip-local frame of `at[0]`; frame `first + i` shows `scenes[at[i]]`. */
	first: number;
	at: number[];
	scenes: Scene[];
};

export function framesPayload<F extends { local: number }>(
	frames: readonly F[],
	sceneOf: (f: F) => Scene,
): FramesPayload {
	const scenes: Scene[] = [];
	const seen = new Map<string, number>();
	const at = frames.map((f) => {
		const scene = sceneOf(f);
		const key = JSON.stringify(scene);
		if (!seen.has(key)) seen.set(key, scenes.push(scene) - 1);
		return seen.get(key)!;
	});
	return { kind: 'frames', first: frames[0]?.local ?? 0, at, scenes };
}

/**
 * Whether an expression decides a value in `v`. One that nobody can evaluate here is refused: its value without the
 * expression would be another picture. `selectors`: the text selectors' own expressions can be evaluated.
 */
export function expressionsIn(v: unknown, selectors = false): boolean {
	if (!v || typeof v !== 'object') return false;
	let found = !!expressionBindingOf(v);
	if (!found && hasActiveExpression(v as Parameters<typeof hasActiveExpression>[0]))
		throw new RasterRefusal('expression', 'an expression that is not evaluated here');
	const own = selectors && (v as { kind?: unknown }).kind === 'expression';
	for (const [k, x] of Object.entries(v)) {
		if (own && k === 'amount') found = true;
		else found = expressionsIn(x, selectors) || found;
	}
	return found;
}
