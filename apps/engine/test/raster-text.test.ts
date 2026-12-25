// What decides the pictures of a text besides its own data: expressions, and the fonts of this computer.
import { bindSnapshotExpressions, loadExpressionEngine } from '@jasper/expressions';
import { buildRenderSnapshot, type RenderSnapshot } from '@jasper/project';
import { type Scene, sceneKey, scenesOf } from '@jasper/raster';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FontCatalogService } from '../src/fonts/catalog.ts';
import { resolveNativeBinary } from '../src/tools/native-binary.ts';
import { coreServices } from '../src/tools/services.ts';
import { closeApps, DocBuilder, makeApp } from './helpers.ts';
import { startRaster } from './raster/draw.ts';

const catalog = new FontCatalogService({});

/** A two-second text, after `commands` on it (`$t`). */
function documentOf(text: string, commands: object[] = []): DocBuilder {
	const d = new DocBuilder();
	const add = { type: 'clip.addText', at: 0, duration: 60, track: 'V1', content: { text }, ref: '$t' };
	d.tx([add, ...commands]);
	return d;
}

const snapshotOf = ({ doc, seqId }: DocBuilder): RenderSnapshot =>
	buildRenderSnapshot(doc, seqId, {
		resolveMedia: () => null,
		resolveFont: (font, weight, italic) => catalog.resolve(font.family, weight, italic)?.url ?? null,
	});

describe.skipIf(resolveNativeBinary('raster').path === null)('texts of the rasteriser', () => {
	const raster = startRaster();
	beforeAll(() => loadExpressionEngine());
	afterAll(() => raster.close());
	afterAll(closeApps);

	const planned = async (snap: RenderSnapshot) => {
		const clip = snap.videoTracks.flatMap((t) => t.clips)[0]!;
		return { p: await raster.picture(clip, snap), planner: await raster.planner(snap), clip };
	};
	const sceneAt = async (snap: RenderSnapshot, local: number): Promise<Scene> => {
		const { p } = await planned(snap);
		if ('refused' in p) throw new Error(`${p.refused}: ${p.detail}`);
		return scenesOf(p.payload, [{ local, content: 0 }], 1).scenes[0]!;
	};

	it('draws what a Source Text expression answers at each frame', async () => {
		const counted = documentOf('0', [
			{
				type: 'expression.set',
				target: ['clip', '$t', 'text', 'content'],
				text: '"" + Math.floor(time * 10)',
			},
		]);
		expect(await sceneAt(snapshotOf(counted), 45)).toMatchObject({ blocks: [{ text: '15' }] });
		// A snapshot that travelled has its expressions' text only, until somebody binds them again.
		const travelled = structuredClone(snapshotOf(counted));
		expect((await planned(travelled)).p).toMatchObject({ refused: 'expression' });
		expect(await sceneAt(bindSnapshotExpressions(travelled), 45)).toMatchObject({ blocks: [{ text: '15' }] });
	});

	it('moves letters as the expression of a selector says', async () => {
		const faded = documentOf('abcd', [
			{ type: 'textAnimator.add', clipId: '$t', properties: ['opacity'], ref: '$a' },
			{
				type: 'param.set',
				target: ['clip', '$t', 'textAnimators', '$a', 'properties', 'opacity'],
				value: 0,
			},
			{ type: 'textSelector.add', clipId: '$t', animatorId: '$a', kind: 'expression', ref: '$s' },
			{
				type: 'expression.set',
				target: ['clip', '$t', 'textAnimators', '$a', 'selectors', '$s', 'amount'],
				text: 'time < 1 ? 0 : 100 * textIndex / textTotal',
			},
		]);
		const snap = snapshotOf(faded);
		const opacities = async (local: number) => {
			const s = await sceneAt(snap, local);
			return s.type === 'units' ? s.units.map((u) => u.opacity) : [];
		};
		expect(await opacities(0)).toEqual([1, 1, 1, 1]);
		expect(await opacities(45)).toEqual([0.75, 0.5, 0.25]);
	});

	it('names the installed font of a letter the document has none for, and draws with no other', async () => {
		const { p, planner, clip } = await planned(snapshotOf(documentOf('a \u{13080}')));
		if ('refused' in p) throw new Error(p.detail);
		const names = planner.installed.get(clip.clipId)!;
		expect(names).toHaveLength(1);
		const r = { width: 40, height: 40, rect: p.rect, scale: 1 };
		const [scene] = scenesOf(p.payload, null, 1).scenes as [Scene & { installed: string[] }];
		expect(scene.installed).toEqual(names);
		const other = { ...scene, installed: ['Another font#0'] };
		expect(sceneKey(r, other, raster.fonts.id)).not.toBe(sceneKey(r, scene, raster.fonts.id));
		await raster.load([scene]);
		expect(await raster.draw({ ...r, scene })).toHaveProperty('pixels');
		expect(await raster.draw({ ...r, scene: other })).toMatchObject({ refused: { code: 'installed-font' } });
	});

	it('an export says that another computer may draw a text differently', async () => {
		const app = await makeApp();
		const warned = async (text: string) => {
			const d = documentOf(text);
			const { plan } = await coreServices(app).exports.plan({
				envelope: d.envelope(),
				sequenceId: d.seqId,
				settings: { range: { type: 'entire' }, container: 'mp4', videoOnly: true } as never,
			});
			return plan.warnings.filter((w) => ['INSTALLED_FONT', 'MISSING_CHARACTERS'].includes(w.code)).length;
		};
		expect(await warned('plain')).toBe(0);
		// Which of the two depends on this computer.
		expect(await warned('a \u{13080}')).toBe(1);
	});
});
