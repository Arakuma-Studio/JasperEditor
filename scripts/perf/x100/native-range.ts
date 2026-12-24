// Writes what `native/render` reads (setup chunk, then a frame range) for frames of a project file:
//   node --import tsx scripts/perf/x100/native-range.ts <project.jasper> <sequenceId> --out <video file | folder>
//       --raster <jasper-raster> --fonts <copy of the font library folder> [--raster-cache <folder>]
//       (--frames 0,41,53 | --from A --to B) [--stills] [--preset 4] [--cq 18] [--codec h264] > range.bin
//   jasper-render render [--lenient 1] < range.bin
// Text is drawn by jasper-raster. Pictures it cannot draw yet are requested without a scene: the renderer refuses them, or
// leaves them out with `--lenient 1`.
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { FontCatalogService } from '../../../apps/engine/src/fonts/catalog.ts';
import { FontLibrary } from '../../../apps/engine/src/fonts/library.ts';
import { FileHashCache } from '../../../apps/engine/src/layer-bake/key.ts';
import { RasterFonts } from '../../../apps/engine/src/raster/fonts.ts';
import { RasterService } from '../../../apps/engine/src/raster/service.ts';
import {
	assumedVideoColor,
	type BakePlanner,
	prepareRange,
	type VideoFacts,
} from '../../../packages/frame-program/src/index.ts';
import { RangeWriter } from '../../../packages/frame-program/src/transport.ts';
import {
	buildRenderSnapshot,
	canonicalJson,
	hash128,
	loadProject,
	type MediaAsset,
	type MediaHandle,
	mediaDecodeHints,
	mediaDisplaySize,
	type RenderVisualClip,
} from '../../../packages/project/src/index.ts';

const [file, seq, ...rest] = process.argv.slice(2);
const text = (k: string) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : undefined);
const num = (k: string, d: number) => (text(k) === undefined ? d : Number(text(k)));
const output = text('--out');
if (!file || !seq || !output)
	throw new Error('native-range.ts <project.jasper> <sequenceId> --out <path> [options]');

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
// Everything is measured before planning.
const t0 = performance.now();
const raster = new RasterService({
	fonts: new RasterFonts(catalog, new FileHashCache()),
	cacheDir: null,
	binary,
});
const drawn = await raster.planner(doc);
raster.close();
const measured = performance.now() - t0;
const bakes: BakePlanner = {
	...drawn,
	picture(clip: RenderVisualClip) {
		const p = drawn.picture(clip);
		if (!('refused' in p)) return p;
		console.error(`clip ${clip.clipId}: ${p.refused}`);
		const { width, height } = clip.intrinsicBox;
		return {
			producer: 'html',
			payload: { clip: clip.clipId },
			rect: [0, 0, Math.ceil(width), Math.ceil(height)],
			animated: true,
		};
	},
	key: (r) => (r.producer === 'html' ? hash128(canonicalJson([r.payload, r.scale, r.frames])) : drawn.key(r)),
	distinct: (payload, frames) =>
		'clip' in (payload as object) ? frames.map((_, i) => i) : drawn.distinct!(payload, frames),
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
const chunk = (kind: number, json: unknown) => {
	const b = new TextEncoder().encode(JSON.stringify(json));
	write(new Uint8Array(Uint32Array.of(kind, b.length).buffer));
	write(b);
	write(new Uint8Array(-b.length & 3));
};
chunk(16, {
	output,
	stills: rest.includes('--stills'),
	encoder,
	media,
	raster: { binary, fonts: drawn.fonts, ...(cache ? { cache } : {}) },
});
const writer = new RangeWriter(range.tables);
write(writer.head(range.header));
let [same, told] = [0, 0];
for (const n of list?.sort((a, b) => a - b) ?? Array.from({ length: end - start }, (_, i) => start + i)) {
	const f = range.frame(n);
	if (f.same) same++;
	for (; told < range.tables.bakes.length; told++) {
		const b = range.tables.bakes[told]!;
		if (b.producer !== 'html') chunk(19, { key: b.key, ...raster.expand(b) });
	}
	for (const c of writer.frame(f)) write(c);
}
write(writer.end());
const t = range.tables;
console.error(
	`programs ${t.programs.length}, shapes ${t.shapes.length}, sources ${t.sources.length}, bakes ${t.bakes.length}, repeated frames ${same}; texts measured in ${measured.toFixed(0)} ms`,
);
