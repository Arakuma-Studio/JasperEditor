// Writes what `native/render` reads (setup chunk, then a frame range) for frames of a project file:
//   node --import tsx scripts/perf/x100/native-range.ts <project.jasper> <sequenceId> --out <video file | folder>
//       (--frames 0,41,53 | --from A --to B) [--stills] [--preset 4] [--cq 18] [--codec h264] > range.bin
//   jasper-render render --lenient 1 < range.bin
// Text and the other baked pictures are not made here: the renderer draws them as nothing and says so.
import { existsSync, readFileSync, writeSync } from 'node:fs';
import {
	buildRenderSnapshot,
	loadProject,
	type MediaAsset,
	type MediaHandle,
	mediaDecodeHints,
	mediaDisplaySize,
	textContentPad,
} from '../../../packages/project/src/index.ts';
import { assumedVideoColor, type BakePlanner, prepareRange, type VideoFacts } from '../../../packages/frame-program/src/index.ts';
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
const doc = buildRenderSnapshot(document, seq, { resolveMedia: handle, resolveFont: () => null });
const ids = new Map<unknown, number>();
const bakes: BakePlanner = {
	picture(clip) {
		const s = clip.source;
		const p = 'text' in s ? Math.ceil(textContentPad(s.text)) : 0;
		const { width, height } = clip.intrinsicBox;
		return {
			producer: 'text' in s ? 'text' : 'html',
			payload: s,
			rect: [-p, -p, Math.ceil(width) + 2 * p, Math.ceil(height) + 2 * p],
			animated: 'text' in s ? !!(s.animation?.in || s.animation?.out || s.animators?.length) : !('shape' in s),
		};
	},
	key(r) {
		if (!ids.has(r.payload)) ids.set(r.payload, ids.size);
		return `${ids.get(r.payload)}:${r.scale}:${r.frames?.[0]?.local ?? ''}`;
	},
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
const setup = new TextEncoder().encode(JSON.stringify({ output, stills: rest.includes('--stills'), encoder, media }));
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
console.error(`programs ${t.programs.length}, shapes ${t.shapes.length}, sources ${t.sources.length}, bakes ${t.bakes.length}, repeated frames ${same}`);
