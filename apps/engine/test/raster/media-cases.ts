// Vector files, a PDF page and an animation, as clips that show them in their box.
import type { MediaHandle } from '@jasper/project';
import type { OracleCase } from './chrome.ts';

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 200 120">
<defs>
<linearGradient id="g" x2="1"><stop stop-color="#ff4060"/><stop offset="1" stop-color="#4060ff"/></linearGradient>
<radialGradient id="r" cx=".5" cy=".4" r=".6"><stop stop-color="#fff"/><stop offset="1" stop-color="#083" stop-opacity=".3"/></radialGradient>
<clipPath id="c"><circle cx="50" cy="60" r="42"/></clipPath>
<mask id="m"><rect width="200" height="120" fill="#555"/><rect x="120" y="20" width="40" height="80" fill="#fff"/></mask>
<filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3"/></filter>
<pattern id="p" width="10" height="10" patternUnits="userSpaceOnUse"><path d="M0 0h5v5H0z" fill="#222"/></pattern>
<path id="s" d="M0-16 4.7-5 16-5 7 2.4 10 14 0 7-10 14-7 2.4-16-5-4.7-5z"/>
</defs>
<style>.edge{fill:none;stroke:#111;stroke-width:3;stroke-dasharray:9 5;stroke-linecap:round}</style>
<rect x="4" y="4" width="192" height="112" rx="14" fill="url(#g)"/>
<g clip-path="url(#c)"><rect width="100" height="120" fill="url(#r)"/><rect y="70" width="100" height="50" fill="url(#p)"/></g>
<g mask="url(#m)"><path d="M105 100 140 20 185 100z" fill="#ffe040"/></g>
<ellipse cx="140" cy="96" rx="34" ry="8" opacity=".6" filter="url(#b)"/>
<path class="edge" d="M20 108C60 80 120 118 184 90"/>
<use xlink:href="#s" transform="translate(166 32) rotate(12)" fill="#fff" fill-rule="evenodd"/>
</svg>`;

/** A one-page PDF of `content` on 400 × 300 points. */
export function pdf(content: string, resources = ''): string {
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Contents 4 0 R /Resources << ${resources} >> >>`,
		`<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
	];
	let out = '%PDF-1.4\n';
	const at = objects.map((o, i) => {
		const start = out.length;
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
		return `${String(start).padStart(10, '0')} 00000 n \n`;
	});
	const xref = out.length;
	return `${out}xref\n0 5\n0000000000 65535 f \n${at.join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

const still = (k: unknown) => ({ a: 0, k });
const moving = (...keys: [t: number, s: number[]][]) => ({
	a: 1,
	k: keys.map(([t, s]) => ({ t, s, o: { x: [0.33], y: [0] }, i: { x: [0.67], y: [1] } })),
});
const placed = (o: object = {}) => ({
	p: still([0, 0]),
	a: still([0, 0]),
	s: still([100, 100]),
	r: still(0),
	o: still(100),
	...o,
});
const group = (...it: object[]) => ({ ty: 'gr', it: [...it, { ty: 'tr', ...placed() }] });
const layer = (ind: number, ks: object, shapes: object[], more: object = {}) => ({
	ind,
	ty: 4,
	sr: 1,
	ks: placed(ks),
	shapes,
	ip: 0,
	op: 60,
	st: 0,
	bm: 0,
	...more,
});
const box = (size: number, round = 0) => ({
	ty: 'rc',
	s: still([size, size]),
	p: still([0, 0]),
	r: still(round),
});
const fill = (c: number[]) => ({ ty: 'fl', c: still([...c, 1]), o: still(100), r: 1 });

/** Two seconds at 30 fps: a ring draws itself, a gradient box turns behind a matte, a masked box slides. */
export const animation = (turn: object = {}) => ({
	v: '5.7.0',
	fr: 30,
	ip: 0,
	op: 60,
	w: 400,
	h: 300,
	assets: [],
	layers: [
		layer(1, { p: still([110, 110]) }, [
			group(
				{ ty: 'el', s: still([150, 150]), p: still([0, 0]) },
				{ ty: 'st', c: still([1, 0.3, 0.2, 1]), o: still(100), w: still(14), lc: 2, lj: 2 },
				{ ty: 'tm', s: still(0), e: moving([0, [0]], [59, [100]]), o: still(30), m: 1 },
			),
		]),
		layer(2, { p: moving([0, [230, 110]], [59, [320, 170]]) }, [group(box(120, 60), fill([1, 1, 1]))], {
			td: 1,
		}),
		layer(
			3,
			{ p: still([280, 140]), r: { ...moving([0, [0]], [59, [180]]), ...turn } },
			[
				group(box(150, 12), {
					ty: 'gf',
					t: 1,
					o: still(100),
					r: 1,
					s: still([-75, 0]),
					e: still([75, 0]),
					g: { p: 3, k: still([0, 1, 0.8, 0, 0.5, 0.1, 0.7, 0.9, 1, 0.3, 0.1, 0.9]) },
				}),
			],
			{ tt: 1 },
		),
		layer(4, { p: moving([0, [40, 250]], [59, [360, 250]]), o: moving([0, [30]], [30, [100]]) }, [
			group(box(80), fill([0.1, 0.5, 1])),
		]),
	],
});

/** A clip of the file; the browser gets it from the URL, the rasteriser from the disk. */
export function mediaCase(
	name: string,
	mime: string,
	data: string,
	about: Pick<MediaHandle, 'vector' | 'lottie'>,
	content = 0,
): OracleCase {
	const url = `data:${mime};base64,${Buffer.from(data, 'latin1').toString('base64')}`;
	return {
		name,
		clip: {
			clipId: `clp_${name}`,
			kind: about.lottie ? 'video' : 'image',
			duration: 60,
			source: { mediaId: 'm' },
			intrinsicBox:
				about.vector?.format === 'svg' ? { width: 500, height: 300 } : { width: 800, height: 600 },
		} as OracleCase['clip'],
		fonts: [],
		content,
		media: { url, loaderUrl: url, ...about } as MediaHandle,
	};
}

export const svgCase = (name: string, data: string) =>
	mediaCase(name, 'image/svg+xml', data, { vector: { format: 'svg', page: 1, width: 200, height: 120 } });
export const pdfCase = (name: string, data: string) =>
	mediaCase(name, 'application/pdf', data, { vector: { format: 'pdf', page: 1, width: 400, height: 300 } });
export const lottieCase = (name: string, doc: object, seconds: number) =>
	mediaCase(
		name,
		'application/json',
		JSON.stringify(doc),
		{ lottie: { fps: 30, inFrame: 0, outFrame: 60, width: 400, height: 300 } },
		seconds * 705_600_000,
	);

export const media: OracleCase[] = [
	svgCase('svg', LOGO),
	pdfCase(
		'pdf',
		pdf(
			`0.2 0.6 1 rg 20 20 360 260 re f /T gs 1 1 1 rg 200 150 m 200 205 155 250 100 250 c 45 250 0 205 0 150 c
0 95 45 50 100 50 c 155 50 200 95 200 150 c f q 220 40 140 90 re W n 1 0.3 0.2 RG 9 w [20 12] 0 d 1 J 200 30 m 380 150 l S Q
0 0.8 0.3 0 k 250 170 90 80 re 270 190 50 40 re f*`,
			'/ExtGState << /T << /ca 0.6 >> >>',
		),
	),
	lottieCase('lottie-start', animation(), 0.3),
	lottieCase('lottie-end', animation(), 1.5),
];
