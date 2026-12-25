// Values of a value-engine build at a time (S11:ANM-004), without React: the hooks and the native raster read them.
import { seekCanonical, type Timeline } from './timeline.ts';

/**
 * Values handed to React are rounded to 1e-6 (anime.js rounds the strings it writes to 4 decimals, but not plain
 * object numbers): eased from-values carry float noise (`1.0000000000000002`, `-2.7e-15`), so without rounding
 * a unit at rest would not render exactly like the un-animated layer (S11:ANM-009), and tiny numbers stringify in
 * exponent notation, which not every CSS parser accepts in inline styles. `+ 0` turns -0 into 0.
 */
const SCALE = 1e6;
export const roundValue = (v: number): number => (Number.isFinite(v) ? Math.round(v * SCALE) / SCALE + 0 : v);

function snapshot<T extends Record<string, number>>(target: T): Readonly<T> {
	// String keys only: anime.js marks registered targets with a symbol property.
	const copy = {} as Record<string, number>;
	for (const k of Object.keys(target)) copy[k] = roundValue(target[k] as number);
	return Object.freeze(copy) as Readonly<T>;
}

export type Built<T> = { timeline: Timeline; targets: T[] };

/** Seeked values per build and seek time (the values are a pure function of both; see `valuesAt`). */
const valueCache = new WeakMap<object, Map<number, readonly Readonly<Record<string, number>>[]>>();
/** Distinct seek times remembered per build: a 10 s clip at 60 fps, beyond that the oldest entries go. */
const VALUE_CACHE_SIZE = 600;

/**
 * Frozen copies of the targets of `built` seeked canonically to `ms`. Cached per (build, ms): revisits (scrubbing,
 * StrictMode double renders, Player re-renders of the same frame) return the same frozen array without seeking.
 */
export function valuesAt<T extends Record<string, number>>(
	built: Built<T>,
	ms: number,
): readonly Readonly<T>[] {
	const t = Number.isFinite(ms) ? ms : 0;
	let cache = valueCache.get(built);
	if (!cache) valueCache.set(built, (cache = new Map()));
	const hit = cache.get(t);
	if (hit) return hit as readonly Readonly<T>[];
	seekCanonical(built.timeline, t);
	const values = Object.freeze(built.targets.map(snapshot));
	if (cache.size >= VALUE_CACHE_SIZE) cache.delete(cache.keys().next().value!);
	cache.set(t, values);
	return values;
}
