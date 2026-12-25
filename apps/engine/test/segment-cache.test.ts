// The cut rule and the keys of the export segment cache (apps/engine/src/export/segment-cache.ts): every frame of a
// range in exactly one chunk, cuts that an edit does not move elsewhere, and a key that changes with everything that
// decides a chunk's pixels.
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
	type ChunkKeyInput,
	chunkKey,
	type ExportChunk,
	exportChunks,
	SegmentStore,
} from '../src/export/segment-cache.ts';

const FPS = { num: 30, den: 1 };
const policy = { minSec: 2, maxSec: 10 };
type Clip = { id: string; frames: number; gap: number };

/** Render segments of clips one after another (a gap before each). */
function segmentsOf(clips: readonly Clip[], hashOf = (c: Clip) => `h-${c.id}-${c.frames}`) {
	let at = 0;
	return clips.map((c) => {
		const s = {
			startFrame: at + c.gap,
			frames: c.frames,
			hash: hashOf(c),
			clipIds: [c.id],
			mediaIds: [`m-${c.id}`],
			fontIds: [],
		};
		at = s.startFrame + c.frames;
		return s;
	});
}
const clips = fc.array(
	fc.record({ frames: fc.integer({ min: 1, max: 700 }), gap: fc.constantFrom(0, 0, 0, 7, 400) }),
	{ minLength: 1, maxLength: 60 },
);
const named = (list: { frames: number; gap: number }[]): Clip[] =>
	list.map((c, i) => ({ id: `c${i}`, ...c }));
const partsOf = (c: ExportChunk) => JSON.stringify(c.parts);

describe('export chunks', () => {
	it('cover any range exactly once, no longer than the longest chunk', () => {
		fc.assert(
			fc.property(clips, fc.nat(5000), fc.integer({ min: 1, max: 9000 }), (list, start, length) => {
				const range = { start, end: start + length };
				const chunks = exportChunks({ segments: segmentsOf(named(list)), range, fps: FPS, policy });
				let at = range.start;
				for (const c of chunks) {
					expect(c.start).toBe(at);
					expect(c.end - c.start).toBeLessThanOrEqual(300);
					expect(c.parts.reduce((n, p) => n + p.frames, 0)).toBe(c.end - c.start);
					at = c.end;
				}
				expect(at).toBe(range.end);
			}),
		);
	});

	it('an edit inside one clip changes only the chunks that show it', () => {
		fc.assert(
			fc.property(clips, fc.nat(), (list, pick) => {
				const all = named(list);
				const edited = all[pick % all.length]!;
				const plain = segmentsOf(all);
				const changed = segmentsOf(all, (c) => (c === edited ? 'edited' : `h-${c.id}-${c.frames}`));
				const range = { start: 0, end: plain.at(-1)!.startFrame + plain.at(-1)!.frames };
				const before = exportChunks({ segments: plain, range, fps: FPS, policy });
				const after = exportChunks({ segments: changed, range, fps: FPS, policy });
				expect(after.map((c) => [c.start, c.end])).toEqual(before.map((c) => [c.start, c.end]));
				for (const [i, c] of after.entries())
					expect(partsOf(c) !== partsOf(before[i]!)).toBe(c.parts.some((p) => p.hash === 'edited'));
			}),
		);
	});

	it('a clip inserted at the start keeps the chunks further on', () => {
		const list = named(Array.from({ length: 200 }, (_, i) => ({ frames: 20 + ((i * 37) % 90), gap: 0 })));
		const chunksOf = (c: Clip[]) => {
			const segments = segmentsOf(c);
			const end = segments.at(-1)!.startFrame + segments.at(-1)!.frames;
			return exportChunks({ segments, range: { start: 0, end }, fps: FPS, policy });
		};
		const before = new Set(chunksOf(list).map(partsOf));
		const after = chunksOf([{ id: 'new', frames: 47, gap: 0 }, ...list]);
		expect(before.size).toBeGreaterThan(20);
		expect(after.filter((c) => !before.has(partsOf(c))).length).toBeLessThanOrEqual(2);
	});
});

