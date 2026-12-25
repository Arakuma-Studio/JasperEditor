// jasper-raster through the engine: golden pictures of the style suite, the cache, a process that dies, damaged input and
// the HTTP routes. Needs the binary (`pnpm raster:build`); without it only the refusal is tested.
import { join } from 'node:path';
import { RasterDrawRequestSchema, readRasterPictures } from '@jasper/api';
import { type Scene, sceneKey, scenesOf } from '@jasper/raster';
import { expectGolden, type Rgba8 } from '@jasper/testkit';
import { describeFuzz, jsonTarget } from '@jasper/testkit/fuzz';
import { afterAll, describe, expect, it } from 'vitest';
import { resolveNativeBinary } from '../src/tools/native-binary.ts';
import { closeApps, JSON_H, makeApp, tempAppdir } from './helpers.ts';
import { animations, animators, captions, plainText, shapes, typography } from './raster/cases.ts';
import { drawCase, startRaster } from './raster/draw.ts';
import { media } from './raster/media-cases.ts';

const built = resolveNativeBinary('raster').path !== null;
afterAll(closeApps);

const pick = <T extends { name: string }>(list: T[], names: string[]) =>
	list.filter((c) => names.includes(c.name));

/** Over grey, so that white text shows in the file. */
function onGrey({ width, height, data }: Rgba8): Rgba8 {
	const out = Buffer.alloc(data.length, 255);
	for (let i = 0; i < data.length; i += 4)
		for (let c = 0; c < 3; c++) out[i + c] = Math.round(data[i + c]! + 110 * (1 - data[i + 3]! / 255));
	return { width, height, data: out };
}

describe.skipIf(!built)('jasper-raster', () => {
	const raster = startRaster();
	afterAll(() => raster.close());

	it.each([
		...plainText,
		...typography,
		...captions,
		...shapes,
		...pick(animations, ['slide-up-6', 'blur-6', 'rotate-in-6', 'typewriter-6', 'mask-char']),
		...pick(animators, [
			'jitter',
			'fly-in-3d',
			'bounce-stroked',
			'fade-inside',
			'scramble',
			'camera-3d',
			'blended',
			'moved-axes',
		]),
		...media,
	])('$name looks as it did', async (c) => {
		const { image } = await drawCase(raster, c);
		// Vector instructions of different processors round differently.
		expectGolden(join(__dirname, 'raster', 'golden', `${c.name}.png`), onGrey(image), {
			minPsnr: 50,
			maxAbs: 3,
			p99: 2,
		});
	});

	const scenes = [plainText[5]!, plainText[7]!, animations[0]!, captions[2]!, ...shapes.slice(6), ...media];
	const sceneOf = async (c: (typeof scenes)[number]): Promise<Scene> => (await drawCase(raster, c)).scene;

	let pid: number | null = null;
	describeFuzz('scenes', [
		jsonTarget(
			'a damaged scene is a picture or a reason',
			async () => {
				const seeds = await Promise.all(scenes.map(sceneOf));
				pid = raster.pid;
				return seeds;
			},
			async (input) => {
				const asked = RasterDrawRequestSchema.safeParse({
					pictures: [{ scene: input, scale: 1, rect: [0, 0, 64, 64] }],
				});
				if (!asked.success) return [];
				const scene = asked.data.pictures[0]!.scene as Scene;
				await raster.load([scene]);
				return Promise.all([raster.size(scene), raster.draw({ rect: [0, 0, 64, 64], scale: 1, scene })]);
			},
			undefined,
			{
				check: (r) => {
					for (const x of r as ({ refused: { code: string } } | object)[])
						if ('refused' in x && ['crashed', 'internal'].includes(x.refused.code))
							throw new Error(x.refused.code);
					if (raster.pid !== pid) throw new Error('the process was restarted');
				},
			},
		),
	]);

	it('draws everything although the process is killed on the way', async () => {
		const scene = await sceneOf(plainText[0]!);
		const asked = Array.from({ length: 60 }, (_, i) =>
			raster.draw({ rect: [i, 0, 700, 120], scale: 1, scene }).then((p) => {
				if (i === 3) process.kill(raster.pid!, 'SIGKILL');
				return p;
			}),
		);
		const got = await Promise.all(asked);
		expect(got.every((p) => 'pixels' in p && p.pixels.some((v) => v > 0))).toBe(true);
	});

	it('takes pictures of an earlier run from the disk', async () => {
		const dir = tempAppdir();
		const run = async () => {
			const r = startRaster(dir);
			try {
				return Buffer.from((await drawCase(r, captions[0]!)).image.data);
			} finally {
				r.close();
			}
		};
		const first = await run();
		expect(await run()).toEqual(first);
	});

	it('expands an animation into its different pictures', async () => {
		const c = animations[0]!;
		const p = await drawCase(raster, c);
		const frames = Array.from({ length: 64 }, (_, i) => ({ local: i, content: 0 }));
		const [, , w, h] = p.picture.rect;
		const request = {
			width: w,
			height: h,
			rect: p.picture.rect,
			scale: 1,
			frames,
			payload: p.picture.payload,
		};
		const { pictures, at } = raster.expand(request);
		expect(at).toHaveLength(64);
		expect(pictures.length).toBeLessThan(64);
		const { scenes } = scenesOf(p.picture.payload, [frames[20]!], 1);
		expect(pictures[at[20]!]!.key).toBe(sceneKey(request, scenes[0]!, raster.fonts.id));
	});

	it('serves the preview the pictures of an export', async () => {
		const app = await makeApp();
		const locked = await makeApp({ token: 'raster-test-token', dev: false });
		const { scene, image, picture } = await drawCase(raster, plainText[0]!);
		const post = (a: typeof app, what: string, payload: object) =>
			a.inject({ method: 'POST', url: `/api/raster/${what}`, headers: JSON_H, payload });
		expect((await post(locked, 'draw', {})).statusCode).toBe(401);
		expect((await post(app, 'draw', { pictures: [{ scene: { type: 'film' }, scale: 1 }] })).statusCode).toBe(
			400,
		);

		const missing = { ...scene, fonts: ['nothing/here.woff2'] };
		const r = await post(app, 'draw', {
			pictures: [
				{ scene, scale: 1 },
				{ scene: missing, scale: 1 },
			],
		});
		expect(r.statusCode).toBe(200);
		const body = new Uint8Array(r.rawPayload).buffer;
		const [drawn, refused] = readRasterPictures(body);
		expect(refused).toMatchObject({ refused: { code: 'font-missing' } });
		expect(drawn).toMatchObject({ rect: picture.rect });
		expect(Buffer.from((drawn as { pixels: Uint8Array }).pixels)).toEqual(Buffer.from(image.data));
	});
});

it('says why it cannot draw when the program is missing', async () => {
	const app = await makeApp();
	const before = process.env.JASPER_RASTER;
	process.env.JASPER_RASTER = '/nowhere/jasper-raster';
	try {
		const r = await app.inject({
			method: 'POST',
			url: '/api/raster/measure',
			headers: JSON_H,
			payload: { items: [{ scene: { type: 'draw' } }] },
		});
		expect(r.statusCode).toBe(503);
		expect(r.json()).toMatchObject({ code: 'RASTER_UNAVAILABLE' });
	} finally {
		if (before === undefined) delete process.env.JASPER_RASTER;
		else process.env.JASPER_RASTER = before;
	}
});
