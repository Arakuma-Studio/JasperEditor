// @vitest-environment node
// Advanced 3D as a frame program (contract version 2: draw lists) against the WebGL2 renderer of compositions, on scenes
// that use each part of it.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	type BakePlanner,
	DRAW_LIST_VERSION,
	encodeRange,
	type FrameRange,
	type PlanOptions,
	planRange,
} from '@jasper/frame-program';
import {
	anim,
	type Command,
	type LightType,
	type NewLightOptions,
	newCameraData,
	newLayer3D,
	newLightData,
	newSurface,
	parseModel,
	type RenderSnapshot,
	type RenderVisualClip,
	SURFACE_PRESETS,
	type SurfaceValues,
	type Vec3,
} from '@jasper/project';
import { diffImages, formatDiff } from '@jasper/testkit/golden';
import { type Rgba8, rgba8 } from '@jasper/testkit/image';
import type { Browser, Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pictures } from './frame-program-gl/entry.ts';
import type { Reference } from './frame-program-gl/three-d.ts';
import { fxAsset } from './fx-media.ts';
import { CHROME, openGlPage } from './gl-browser.ts';
import { GH, GW, goldenCard, goldenTile } from './golden/scenes.ts';
import { goldenSnapshot } from './golden/snapshot.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FRAME = { width: GW, height: GH };
const FRAME_NO = 5;
const RIG = { start: 0, duration: 60, sourceIn: 0, speed: { rate: 1, reverse: false, maintainPitch: false } };
const cmd = (c: Record<string, unknown>) => c as unknown as Command;

/** "B" with a hole and a slanted bar, with soft edges: what a producer would draw for the text. */
function letters(): Rgba8 {
	const p = rgba8(GW, GH);
	for (let y = 0; y < GH; y++)
		for (let x = 0; x < GW; x++) {
			const ring =
				Math.max(0, Math.min(1, 36.5 - Math.hypot(x - 88, y - 72))) *
				Math.max(0, Math.min(1, Math.hypot(x - 88, y - 72) - 17.5));
			const bar =
				Math.max(0, Math.min(1, 11 - Math.abs(x - 168 + (y - 72) * 0.3))) * (y > 36 && y < 108 ? 1 : 0);
			p.data.set([250, 210, 60, Math.round(Math.max(ring, bar) * 255)], (y * GW + x) * 4);
		}
	return p;
}
const base64 = (p: Rgba8) => ({
	width: p.width,
	height: p.height,
	rgba: Buffer.from(p.data).toString('base64'),
});
const premultiplied = (p: Rgba8): Rgba8 => {
	const out = rgba8(p.width, p.height, p.data.slice());
	for (let i = 0; i < out.data.length; i++)
		if (i % 4 !== 3) out.data[i] = Math.round((out.data[i]! * out.data[i | 3]!) / 255);
	return out;
};

const CUBE = (() => {
	const v = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => `v ${i & 1} ${(i >> 1) & 1} ${(i >> 2) & 1}`);
	const vt = ['vt 0 0', 'vt 1 0', 'vt 1 1', 'vt 0 1'];
	const quads = ['1 3 4 2', '5 6 8 7', '1 2 6 5', '3 7 8 4', '1 5 7 3', '2 4 8 6'];
	const f = quads.map(
		(q) =>
			`f ${q
				.split(' ')
				.map((n, i) => `${n}/${i + 1}`)
				.join(' ')}`,
	);
	return [...v, ...vt, ...f].join('\n');
})();

type Doc = RenderSnapshot & { scene3d: NonNullable<RenderSnapshot['scene3d']> };
type Setup = { doc: Doc; tile: RenderVisualClip; text: RenderVisualClip };
type Case = {
	/** Members bottom to top (default: the tile and the text). */
	members?: ('tile' | 'text')[];
	set(s: Setup): void;
	model?: true;
	panorama?: true;
	/** An 8-bit picture as the environment. */
	image?: true;
	/** The least PSNR: edges fall on other samples of a pixel, because the rows run the other way. */
	psnr: number;
};
const surface = (v: string | SurfaceValues) =>
	newSurface(typeof v === 'string' ? SURFACE_PRESETS[v]!.values : v);
