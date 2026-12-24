// A picture lying in a canvas that no pass has drawn there yet. Moves, turns, scales and fades add up in its map and
// opacity, so a chain of them samples the picture once.
import type { FxEffectPlan } from '@jasper/project';
import { EMPTY, type ResourceRef } from '../contract.ts';
import { PLACE_FS } from '../shaders/layer.ts';
import type { Emitter, Rect, Size } from './emit.ts';
import {
	columns,
	IDENTITY,
	intersect,
	inverse,
	type Map3,
	mappedBounds,
	mapsInside,
	pixelRect,
	product,
	touched,
} from './geometry.ts';
import { uniform } from './plan-passes.ts';

export type Placed = Size & {
	ref: ResourceRef;
	/** Canvas px → picture px. */
	map: Map3;
	/** Picture px → canvas px. */
	inv: Map3;
	opacity: number;
	/** The picture is opaque (its map and opacity aside). */
	opaque: boolean;
	/** The pixels of the picture that may show something; absent = all of them. */
	ink?: Rect;
};

/** A picture stretched over `rect` of a canvas. */
export function placedIn(ref: ResourceRef, size: Size, rect: Rect, opaque: boolean): Placed {
	const [x, y, w, h] = rect;
	// One colour has no texels to place: its picture is as large as its rectangle.
	const { width, height } = size.width === 1 && size.height === 1 ? { width: w, height: h } : size;
	const sx = width / w;
	const sy = height / h;
	return {
		ref,
		width,
		height,
		map: sx === 1 && sy === 1 && x === 0 && y === 0 ? IDENTITY : [sx, 0, -x * sx, 0, sy, -y * sy, 0, 0, 1],
		inv: sx === 1 && sy === 1 && x === 0 && y === 0 ? IDENTITY : [1 / sx, 0, x, 0, 1 / sy, y, 0, 0, 1],
		opacity: 1,
		opaque,
	};
}

/** The picture after a move of the canvas (`m`: result px → canvas px) and a fade. */
export function moved(p: Placed, m: Map3, back: Map3, opacity: number): Placed {
	return { ...p, map: product(p.map, m), inv: product(back, p.inv), opacity: p.opacity * opacity };
}

export const inkOf = (p: Placed): Rect => p.ink ?? [0, 0, p.width, p.height];

/** It is a picture of the canvas already. */
export function settled(p: Placed, size: Size): boolean {
	const { map } = p;
	return (
		p.width === size.width &&
		p.height === size.height &&
		p.opacity >= 1 &&
		Math.abs(map[2]!) < 1e-3 &&
		Math.abs(map[5]!) < 1e-3 &&
		map.every((v, i) => i === 2 || i === 5 || Math.abs(v - IDENTITY[i]!) < 1e-6)
	);
}

/** The map (picture px → target px) shows the picture at less than half its pixels. */
export function shrinks(m: Map3, k = 1): boolean {
	const w = Math.abs(m[8]!) || 1;
	const x = Math.hypot(m[0]!, m[3]!);
	const y = Math.hypot(m[1]!, m[4]!);
	return (Math.min(x, y) * k) / w < 0.5;
}

/**
 * Draws the picture into its canvas, where it is not one of it already. `region`: the canvas pixels wanted; `end`: where
 * the canvas ends when that is inside its last pixel.
 */
export function settle(
	emit: Emitter,
	label: string,
	p: Placed,
	size: Size,
	region?: Rect,
	end?: readonly [number, number],
): Placed {
	if (settled(p, size)) return p;
	const own = p.opacity > 0 && p.ref !== EMPTY ? touched(p.inv, inkOf(p), size, 1) : null;
	const r = own && region ? intersect(own, region) : own;
	const done = { width: size.width, height: size.height, map: IDENTITY, inv: IDENTITY, opacity: 1 };
	if (!r) return { ...done, ref: EMPTY, opaque: false, ink: [0, 0, 0, 0] };
	return {
		...done,
		ref: emit.pass({
			label,
			fragment: PLACE_FS,
			size,
			region: r,
			inputs: { u_in: { ref: p.ref, ...(shrinks(p.inv) ? { mips: true } : {}) } },
			uniforms: [placeUniforms(p, size, p.map, p.opacity, end)],
		}),
		opaque:
			p.opaque &&
			p.opacity >= 1 &&
			mapsInside(p.map, [0, 0, size.width, size.height], [0, 0, p.width, p.height]),
		ink: r,
	};
}

