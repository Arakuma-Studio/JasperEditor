// @vitest-environment node
// The frame program against the pictures of the product's renderer: the golden scenes, planned by
// `@jasper/frame-program` and drawn by a plain WebGL2 executor.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BakePlanner, encodeRange, type FrameRange, planRange } from '@jasper/frame-program';
import type { Command, MediaHandle } from '@jasper/project';
import { diffImages, formatDiff, Tolerance } from '@jasper/testkit/golden';
import { type Rgba8, rgba8 } from '@jasper/testkit/image';
import { ffmpeg, oraclesAvailable } from '@jasper/testkit/oracle';
import { decodePng } from '@jasper/testkit/png';
import type { Browser, Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pictures } from './frame-program-gl/entry.ts';
import { fxAsset } from './fx-media.ts';
import { CHROME, openGlPage } from './gl-browser.ts';
import { goldenMovie } from './golden/movie.ts';
import { GH, GW, goldenCard, goldenTile, SCENES, type Scene } from './golden/scenes.ts';
import { goldenSnapshot } from './golden/snapshot.ts';

const here = dirname(fileURLToPath(import.meta.url));
const HAS_FFMPEG = oraclesAvailable('ffmpeg');

/** The pictures of the generated movie, RGBA, one after another. */
function movieFrames(dir: string): Buffer {
	const movie = join(dir, 'golden.webm');
	goldenMovie(movie);
	const raw = join(dir, 'golden.rgba');
	const vf = 'scale=in_color_matrix=bt601:in_range=tv,format=rgba';
	ffmpeg(['-i', movie, '-vf', vf, '-f', 'rawvideo', raw]);
	return readFileSync(raw);
}

const MOVIE: ReadonlySet<string> = new Set(['fx-time', 'optical-flow', 'time-remap']);
/** What a producer must bake: other tests cover producers. */
const BAKED: Readonly<Record<string, string[]>> = {
	captions: ['captions'],
	shapes: ['shape'],
	text: ['text'],
	'text-animator': ['text'],
};
const SKIA = Tolerance.BROWSER;
/** A rounding flips single pixels where the formula jumps (hue of a grey, a tie between two blocks). */
const JUMPS: Tolerance = { minPsnr: 36, maxAbs: 255, p99: 6 };
/** Scenes that differ more than a shader would: Chrome resamples a reduced DOM layer with Skia's filter. */
const LOOSER: Readonly<Record<string, Tolerance>> = {
	// Chrome blurs an adjustment layer with Skia's approximation of the Gaussian.
	'alpha-blends-adjusted': SKIA,
	'blend-css-1': SKIA,
	'blend-css-2': JUMPS,
	'blend-saturation': SKIA,
	nest: SKIA,
	'optical-flow': JUMPS,
};

const noBakes: BakePlanner = { picture: () => ({ refused: 'no producer in this test' }), key: () => '' };
const picture = (p: Rgba8) => ({
	width: p.width,
	height: p.height,
	rgba: Buffer.from(p.data).toString('base64'),
});