describe('chunk keys', () => {
	const chunk: ExportChunk = {
		start: 0,
		end: 60,
		parts: [{ hash: 'a', offset: 0, frames: 60 }],
		clipIds: ['c1'],
		mediaIds: ['m1'],
		fontIds: ['f1'],
	};
	const base = {
		renderer: 'r1',
		planned: {
			output: { width: 640, crf: 20, frames: 60, encoder: { encoder: 'libx264' } },
			snapshot: { settings: { width: 640 } },
			media: { m1: { record: { mediaKey: 'k', fingerprint: 'p', sizeBytes: 1, mtimeMs: 1 } } },
		},
		fonts: [
			{ fontId: 'f1', face: 'f1|400', sha256: 'x' },
			{ fontId: 'f2', face: 'f2|400', sha256: 'y' },
		],
	} as unknown as ChunkKeyInput;
	const withPlan = (over: object) =>
		({ ...base, planned: { ...base.planned, ...over } }) as unknown as ChunkKeyInput;
	const key = chunkKey(chunk, base);

	it('does not depend on the position, the length of the export or fonts drawn elsewhere', () => {
		expect(chunkKey({ ...chunk, start: 900, end: 960 }, base)).toBe(key);
		expect(chunkKey(chunk, withPlan({ output: { ...base.planned.output, frames: 9999 } }))).toBe(key);
		const other = [base.fonts[0]!, { ...base.fonts[1]!, sha256: 'z' }];
		expect(chunkKey(chunk, { ...base, fonts: other })).toBe(key);
	});

	it.each<[string, ExportChunk, ChunkKeyInput]>([
		['the picture', { ...chunk, parts: [{ hash: 'b', offset: 0, frames: 60 }] }, base],
		['the part of the clip shown', { ...chunk, parts: [{ hash: 'a', offset: 1, frames: 60 }] }, base],
		['the code or a tool', chunk, { ...base, renderer: 'r2' }],
		['a font file', chunk, { ...base, fonts: [{ ...base.fonts[0]!, sha256: 'z' }] }],
		[
			'what a template loads',
			chunk,
			{ ...base, fonts: [...base.fonts, { fontId: null, face: 't', sha256: 'q' }] },
		],
		[
			'another installed font for letters its own lacks',
			chunk,
			{ ...base, installed: new Map([['c1', ['Noto Sans#1']]]) },
		],
		['the quality', chunk, withPlan({ output: { ...base.planned.output, crf: 21 } })],
		[
			'a media file written again',
			chunk,
			withPlan({ media: { m1: { record: { mediaKey: 'k', fingerprint: 'p', sizeBytes: 1, mtimeMs: 2 } } } }),
		],
	])('changes with %s', (_what, c, input) => {
		expect(chunkKey(c, input)).not.toBe(key);
	});
});

describe('segment store', () => {
	const KEY = 'a'.repeat(40);
	const meta = { frames: 3, parameters: 'p', reorder: 0, crc: 0 };
	async function put(store: SegmentStore, bytes: string) {
		const dir = store.partialDir(KEY);
		await mkdir(dir, { recursive: true });
		const file = join(dir, 'picture.mp4');
		await writeFile(file, bytes);
		return store.commit(KEY, file, meta);
	}

	it('renders again what is damaged, and replaces it', async () => {
		const store = new SegmentStore(await mkdtemp(join(tmpdir(), 'segments-')));
		const first = await put(store, 'whole');
		expect(await store.get(KEY, 3)).toEqual(first);
		expect(await store.get(KEY, 4)).toBeNull();
		await writeFile(first.file, 'cut');
		expect(await store.get(KEY, 3)).toBeNull();
		const next = await put(store, 'whole again');
		expect(await store.get(KEY, 3)).toEqual(next);
		await store.drop(next.file);
		expect(await store.get(KEY, 3)).toBeNull();
	});
});
