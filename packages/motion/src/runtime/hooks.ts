// React bindings of the seek-driven runtime (S11:ANM-004/005, ARCHITECTURE §20.2).
// - useAnimeValues: the value engine. The build animates plain objects; the hook seeks canonically during render
//   and hands frozen copies to React, which renders inline styles from them (anime.js never touches the DOM).
// - useAnimeDom: ref-owned SVG leaves (drawables, morphs, motion paths) built in a layout effect inside a scope
//   rooted at the leaf, reverted on cleanup (StrictMode-safe), seeked in a layout effect per time.
import type { DOMTarget } from 'animejs';
import { createScope } from 'animejs/scope';
import { type RefObject, useLayoutEffect, useMemo, useRef } from 'react';
import { seekCanonical, type Timeline } from './timeline.ts';
import { type Built, valuesAt } from './values.ts';

/**
 * Value engine: `build` creates fresh target objects and a paused timeline over them (pure; run once per
 * `buildKey`); every render seeks it canonically to `ms` and returns frozen copies of the targets' values, so the
 * result depends only on (`buildKey`, `ms`), never on the order frames are visited.
 *
 * Safe under StrictMode and concurrent rendering: a discarded or doubled render only re-runs the pure build, and
 * each result is copied right after its own seek, so an interleaved render at another time cannot leak into it.
 */
export function useAnimeValues<T extends Record<string, number>>(
	buildKey: string,
	build: () => Built<T>,
	ms: number,
): readonly Readonly<T>[] {
	// `build` is identified by `buildKey` (callers put everything the build reads into the key).
	// biome-ignore lint/correctness/useExhaustiveDependencies: keyed by buildKey on purpose
	const built = useMemo(build, [buildKey]);
	return useMemo(() => valuesAt(built, ms), [built, ms]);
}

/** Attribute names of `root` and its descendants before a build (to undo what reverting the scope leaves). */
function attributeNames(root: Element): Map<Element, Set<string>> {
	const out = new Map<Element, Set<string>>();
	for (const el of [root, ...root.querySelectorAll('*')])
		out.set(el, new Set(Array.from(el.attributes, (a) => a.name)));
	return out;
}

/**
 * DOM leaves: `build(root)` runs in a layout effect inside `createScope({root})` once `ready` (fonts loaded,
 * layout final) and again when `buildKey` changes; the scope is reverted on cleanup. The timeline is seeked
 * canonically to `ms` in a layout effect (before paint). `build` may return null (nothing to animate).
 *
 * Every build starts from pristine targets (R-ANM §1/§3): reverting the scope restores animated values, and the
 * attributes the build added outside its tweens (`createDrawable`'s `pathLength`, `stroke-dasharray`…) are
 * removed, so a StrictMode re-mount or a rebuild draws exactly what the first build drew. The leaf element must
 * stay the same node while built (its React attributes that the build reads belong in `buildKey`).
 */
export function useAnimeDom<E extends DOMTarget>(
	ref: RefObject<E | null>,
	buildKey: string,
	build: (root: E) => Timeline | null,
	ms: number,
	ready: boolean,
): void {
	const timeline = useRef<Timeline | null>(null);
	const buildRef = useRef(build);
	buildRef.current = build;
	// biome-ignore lint/correctness/useExhaustiveDependencies: buildKey identifies the build
	useLayoutEffect(() => {
		const root = ref.current;
		if (!ready || !root) return;
		const before = attributeNames(root);
		const scope = createScope({ root });
		timeline.current = scope.execute(() => buildRef.current(root));
		return () => {
			timeline.current = null;
			scope.revert();
			for (const [el, names] of before)
				for (const a of Array.from(el.attributes)) if (!names.has(a.name)) el.removeAttribute(a.name);
		};
	}, [ref, buildKey, ready]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: buildKey/ready re-run the seek after a rebuild
	useLayoutEffect(() => {
		if (timeline.current) seekCanonical(timeline.current, ms);
	}, [ms, buildKey, ready]);
}
