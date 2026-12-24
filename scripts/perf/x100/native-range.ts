// Writes what `native/render` reads (setup chunk, then a frame range) for frames of a project file:
//   node --import tsx scripts/perf/x100/native-range.ts <project.jasper> <sequenceId> --out <video file | folder>
//       --raster <jasper-raster> --fonts <copy of the font library folder> [--raster-cache <folder>]
//       (--frames 0,41,53 | --from A --to B) [--stills] [--preset 4] [--cq 18] [--codec h264] > range.bin
//   jasper-render render [--lenient 1] < range.bin
// Text is drawn by jasper-raster. Pictures it cannot draw yet are requested without a scene: the renderer refuses them, or
// leaves them out with `--lenient 1`.
import { existsSync, readFileSync, writeSync } from 'node:fs';
import {
	buildRenderSnapshot,
	loadProject,
	type MediaAsset,
	type MediaHandle,
	mediaDecodeHints,
	mediaDisplaySize,
	type RenderVisualClip,
} from '../../../packages/project/src/index.ts';
import { assumedVideoColor, type BakePlanner, prepareRange, type VideoFacts } from '../../../packages/frame-program/src/index.ts';
import { fontRef, rasterKey, rasterPayload, type Scene } from '../../../packages/raster/src/index.ts';
import { FontCatalogService } from '../../../apps/engine/src/fonts/catalog.ts';
import { FontLibrary } from '../../../apps/engine/src/fonts/library.ts';
import { RasterProcess } from '../../../apps/engine/src/raster/process.ts';
import { RangeWriter } from '../../../packages/frame-program/src/transport.ts';

const [file, seq, ...rest] = process.argv.slice(2);
const text = (k: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : undefined);
const num = (k: string, d: number) => (text(k) === undefined ? d : Number(text(k)));
const output = text('--out');
if (!file || !seq || !output) throw new Error('native-range.ts <project.jasper> <sequenceId> --out <path> [options]');

const { document } = loadProject(JSON.parse(readFileSync(file, 'utf8')));
const handle = (a: MediaAsset): MediaHandle => {
	const size = mediaDisplaySize(a);
	return {
		url: `x:${a.id}`,
		proxyUrl: null,
		kind: a.kind,
		width: size?.width ?? null,
		height: size?.height ?? null,
		durationFlicks: null,
		hasAudio: false,
		rotation: 0,
		...mediaDecodeHints(a.probe, 'render'),
	};
};
const [binary, fontDir] = [text('--raster'), text('--fonts')];
if (!binary || !fontDir) throw new Error('--raster and --fonts are needed');
const catalog = new FontCatalogService({}, await FontLibrary.open(fontDir));
const doc = buildRenderSnapshot(document, seq, {
	resolveMedia: handle,
	resolveFont: (font, weight, italic) => catalog.resolve(font.family, weight, italic)?.url ?? null,
});
const files: Record<string, string> = {};
const locate = (scene: Scene) => {
	for (const name of 'fonts' in scene ? scene.fonts : []) {
		const m = /^fallback:(\d+):(\w+)$/.exec(name);
		const url = m && catalog.resolve('Source Sans 3', Number(m[1]), m[2] === 'italic')?.url;
		const file = catalog.filePath(url ? fontRef(url)! : name);
		if (file) files[name] = file;
	}
};
// Everything is measured before planning.
const t0 = performance.now();
type Drawn = { scene: Scene; rect: [number, number, number, number] };
const drawn = new Map<string, Drawn | { refused: string }>();
const wanted: { id: string; scene: Scene }[] = [];
for (const c of doc.videoTracks.flatMap((t) => t.clips)) {
	const s = c.source;
	if ('url' in s || !('text' in s)) continue;
	const p = rasterPayload(c, { fonts: doc.fonts });
	if ('refused' in p || p.kind !== 'still') drawn.set(c.clipId, { refused: 'refused' in p ? p.detail : p.kind });
	else {
		locate(p.scene);
		wanted.push({ id: c.clipId, scene: p.scene });
	}
}
const raster = new RasterProcess({ binary });
const sizes = await raster.measure(wanted.map((w) => ({ scene: w.scene })), { fonts: files });
raster.close();
wanted.forEach(({ id, scene }, i) => {
	const m = sizes[i]!;
	if ('refused' in m) return void drawn.set(id, { refused: m.refused.detail });
	const [x, y, w, h] = m.ink ?? [0, 0, 1, 1];
	const [l, t] = [Math.floor(x) - 1, Math.floor(y) - 1];
	drawn.set(id, { scene, rect: [l, t, Math.ceil(x + w) + 1 - l, Math.ceil(y + h) + 1 - t] });
});
const measured = performance.now() - t0;
const bakes: BakePlanner = {
	picture(clip: RenderVisualClip) {
		const d = drawn.get(clip.clipId);
		if (d && !('refused' in d)) return { producer: 'text', payload: { kind: 'still', scene: d.scene }, rect: d.rect, animated: false };
		console.error(`clip ${clip.clipId}: no picture${d ? ` (${d.refused})` : ''}`);
		const { width, height } = clip.intrinsicBox;
		return { producer: 'html', payload: { clip: clip.clipId }, rect: [0, 0, Math.ceil(width), Math.ceil(height)], animated: true };
	},
	key: rasterKey,
};
const facts = (id: string): VideoFacts | null => {
	const a = document.media[id as keyof typeof document.media] as MediaAsset | undefined;
	const v = a?.probe.streams.find((x) => x.type === 'video');
	if (v?.type !== 'video' || !v.frameRate) return null;
	return { rate: v.frameRate, frames: null, color: assumedVideoColor(v.height) };
};
const list = text('--frames')?.split(',').map(Number);
const start = list ? Math.min(...list) : num('--from', doc.range.start);
const end = list ? Math.max(...list) + 1 : num('--to', doc.range.end);
const range = prepareRange(doc, { start, end, facts, bakes });

const write = (b: Uint8Array) => {
	for (let at = 0; at < b.length; ) at += writeSync(1, b, at);
};
const media = Object.fromEntries(
	Object.values(document.media).flatMap((m) => {
		const l = (m as MediaAsset).locators.find((x) => x.type === 'path' && existsSync(x.path));
		return l?.type === 'path' ? [[(m as MediaAsset).id, l.path]] : [];
	}),
);
const encoder = { codec: text('--codec') ?? 'h264', preset: num('--preset', 4), cq: num('--cq', 18) };
const cache = text('--raster-cache');
const setup = new TextEncoder().encode(
	JSON.stringify({ output, stills: rest.includes('--stills'), encoder, media, raster: { binary, fonts: files, ...(cache ? { cache } : {}) } }),
);
write(new Uint8Array(Uint32Array.of(16, setup.length).buffer));
write(setup);
write(new Uint8Array(-setup.length & 3));
const writer = new RangeWriter(range.tables);
write(writer.head(range.header));
let same = 0;
for (const n of list?.sort((a, b) => a - b) ?? Array.from({ length: end - start }, (_, i) => start + i)) {
	const f = range.frame(n);
	if (f.same) same++;
	for (const c of writer.frame(f)) write(c);
}
write(writer.end());
const t = range.tables;
console.error(`programs ${t.programs.length}, shapes ${t.shapes.length}, sources ${t.sources.length}, bakes ${t.bakes.length}, repeated frames ${same}; ${wanted.length} texts measured in ${measured.toFixed(0)} ms`);
