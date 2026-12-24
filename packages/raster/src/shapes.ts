// Shape clips (`ShapeLayer.tsx` and `VectorShape.tsx` in `packages/compositions/src/layers`) as paths.
import {
	blendModeInfo,
	evaluateShape,
	evaluateVectorShape,
	gradientSvgStops,
	type PlanPrimitive,
	planIsCssExact,
	type ShapeData,
	type ShapeGeometry,
	type ShapePaint,
	vectorRenderPlan,
} from '@jasper/project';
import { RasterRefusal } from './refusal.ts';
import type { DrawNode, DrawScene, InkScene, Rgba } from './scene.ts';
import { rgba, tidy } from './style.ts';

export type ShapePayload = { kind: 'shape'; shape: ShapeData; box: { width: number; height: number } };

/** The centre and the size only: a rectangle with round corners, or an ellipse, as four curves. */
function outline(g: ShapeGeometry): string {
	const [x, y] = g.origin;
	const [w, h] = g.size;
	const [right, bottom] = [x + w, y + h];
	if (g.type === 'ellipse') {
		const [rx, ry] = [w / 2, h / 2];
		return `M${x} ${y + ry}A${rx} ${ry} 0 0 1 ${right} ${y + ry}A${rx} ${ry} 0 0 1 ${x} ${y + ry}Z`;
	}
	const r = g.cornerRadius;
	if (r <= 0) return `M${x} ${y}H${right}V${bottom}H${x}Z`;
	const arc = (ex: number, ey: number) => `A${r} ${r} 0 0 1 ${ex} ${ey}`;
	return `M${x + r} ${y}H${right - r}${arc(right, y + r)}V${bottom - r}${arc(right - r, bottom)}H${x + r}${arc(x, bottom - r)}V${y + r}${arc(x + r, y)}Z`;
}

/** Colours as the browser stores them: whole steps of 1/255. */
const css = (c: readonly number[]): Rgba => {
	const v = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255) / 255;
	return [v(c[0]!), v(c[1]!), v(c[2]!), rgba(c)[3]];
};

function simple(g: ShapeGeometry): DrawNode[] {
	const [w, h] = g.size;
	if (!(h > 0 && w > 0) || (g.type === 'ellipse' && w < 1)) return [];
	const d = outline(g);
	const s = g.stroke;
	return [
		...(g.fill ? [{ type: 'path' as const, d, paint: { type: 'solid' as const, color: css(g.fill) } }] : []),
		...(s
			? [
					{
						type: 'path' as const,
						d,
						paint: { type: 'solid' as const, color: css(s.color) },
						stroke: {
							width: s.position === 'center' ? s.width : s.width * 2,
							cap: 'butt' as const,
							join: 'miter' as const,
							miter: 4,
						},
						...(s.position === 'inside' ? { clip: d } : {}),
						...(s.position === 'outside' ? { cut: d } : {}),
					},
				]
			: []),
	];
}

function ink(p: ShapePaint): InkScene {
	if (p.type === 'solid') return { type: 'solid', color: css(p.color) };
	const stops = gradientSvgStops(p.gradient).map((s) => ({
		offset: tidy(s.offset),
		color: css([...s.color.slice(0, 3), s.alpha]),
	}));
	if (p.type === 'linear') return { type: 'linear', start: [...p.start], end: [...p.end], stops };
	const [dx, dy] = [p.end[0] - p.start[0], p.end[1] - p.start[1]];
	const radius = Math.max(1e-6, Math.hypot(dx, dy));
	const reach = radius * Math.max(-0.99, Math.min(0.99, p.highlightLength / 100));
	const angle = Math.atan2(dy, dx) + (p.highlightAngle * Math.PI) / 180;
	return {
		type: 'radial',
		center: [...p.start],
		radius,
		focal: [p.start[0] + reach * Math.cos(angle), p.start[1] + reach * Math.sin(angle)],
		stops,
	};
}

const blend = (mode: string) => blendModeInfo(mode)?.css ?? 'normal';

function primitive(p: PlanPrimitive, dx: number, dy: number): DrawNode {
	const [a, b, c, d, e, f] = p.xf;
	const s = p.stroke;
	return {
		type: 'path',
		d: p.d,
		...(p.fillRule === 'evenodd' ? { evenOdd: true } : {}),
		paint: ink(p.paint),
		...(s
			? {
					stroke: {
						width: tidy(s.width),
						cap: s.cap,
						join: s.join,
						miter: tidy(s.miterLimit),
						...(s.dash ? { dash: s.dash.map(tidy), dashOffset: tidy(s.dashOffset) } : {}),
					},
				}
			: {}),
		matrix: [a, b, c, d, e + dx, f + dy].map(tidy),
		opacity: tidy(Math.min(1, Math.max(0, p.opacity))),
		...(p.blend !== 'normal' ? { blend: blend(p.blend) } : {}),
		...(p.clip ? { clip: p.clip } : {}),
		...(p.cut ? { cut: p.cut } : {}),
	};
}

/** Primitives of one blended group in a row are drawn together. */
function nested(plan: readonly PlanPrimitive[], dx: number, dy: number): DrawNode[] {
	const root: DrawNode[] = [];
	const open: { key: string; nodes: DrawNode[] }[] = [];
	for (const p of plan) {
		let depth = 0;
		while (depth < open.length && open[depth]!.key === p.groups[depth]?.key) depth++;
		open.length = depth;
		for (const g of p.groups.slice(depth)) {
			const nodes: DrawNode[] = [];
			(open.at(-1)?.nodes ?? root).push({ type: 'group', blend: blend(g.blend), opacity: 1, nodes });
			open.push({ key: g.key, nodes });
		}
		(open.at(-1)?.nodes ?? root).push(primitive(p, dx, dy));
	}
	return root;
}

/** The scene at a content time. */
export function shapeAt(p: ShapePayload, time: number, scale: number): DrawScene {
	const { shape, box } = p;
	if (shape.type !== 'vector') return { type: 'draw', nodes: simple(evaluateShape(shape, time, box)) };
	const plan = vectorRenderPlan(
		evaluateVectorShape(shape.contents, time),
		Math.min(8, Math.max(0.25, scale)),
	);
	if (!planIsCssExact(plan)) throw new RasterRefusal('blend-mode', 'a blend mode browsers do not have');
	return { type: 'draw', nodes: nested(plan, box.width / 2, box.height / 2) };
}