describe.runIf(CHROME)('frame program in WebGL2', () => {
	let browser: Browser;
	let page: Page;
	let dir: string;
	let movie: Buffer = Buffer.alloc(0);
	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), 'frame-program-'));
		for (const f of ['card.png', 'tile.png']) writeFileSync(join(dir, f), '');
		writeFileSync(join(dir, 'golden.webm'), '');
		if (HAS_FFMPEG) movie = movieFrames(dir);
		({ browser, page } = await openGlPage(join(here, 'frame-program-gl/entry.ts')));
	}, 120_000);
	afterAll(async () => {
		await browser?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	async function draw(range: FrameRange, pictures: Pictures, alpha: boolean): Promise<Rgba8[]> {
		const bytes = Buffer.from(encodeRange(range)).toString('base64');
		const { width, height } = range.header;
		const out = await page.evaluate(([b, p, a]) => runFrames(b, p, a), [bytes, pictures, alpha] as const);
		return out.map((px) => ({ width, height, data: new Uint8Array(Buffer.from(px, 'base64')) }));
	}

	/** A frame of a scene's commands; `without` = what it needs and has no producer for in this test. */
	type More = { depth?: 8 | 16; handle?: Partial<MediaHandle>; movie?: Buffer; transparent?: boolean };
	function planned(commands: Scene['commands'], start: number, count = 1, scale = 1, more: More = {}) {
		const files = new Map<string, string>();
		const asset = (kind: 'image' | 'video', file: string, w: number, h: number) =>
			fxAsset({ base: 'http://x', dir } as never, kind, file, w, h);
		const doc = goldenSnapshot(
			commands({ card: 'card.png', tile: 'tile.png', video: 'golden.webm', asset }),
			{
				resolveMedia: (a) => {
					files.set(a.id, a.originalName);
					return {
						url: '',
						proxyUrl: null,
						kind: a.kind,
						width: GW,
						height: GH,
						durationFlicks: a.probe.durationFlicks,
						hasAudio: false,
						rotation: 0,
						...more.handle,
					};
				},
				resolveFont: () => 'x',
			},
		);
		const range = planRange(doc, {
			start,
			end: start + count,
			scale,
			bakes: noBakes,
			depth: more.depth,
			transparent: more.transparent,
		});
		const pictures: Pictures = {};
		for (const { source, index } of range.frames.flatMap((f) => f.sources)) {
			const s = range.tables.sources[source]!;
			if (s.kind === 'image')
				pictures[source] = picture(files.get(s.mediaId) === 'card.png' ? goldenCard() : goldenTile());
			else if (s.kind === 'video')
				pictures[`${source}:${index}`] = picture(
					rgba8(GW, GH, (more.movie ?? movie).subarray(index * GW * GH * 4, (index + 1) * GW * GH * 4)),
				);
		}
		return { range, pictures };
	}
	async function frameOf(commands: Scene['commands'], frame: number, scale = 1, more: More = {}) {
		const { range, pictures } = planned(commands, frame, 1, scale, more);
		const record = range.frames[0]!;
		const without = record.unsupported.map((u) => u.feature);
		if (without.length) return { without };
		const [image] = await draw(range, pictures, !!more.transparent);
		return { without, image: image!, passes: record.passes.length };
	}

	// The display transform of the Program monitor is applied to the finished frame, outside the program.
	for (const scene of SCENES)
		it.runIf(!scene.options?.isPreview && (HAS_FFMPEG || !MOVIE.has(scene.name)))(
			`${scene.name}: ${scene.covers}`,
			async () => {
				const transparent = !!scene.options?.transparentBackground;
				const { without, image } = await frameOf(scene.commands, scene.frame, 1, { transparent });
				expect([...new Set(without)]).toEqual(BAKED[scene.name] ?? []);
				if (!image) return;
				const golden = premultiplied(
					decodePng(readFileSync(join(here, 'goldens/scenes', `${scene.name}.png`))),
				);
				const d = diffImages(image, golden);
				const t = LOOSER[scene.name] ?? Tolerance.GL;
				expect(Tolerance.accepts(t, d), `${formatDiff(d)} (needs ${Tolerance.format(t)})`).toBe(true);
			},
		);

	// Program monitor: @jasper/preview keeps results between frames, draws onto bases and reuses targets.
	it.each(
		SCENES.filter((s) => !s.options?.isPreview && !BAKED[s.name] && (HAS_FFMPEG || !MOVIE.has(s.name))).map(
			(s) => [s.name, s] as const,
		),
	)("%s: the preview's executor gives exactly these pictures, frame after frame", async (_, scene) => {
		const { range, pictures } = planned(scene.commands, scene.frame, 4);
		const bytes = Buffer.from(encodeRange(range)).toString('base64');
		const [plain, kept] = await page.evaluate(([b, p]) => [runFrames(b, p), runPreview(b, p)], [
			bytes,
			pictures,
		] as const);
		expect(kept!.map((px, i) => px === plain![i])).toEqual([true, true, true, true]);
	});

	const cmd = (c: Record<string, unknown>) => c as unknown as Command;
	type Fx = [effectId: string, params: Record<string, unknown>];
	/** The tile on black, turned and reduced, with effects. */
	const layer =
		(effects: readonly Fx[], scale: number, walls: boolean): Scene['commands'] =>
		(m) => [
			cmd({ type: 'media.register', ref: '$m', asset: m.asset('image', m.tile, GW, GH) }),
			cmd({ type: 'clip.place', source: { mediaId: '$m' }, at: 0, tracks: { video: 'V1' }, ref: '$t' }),
			cmd({ type: 'param.set', target: ['clip', '$t', 'transform', 'scale'], value: scale }),
			cmd({ type: 'param.set', target: ['clip', '$t', 'transform', 'rotation'], value: 11 }),
			...effects.flatMap(([effectId, params], i) => [
				cmd({ type: 'effect.add', target: { clipId: '$t' }, effectId, ref: `$e${i}` }),
				...Object.entries(params).map(([k, value]) =>
					cmd({ type: 'param.set', target: ['effect', `$e${i}`, k], value }),
				),
				...(effectId === WALL[0] && !walls
					? [cmd({ type: 'effect.setEnabled', effectInstanceId: `$e${i}`, enabled: false })]
					: []),
			]),
		];
	const TRANSFORM: Fx = [
		'jasper.transform',
		{ position: [0.55, 0.45], anchorPoint: [0.4, 0.6], scaleHeight: 85, rotation: -25, opacity: 80 },
	];
	const SHAKE: Fx = [
		'jasper.s.shake',
		{ wrapX: 'no', wrapY: 'no', amplitude: 1, tiltRandAmp: 1, zRandAmp: 0.3, zDist: 1.1 },
	];
	const FLIP: Fx = ['jasper.flip-horizontal', {}];
	const SHADOW: Fx = ['jasper.drop-shadow', { distance: 20, softness: 30, opacity: 90 }];
	// Leaves every pixel as it is, and the planner does not know: what is around it cannot be joined or reduced.
	const WALL: Fx = ['jasper.edge-feather', { amount: 0 }];

	it.each([
		['a Transform and a shake', [TRANSFORM, SHAKE], 70],
		['a flip and a Transform', [FLIP, TRANSFORM], 70],
		['a shake of a reduced layer with a shadow', [SHAKE, SHADOW], 24],
	] as const)('%s give the same picture in fewer or smaller passes', async (_, effects, scale) => {
		const list = [WALL, ...effects.flatMap((e) => [e, WALL])];
		const joined = await frameOf(layer(list, scale, false), 7);
		const apart = await frameOf(layer(list, scale, true), 7);
		expect(joined.passes!).toBeLessThan(apart.passes!);
		const d = diffImages(joined.image!, apart.image!);
		expect(d.psnr, formatDiff(d)).toBeGreaterThan(44);
		expect(d.p99, formatDiff(d)).toBeLessThanOrEqual(6);
	});

	it.each(['transform-opacity', 'crop-corner-pin', 'masks', 'nest', 'fx-blur-sharpen', 'adjustment-layer'])(
		'%s at half size is the full picture reduced',
		async (name) => {
			const scene = SCENES.find((s) => s.name === name)!;
			const full = (await frameOf(scene.commands, scene.frame)).image!;
			const small = (await frameOf(scene.commands, scene.frame, 0.5)).image!;
			const d = diffImages(small, halved(full));
			expect(d.psnr, formatDiff(d)).toBeGreaterThan(45);
		},
	);

	it.each(['lumetri', 'blend-css-1', 'fx-blur-sharpen', 'transition-cross-dissolve', 'three-d'])(
		'%s with 16 bits between passes is the same picture',
		async (name) => {
			const scene = SCENES.find((s) => s.name === name)!;
			const shallow = (await frameOf(scene.commands, scene.frame)).image!;
			const deep = (await frameOf(scene.commands, scene.frame, 1, { depth: 16 })).image!;
			const d = diffImages(deep, shallow);
			expect(d.maxAbs, formatDiff(d)).toBeLessThanOrEqual(4);
			expect(d.psnr, formatDiff(d)).toBeGreaterThan(50);
		},
	);

	it('takes the colour a file was premultiplied over out of it', async () => {
		// A ramp of alpha over white: red where it is opaque.
		const px = Buffer.alloc(GW * GH * 4);
		for (let i = 0; i < GW * GH; i++) {
			const a = i % GW;
			px.set([255, 255 - a, 255 - a, a], i * 4);
		}
		const video: Scene['commands'] = (m) => [
			cmd({ type: 'media.register', ref: '$m', asset: m.asset('video', m.video, GW, GH) }),
			cmd({ type: 'clip.place', source: { mediaId: '$m' }, at: 0, tracks: { video: 'V1' } }),
		];
		const at = async (invert: boolean) => {
			const alpha = { mode: 'premultiplied' as const, matte: [1, 1, 1] as [number, number, number], invert };
			const { image } = await frameOf(video, 0, 1, { movie: px, handle: { alpha: true, pixel: { alpha } } });
			return [0, 1, 128, 255].map((x) => [...image!.data.subarray(x * 4, x * 4 + 3)]);
		};
		expect(await at(false)).toEqual([
			[0, 0, 0],
			[1, 0, 0],
			[128, 0, 0],
			[255, 0, 0],
		]);
		expect(await at(true)).toEqual([
			[0, 0, 0],
			[254, 0, 0],
			[127, 0, 0],
			[0, 0, 0],
		]);
	});
});

function premultiplied(p: Rgba8): Rgba8 {
	const out = rgba8(p.width, p.height, p.data.slice());
	for (let i = 0; i < out.data.length; i++)
		if (i % 4 !== 3) out.data[i] = Math.round((out.data[i]! * out.data[i | 3]!) / 255);
	return out;
}

/** Each pixel the mean of four. */
function halved(p: Rgba8): Rgba8 {
	const out = rgba8(p.width / 2, p.height / 2);
	for (let i = 0; i < out.data.length; i++) {
		const x = (i >> 2) % out.width;
		const y = Math.floor((i >> 2) / out.width);
		const at = (dx: number, dy: number) => p.data[((2 * y + dy) * p.width + 2 * x + dx) * 4 + (i & 3)]!;
		out.data[i] = Math.round((at(0, 0) + at(1, 0) + at(0, 1) + at(1, 1)) / 4);
	}
	return out;
}
