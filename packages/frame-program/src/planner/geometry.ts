// Where a mapped rectangle lands: what a pass must shade and what a layer covers.
import { invertMat3, type Mat3 } from '@jasper/project';
import type { Rect, Size } from './emit.ts';

/** A row-major projective map. */
export type Map3 = readonly number[];

export const IDENTITY: Map3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

const CORNERS = [
	[0, 0],
	[1, 0],
	[1, 1],
	[0, 1],
] as const;

/** Bounds of the image of `r` (null: part of it lies behind the viewer, anything may be covered). */
function mappedBounds(m: Map3, r: Rect): [number, number, number, number] | null {
	let x0 = Number.POSITIVE_INFINITY;
	let y0 = Number.POSITIVE_INFINITY;
	let x1 = Number.NEGATIVE_INFINITY;
	let y1 = Number.NEGATIVE_INFINITY;
	for (const [u, v] of CORNERS) {
		const x = r[0] + u * r[2];
		const y = r[1] + v * r[3];
		const w = m[6]! * x + m[7]! * y + m[8]!;
		if (!(w > 1e-6)) return null;
		const px = (m[0]! * x + m[1]! * y + m[2]!) / w;
		const py = (m[3]! * x + m[4]! * y + m[5]!) / w;
		x0 = Math.min(x0, px);
		y0 = Math.min(y0, py);
		x1 = Math.max(x1, px);
		y1 = Math.max(y1, py);
	}
	return [x0, y0, x1, y1];
}

/** Whole pixels around `[x0, y0, x1, y1]`, grown by `grow`, inside a target; null when nothing is left. */
export function pixelRect(b: readonly number[], size: Size, grow = 0): Rect | null {
	const x0 = Math.max(0, Math.floor(b[0]! - grow));
	const y0 = Math.max(0, Math.floor(b[1]! - grow));
	const x1 = Math.min(size.width, Math.ceil(b[2]! + grow));
	const y1 = Math.min(size.height, Math.ceil(b[3]! + grow));
	return x1 > x0 && y1 > y0 ? [x0, y0, x1 - x0, y1 - y0] : null;
}

/** The pixels of `size` that the image of `r` under `m` can touch, or null. */
export function touched(m: Map3, r: Rect, size: Size, grow: number): Rect | null {
	const b = mappedBounds(m, r);
	return b ? pixelRect(b, size, grow) : [0, 0, size.width, size.height];
}

/** The same for the inverse of `m`. */
export function touchedInverse(m: Map3, r: Rect, size: Size, grow: number): Rect | null {
	const inv = invertMat3(m.slice(0, 9) as unknown as Mat3);
	return inv ? touched(inv, r, size, grow) : [0, 0, size.width, size.height];
}

/** `m` maps the whole of `inner` into `outer`. */
export function mapsInside(m: Map3, inner: Rect, outer: Rect): boolean {
	const b = mappedBounds(m, inner);
	const e = 1e-3;
	return (
		!!b &&
		b[0] >= outer[0] - e &&
		b[1] >= outer[1] - e &&
		b[2] <= outer[0] + outer[2] + e &&
		b[3] <= outer[1] + outer[3] + e
	);
}

/** `m` followed by a scale of its result. */
export function scaled(m: Map3, sx: number, sy: number): Map3 {
	if (sx === 1 && sy === 1) return m;
	return [m[0]! * sx, m[1]! * sx, m[2]! * sx, m[3]! * sy, m[4]! * sy, m[5]! * sy, m[6]!, m[7]!, m[8]!];
}

/** GLSL's column-major order. */
export const columns = (m: Map3): number[] => [m[0]!, m[3]!, m[6]!, m[1]!, m[4]!, m[7]!, m[2]!, m[5]!, m[8]!];