const light = (
	doc: Doc,
	type: LightType,
	o: NewLightOptions & { at?: Vec3; background?: boolean; media?: string } = {},
) => {
	const data = newLightData(type, FRAME, o);
	if (o.at) data.transform.position = anim(o.at);
	if (type === 'environment') {
		data.environmentBackground = !!o.background;
		data.environmentMediaId = o.media ?? null;
		data.environmentRotation = anim(40);
	}
	doc.scene3d.lights.push({
		clipId: `l${doc.scene3d.lights.length}`,
		name: '',
		trackIndex: 0,
		...RIG,
		light: data,
	} as never);
};
const camera = (doc: Doc, at: Vec3, more: Parameters<typeof newCameraData>[1] = {}) => {
	const data = newCameraData(FRAME, more);
	data.transform.position = anim(at);
	doc.scene3d.cameras.push({ clipId: 'cam', name: '', trackIndex: 0, ...RIG, camera: data } as never);
};
const solidText = ({ text }: Setup, base: string | SurfaceValues, more: Record<string, unknown> = {}) => {
	const td = text.threeD!;
	td.rotationY = anim(-28);
	td.rotationX = anim(14);
	td.material.pbr = surface(base);
	td.geometry = {
		...td.geometry!,
		extrusionDepth: anim(18),
		bands: [{ id: 'b', width: anim(3), depth: anim(3), profile: 'round', curve: anim(0), segments: 5 }],
		...more,
	} as never;
};

/** A look that only paints the letters. */
const face = (finish: string, ...more: string[]) =>
	({
		id: 'fx',
		effectId: 'jasper.title-look',
		effectVersion: 1,
		enabled: true,
		params: {},
		appearance: {
			v: 1,
			seed: 1,
			palette: {},
			light: { source: 'look', angle: anim(225), altitude: anim(45) },
			layers: ['face', ...more].map((type) => ({
				id: type,
				type,
				enabled: true,
				params: type === 'face' ? { finish: anim(finish) } : {},
			})),
		},
	}) as unknown as RenderVisualClip['effects'][number];

const CASES: Record<string, Case> = {
	'layers, a spot light with shadows and an ambient light': {
		psnr: 40,
		set({ doc, tile, text }) {
			tile.threeD!.rotationY = anim(25);
			tile.threeD!.positionZ = anim(60);
			text.threeD!.material.castsShadows = 'on';
			text.threeD!.positionZ = anim(-30);
			light(doc, 'spot', { castsShadows: true, shadowDiffusion: 4, at: [60, -40, -260] });
			light(doc, 'point', { castsShadows: true, intensity: 40, at: [200, 30, -120] });
			light(doc, 'ambient', { intensity: 30 });
		},
	},
	'a gold solid under an environment, tone mapped': {
		psnr: 38,
		set(s) {
			solidText(s, 'gold');
			s.tile.threeD!.positionZ = anim(80);
			light(s.doc, 'environment', { intensity: 100 });
			s.doc.scene3d.toneMapping = 'aces';
		},
	},
	'a solid whose letters wear a look': {
		psnr: 38,
		members: ['text'],
		set(s) {
			solidText(s, 'gold');
			s.text.effects.push(face('metal'));
			light(s.doc, 'environment', { intensity: 100 });
		},
	},
	'rough glass over the sequence and an opaque layer': {
		psnr: 38,
		set(s) {
			solidText(s, {
				base: 'color',
				baseColor: [0.9, 0.95, 1, 1],
				roughness: 20,
				transmission: 90,
				thickness: 14,
				dispersion: 60,
			});
			s.tile.threeD!.positionZ = anim(50);
			s.tile.threeD!.rotationX = anim(20);
			light(s.doc, 'environment', { intensity: 80 });
		},
	},
	'relief, flakes, a tint ramp and supersampling before the environment': {
		psnr: 38,
		members: ['text'],
		set(s) {
			const stops = [
				{ at: 0, color: [1, 0.2, 0.1, 1] },
				{ at: 1, color: [0.1, 0.3, 1, 1] },
			];
			solidText(s, {
				base: 'color',
				metalness: 80,
				roughness: 25,
				relief: 'hammered',
				reliefAmount: 60,
				reliefScale: 12,
				flakes: 40,
				flakeScale: 3,
				ramp: { stops, angle: 60 },
			} as never);
			light(s.doc, 'environment', { background: true });
			camera(s.doc, [GW * 0.9, GH * 0.2, -340]);
			s.doc.scene3d.supersampling = 2;
			s.doc.scene3d.toneMapping = 'agx';
		},
	},
	'glints, exposure and an inflated solid': {
		psnr: 36,
		members: ['text'],
		set(s) {
			solidText(s, 'chrome', { mode: 'inflate' });
			light(s.doc, 'environment', { intensity: 150 });
			light(s.doc, 'parallel', { intensity: 200, at: [20, -100, -200] });
			s.doc.scene3d.exposure = anim(0.5) as never;
			s.doc.scene3d.toneMapping = 'neutral';
			s.doc.scene3d.glint = {
				enabled: true,
				threshold: anim(1),
				intensity: anim(120),
				radius: anim(12),
				rays: 4,
				length: anim(50),
				angle: anim(30),
				tint: anim([1, 0.9, 0.8, 1]),
			} as never;
		},
	},
	'depth of field with a pentagon iris': {
		psnr: 38,
		set({ doc, tile, text }) {
			tile.threeD!.positionZ = anim(200);
			tile.threeD!.rotationY = anim(30);
			text.threeD!.positionZ = anim(-20);
			camera(doc, [GW / 2 - 60, GH / 2, -355], {
				depthOfField: true,
				focusDistance: 340,
				aperture: 30,
				irisShape: 'pentagon',
			});
		},
	},
	'a textured model with a point light and an HDR panorama': {
		psnr: 38,
		members: ['tile'],
		model: true,
		panorama: true,
		set({ doc, tile }) {
			tile.threeD!.rotationY = anim(35);
			tile.threeD!.rotationX = anim(25);
			light(doc, 'environment', { media: 'env' });
			light(doc, 'point', { at: [40, 20, -200] });
			doc.scene3d.toneMapping = 'hue';
		},
	},
	'a picture as the environment of mirrors': {
		psnr: 38,
		image: true,
		set({ doc, tile, text }) {
			for (const c of [tile, text]) {
				c.threeD!.material.reflectionIntensity = anim(80);
				c.threeD!.material.reflectionSharpness = anim(70);
			}
			tile.threeD!.rotationY = anim(-40);
			text.threeD!.positionZ = anim(-30);
			light(doc, 'environment', { media: 'env', background: true });
		},
	},
};