export const placeUniforms = (
	pic: Size,
	out: Size,
	outToPicture: Map3,
	opacity: number,
	end?: readonly [number, number],
) => [
	uniform('u_compSize', out.width, out.height),
	uniform('u_place', ...columns(outToPicture)),
	uniform('u_placeSize', pic.width, pic.height),
	uniform('u_placeOpacity', opacity),
	uniform('u_clip', 0, 0, ...(end ?? [out.width, out.height])),
];

type Box = { x: number; y: number; w: number; h: number };
/** `m`: result px → input px; `back`: the other way. */
export type Move = { m: Map3; back: Map3; opacity: number };

type Numbers = ArrayLike<number>;
type Values = (name: string) => Numbers | undefined;

/** An effect that samples its input once per pose, and only moves and fades it. */
type Mover = {
	/** The pose of the frame and where it starts; null = more happens than a move. */
	pose(value: Values): Numbers | null;
	/** Where this pose starts in the pose of all channels. */
	at: number;
	/** Result px → input px; null = nothing is drawn. */
	map(q: Numbers, at: number, value: Values, box: Box, pxScale: number): Map3 | null;
	opacity(value: Values): number;
};

const MOVERS: Readonly<Record<string, Mover>> = {
	'jasper.transform': {
		at: 0,
		pose: (value) => [
			...Array.from(value('u_tfA')!),
			...Array.from(value('u_tfT')!),
			0,
			value('u_tfValid')![0]!,
		],
		map: (q, i, _, box, k) =>
			q[i + 7]! > 0.5
				? affineAt(
						[q[i]!, q[i + 2]!, q[i + 1]!, q[i + 3]!],
						[box.x, box.y],
						[box.x + q[i + 4]! * k, box.y + q[i + 5]! * k],
					)
				: null,
		opacity: (value) => Math.min(1, Math.max(0, value('u_opacity')![0]! / 100)),
	},
	'jasper.s.shake': {
		// All channels share the green pose.
		at: 4,
		pose: (value) =>
			value('u_shakeRgb')![0] || value('u_wrapX')![0] || value('u_wrapY')![0] ? null : value('u_shakeNow')!,
		// Frame units: the centre of the box is the origin, its width is 1 (GLSL_DW).
		map: (q, i, value, box) => {
			const z = value('u_zDist')![0]!;
			const c = q[i + 2]! * z;
			const s = q[i + 3]! * z;
			const x = box.x + box.w / 2;
			const y = box.y + box.h / 2;
			return affineAt([c, s, -s, c], [x + q[i]! * box.w, y + q[i + 1]! * box.w], [x, y]);
		},
		opacity: () => 1,
	},
};

/** p → A · (p − from) + to. */
const affineAt = (
	[a, b, c, d]: readonly [number, number, number, number],
	[fx, fy]: readonly [number, number],
	[tx, ty]: readonly [number, number],
): Map3 => [a, b, tx - a * fx - b * fy, c, d, ty - c * fx - d * fy, 0, 0, 1];

const valuesOf =
	(plan: FxEffectPlan): Values =>
	(name) =>
		plan.uniforms.find((u) => u.name === name)?.value;

/** The effect as a move, when it samples its input once this frame. */
export function moveOf(effectId: string, plan: FxEffectPlan, box: Box, pxScale: number): Move | null {
	const mover = MOVERS[effectId];
	if (!mover) return null;
	const value = valuesOf(plan);
	const pose = value('u_mbPlan')![0]! > 1 ? null : mover.pose(value);
	const m = pose && mover.map(pose, mover.at, value, box, pxScale);
	const back = m && inverse(m);
	return back ? { m, back, opacity: mover.opacity(value) } : null;
}

/** The canvas pixels `p` can reach through the shutter of an effect that moves it; null = not known. */
export function blurredArea(
	effectId: string,
	plan: FxEffectPlan,
	p: Placed,
	box: Box,
	pxScale: number,
	size: Size,
): Rect | null {
	const mover = MOVERS[effectId];
	if (!mover) return null;
	const value = valuesOf(plan);
	const [taps, count, stride] = value('u_mbPlan')! as unknown as [number, number, number];
	if (!(taps > 1) || !mover.pose(value)) return null;
	const keys = value('u_mbKeys')!;
	const ink = inkOf(p);
	const out = [
		Number.POSITIVE_INFINITY,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
	];
	for (let i = 0; i < count; i++) {
		const m = mover.map(keys, i * stride * 4 + mover.at, value, box, pxScale);
		const back = m && inverse(m);
		const b = back && mappedBounds(back, ink);
		if (!b) continue;
		for (const k of [0, 1]) {
			out[k] = Math.min(out[k]!, b[k]!);
			out[k + 2] = Math.max(out[k + 2]!, b[k + 2]!);
		}
	}
	return pixelRect(out, size, 2) ?? [0, 0, 0, 0];
}
