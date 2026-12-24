// Writes what `native/render` reads (setup chunk, then a frame range) for frames of a project file:
//   node --import tsx scripts/perf/x100/native-range.ts <project.jasper> <sequenceId> --out <video file | folder>
//       --raster <jasper-raster> --fonts <copy of the font library folder> [--raster-cache <folder>]
//       [--browser <chrome-headless-shell> --bundles <folder> --captures <folder>]
//       (--frames 0,41,53 | --from A --to B) [--stills] [--cuts 120,360] [--scale 0.5] [--preset 4] [--cq 18] [--codec h264] [--encoder '{"bFrames":3}']
//       [--setup '{"depth":10,"color":{"matrix":9}}'] > range.bin
//   jasper-render render [--lenient 1] < range.bin
// Text is drawn by jasper-raster. Compositions are captured by the browser of `--browser` into `--captures <folder>`, from
// bundles in `--bundles <folder>`; without these, and for what neither can draw, a picture is requested and never given:
// the renderer refuses it, or leaves it out with `--lenient 1`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FontCatalogService } from '../../../apps/engine/src/fonts/catalog.ts';
import { FontLibrary } from '../../../apps/engine/src/fonts/library.ts';
import { FileHashCache } from '../../../apps/engine/src/layer-bake/key.ts';
import { RasterFonts } from '../../../apps/engine/src/raster/fonts.ts';
import { RasterService } from '../../../apps/engine/src/raster/service.ts';
import { bakeFrames } from '../../../apps/engine/src/web-capture/baked.ts';
import { type CaptureRequest, WebCaptureService } from '../../../apps/engine/src/web-capture/service.ts';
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
const pages = new Map<string, RenderVisualClip>();
const bakes: BakePlanner = {
	...drawn,
	picture(clip: RenderVisualClip) {
		const p = drawn.picture(clip);
		if (!('refused' in p)) return p;
		if (!pages.has(clip.clipId)) console.error(`clip ${clip.clipId}: ${p.refused}`);
		pages.set(clip.clipId, clip);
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
/** What the setup says besides the options below. */
const setup = JSON.parse(text('--setup') ?? '{}');
const range = prepareRange(doc, {
	start,
	end,
	facts,
	bakes,
	scale: num('--scale', 1),
	depth: setup.depth > 8 ? 16 : 8,
});

// Not `writeSync`: a full pipe refuses it, and the captures need the event loop.
const write = (b: Uint8Array) => void process.stdout.write(Buffer.from(b));
const media = Object.fromEntries(
	Object.values(document.media).flatMap((m) => {
		const l = (m as MediaAsset).locators.find((x) => x.type === 'path' && existsSync(x.path));
		return l?.type === 'path' ? [[(m as MediaAsset).id, l.path]] : [];
	}),
);
const encoder = {
	codec: text('--codec') ?? 'h264',
	...(text('--preset') ? { preset: num('--preset', 4) } : {}),
	cq: num('--cq', 18),
	...JSON.parse(text('--encoder') ?? '{}'),
};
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
	...(text('--cuts') ? { cuts: text('--cuts')!.split(',').map(Number) } : {}),
	encoder,
	media,
	raster: { binary, fonts: drawn.fonts, ...(cache ? { cache } : {}) },
	...setup,
});
const [browser, bundles, captures] = [text('--browser'), text('--bundles'), text('--captures')];
const capture =
	browser && bundles && captures
		? new WebCaptureService({
				dir: captures,
				browser: async () => ({ executable: browser, controlled: true, gl: text('--gl') ?? null }),
				log: (l) => console.error(l),
			})
		: null;
/** What to capture for a requested picture; null = not a page. */
const pageOf = (clip: RenderVisualClip | undefined): Omit<CaptureRequest, 'spans'> | null => {
	const c = clip && 'composition' in clip.source ? clip.source.composition : null;
	if (!c?.bundle || !c.info || !bundles) return null;
	const dir = join(bundles, c.bundle.hash);
	const fps = range.header.fps.num / range.header.fps.den;
	return {
		source: c.bundle.html
			? { kind: 'html', dir, contentHash: c.bundle.hash, ...c.bundle.html }
			: {
					kind: 'remotion',
					dir,
					contentHash: c.bundle.hash,
					compositionId: c.compositionId,
					inputProps: c.props,
				},
		...c.canvas,
		fps: range.header.fps,
		frameCount: Math.max(1, Math.round((c.info.durationInFrames * fps) / c.info.fps)),
	};
};
const writer = new RangeWriter(range.tables);
write(writer.head(range.header));
let [same, told, waited] = [0, 0, 0];
/** Pictures being captured, by the sequence frame that shows them. */
const missing = new Map<number, number>();
const captured: Promise<void>[] = [];
const frames = list?.sort((a, b) => a - b) ?? Array.from({ length: end - start }, (_, i) => start + i);
const ready: ReturnType<typeof range.frame>[] = [];
let wake = () => {};
// Planning runs ahead of the captures; a frame goes to the renderer once its pictures can be read.
const flush = () => {
	while (ready.length && !missing.get(frames[waited]!)) {
		for (const c of writer.frame(ready.shift()!)) write(c);
		waited++;
	}
};
for (const n of frames) {
	const f = range.frame(n);
	if (f.same) same++;
	for (; told < range.tables.bakes.length; told++) {
		const b = range.tables.bakes[told]!;
		if (b.producer !== 'html') {
			chunk(19, { key: b.key, ...raster.expand(b) });
			continue;
		}
		const clip = pages.get(b.clipId);
		const page = pageOf(clip);
		if (!capture || !page || !clip) continue;
		const shown = (index: number) => clip.start + (b.frames?.[index]?.local ?? 0);
		const left = new Set((b.frames ?? [0]).map((_, i) => i));
		for (const i of left) missing.set(shown(i), (missing.get(shown(i)) ?? 0) + 1);
		const arrived = (i: number) => {
			if (left.delete(i)) missing.set(shown(i), missing.get(shown(i))! - 1);
		};
		captured.push(
			bakeFrames(capture, b, page, (m) => {
				chunk(18, m);
				if ('error' in m) for (const i of [...left]) arrived(i);
				else for (const p of m.pictures) arrived(p.index);
				wake();
			}),
		);
	}
	ready.push(f);
	flush();
	if (captured.length && n % 32 === 0) await new Promise((r) => setImmediate(r));
}
const planned = performance.now() - t0;
while (ready.length) {
	const more = new Promise<void>((r) => (wake = r));
	flush();
	if (ready.length) await more;
}
write(writer.end());
await Promise.all(captured);
await capture?.stop();
const t = range.tables;
console.error(
	`programs ${t.programs.length}, shapes ${t.shapes.length}, sources ${t.sources.length}, bakes ${t.bakes.length}, repeated frames ${same}; texts measured in ${measured.toFixed(0)} ms, planned after ${planned.toFixed(0)} ms, all given after ${(performance.now() - t0).toFixed(0)} ms`,
);