describe.runIf(CHROME)('Advanced 3D as a frame program', { timeout: 300_000 }, () => {
	let browser: Browser;
	let page: Page;
	const text = letters();
	const panorama = {
		width: 32,
		height: 16,
		data: Array.from({ length: 32 * 16 * 4 }, (_, i) =>
			i % 4 === 3 ? 1 : (i >> 2) % 9 === 0 ? 12 : 0.3 + (i % 5) * 0.1,
		),
	};
	const bakes: BakePlanner = {
		picture: (clip) => ({ producer: 'text', payload: clip.clipId, rect: [0, 0, GW, GH], animated: false }),
		key: (r) => `${r.scale}:${r.payload}`,
	};
	const assets: PlanOptions['assets'] = {
		baked: () => ({ ...premultiplied(text), data: new Uint8ClampedArray(text.data), key: 't' }),
		model: () => {
			const model = parseModel(new TextEncoder().encode(CUBE), 'obj');
			for (const p of model.primitives) p.material.texture = { mime: '', bytes: new Uint8Array() };
			const tile = goldenTile();
			const px = { width: tile.width, height: tile.height, data: new Uint8ClampedArray(tile.data), key: 'm' };
			return { model, textures: model.primitives.map(() => px) };
		},
		panorama: () =>
			({ ...panorama, data: Float32Array.from(panorama.data), sourceWidth: 32, sourceHeight: 16 }) as never,
	};

	beforeAll(async () => {
		({ browser, page } = await openGlPage(join(here, 'frame-program-gl/three-d.ts')));
	}, 120_000);
	afterAll(async () => {
		await browser?.close();
	});

	function setup(c: Case): Setup & { members: string[] } {
		const files: string[] = [];
		const doc = goldenSnapshot(
			[
				...['card', 'tile'].flatMap((name, i) => [
					cmd({
						type: 'media.register',
						ref: `$m${i}`,
						asset: fxAsset(
							{ base: 'http://x', dir: here } as never,
							'image',
							i ? 'fx-media.ts' : 'gl-browser.ts',
							GW,
							GH,
						),
					}),
					cmd({ type: 'track.add', kind: 'video', count: 1 }),
					cmd({
						type: 'clip.place',
						source: { mediaId: `$m${i}` },
						at: 0,
						tracks: { video: `V${i + 1}` },
						ref: `$${name}`,
					}),
				]),
				cmd({ type: 'clip.addText', at: 0, duration: 60, track: 'V3', content: { text: 'B/' }, ref: '$x' }),
			],
			{
				resolveMedia: (a) => {
					files.push(a.id);
					return {
						url: '',
						proxyUrl: null,
						kind: 'image',
						width: GW,
						height: GH,
						durationFlicks: null,
						hasAudio: false,
						rotation: 0,
					} as never;
				},
				resolveFont: () => 'x',
			},
		) as Doc;
		const clip = (track: number) => doc.videoTracks[track]!.clips[0]!;
		const [tile, title] = [clip(1), clip(2)];
		title.intrinsicBox = FRAME;
		title.transform = structuredClone(tile.transform);
		doc.scene3d = { renderer: 'advanced', cameras: [], lights: [] };
		const members = (c.members ?? ['tile', 'text']).map((m) => (m === 'tile' ? tile : title));
		for (const m of [tile, title]) {
			if (members.includes(m)) m.threeD = newLayer3D(true, m.kind);
			else doc.videoTracks.find((t) => t.clips.includes(m))!.clips = [];
		}
		const s = { doc, tile, text: title };
		if (c.model) {
			tile.kind = 'model';
			tile.source = { mediaId: 'model' } as never;
			doc.media.model = { kind: 'model', url: '' } as never;
		}
		if (c.panorama) doc.media.env = { kind: 'hdri', url: '' } as never;
		if (c.image) doc.media.env = { kind: 'image', url: '', width: GW, height: GH } as never;
		c.set(s);
		return { ...s, members: members.map((m) => m.clipId) };
	}

	async function draw(
		range: FrameRange,
		mediaPicture: (id: string) => Rgba8,
		alpha: boolean,
	): Promise<Rgba8> {
		const pictures: Pictures = {};
		range.tables.sources.forEach((s, i) => {
			if (s.kind === 'baked') pictures[i] = base64(premultiplied(text));
			else if (s.kind === 'image') pictures[i] = base64(mediaPicture(s.mediaId));
		});
		const bytes = Buffer.from(encodeRange(range)).toString('base64');
		const [px, kept] = await page.evaluate(([b, p, a]) => [runFrames(b, p, a)[0], runPreview(b, p)[0]], [
			bytes,
			pictures,
			alpha,
		] as const);
		// The executor of the Program monitor draws the same; `runPreview` gives opaque pixels.
		if (!alpha) expect(kept === px).toBe(true);
		const { width, height } = range.header;
		return { width, height, data: new Uint8Array(Buffer.from(px!, 'base64')) };
	}
	const plan = (doc: Doc, more: Partial<PlanOptions> = {}) =>
		planRange(doc, { start: FRAME_NO, end: FRAME_NO + 1, bakes, assets, ...more });

	const compare = async (c: Case, transparent: boolean) => {
		const { doc, tile, text: title, members } = setup(c);
		const card = doc.videoTracks[0]!.clips[0]!.source as { mediaId: string };
		if (transparent) doc.videoTracks[0]!.clips = [];
		const range = plan(doc, { transparent });
		expect(range.frames[0]!.unsupported).toEqual([]);
		expect(range.header.version).toBe(DRAW_LIST_VERSION);
		// Without it Mesa hashes and importance-samples with 16-bit ints.
		for (const p of range.tables.programs) expect(p.fragment).toContain('precision highp int;');
		const got = await draw(
			range,
			(id) => (id === card.mediaId || id === 'env' ? goldenCard() : goldenTile()),
			transparent,
		);
		const reference: Reference = {
			doc,
			frame: FRAME_NO,
			members,
			pictures: { [tile.clipId]: base64(goldenTile()), [title.clipId]: base64(text) },
			backdrop: base64(transparent ? rgba8(GW, GH) : goldenCard()),
			...(c.model
				? { model: { bytes: Buffer.from(CUBE).toString('base64'), texture: base64(goldenTile()) } }
				: {}),
			...(c.panorama ? { panorama } : {}),
			...(c.image ? { image: base64(goldenCard()) } : {}),
		};
		const px = await page.evaluate((r) => referenceAdvanced(r), reference);
		const want = premultiplied({ ...got, data: new Uint8Array(Buffer.from(px, 'base64')) });
		const d = diffImages(got, want);
		expect(d.psnr, formatDiff(d)).toBeGreaterThan(c.psnr);
	};

	it.each(Object.entries(CASES))('%s', (_, c) => compare(c, false));

	it.each([
		'layers, a spot light with shadows and an ambient light',
		'rough glass over the sequence and an opaque layer',
		'glints, exposure and an inflated solid',
	])('%s, in a frame with alpha', (name) => compare(CASES[name]!, true));

	it.each([
		['a rim', face('flat', 'rim')],
		['glass', face('glass')],
	])('refuses a solid of letters %s gives another outline', (_, look) => {
		const { doc, text: title } = setup({ members: ['text'], psnr: 0, set: (s) => solidText(s, 'gold') });
		title.effects.push(look);
		expect(plan(doc).frames[0]!.unsupported.map((u) => u.feature)).toEqual(['3D solid']);
	});
});
