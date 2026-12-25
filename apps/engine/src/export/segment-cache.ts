// Encoded picture segments of exports, reused between exports (docs/wp-notes/export-segment-cache.md). The sequence is
// cut into chunks of ≈ 2–10 s at places that depend only on what is near them, each chunk is encoded on its own (it
// starts with a key frame) and kept under a content address, and the file is joined by stream copy: an export after an
// edit renders the chunks the edit touched and copies the rest, and a cancelled or failed one keeps what it finished.
//
//   <appdir>/cache/export-segments/<key40>/{picture.mp4|mov, meta.json}
//
// The address covers everything that decides a chunk's bytes: the render hashes of the segments it shows
// (`previewSegments`: the document's side), the files behind them (media size and time, font bytes), the picture
// settings of the output and the identity of what draws (code, compositions bundle, browser, FFmpeg). Nothing is
// invalidated in place; the cache service evicts by age, size and least recent use.
import { createHash, randomBytes } from 'node:crypto';
import { open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
	canonicalJson,
	hash128,
	type RenderPreviewSegment,
	type RenderVisualClip,
	trackMatteTracksOf,
} from '@jasper/project';
import { z } from 'zod';
import { clipsOf } from '../raster/planner.ts';
import { fsyncDir } from '../tools/fs.ts';
import type { OutputSpec, PlannedExport } from './planner.ts';

/** Bumped when the cut rule, the key or the file layout changes. */
const SEGMENT_CACHE_VERSION = 2;

/** Shortest and longest chunk aimed at, and the shortest export cut into chunks (seconds of the sequence). */
export type SegmentCachePolicy = { minSec: number; maxSec: number; fromSec: number };

/**
 * `JASPER_EXPORT_SEGMENT_CACHE`: `0` renders every export whole, `<min>-<max>` cuts every export into chunks of that
 * many seconds (default 2–10, exports of 10 s and more). A fixed number of segments (`JASPER_EXPORT_SEGMENTS`) asks for
 * that cut instead.
 */
export function segmentCachePolicyFromEnv(
	env: Record<string, string | undefined> = process.env,
): SegmentCachePolicy | null {
	const v = env.JASPER_EXPORT_SEGMENT_CACHE;
	const fixed = env.JASPER_EXPORT_SEGMENTS;
	if (v === '0' || (fixed && fixed !== 'auto')) return null;
	const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(v ?? '');
	if (m && Number(m[1]) > 0 && Number(m[2]) >= Number(m[1]))
		return { minSec: Number(m[1]), maxSec: Number(m[2]), fromSec: 0 };
	return { minSec: 2, maxSec: 10, fromSec: 10 };
}

/** Frames of one render segment (`hash`; null = nothing is drawn) shown in a chunk, from `offset` in that segment. */
type ChunkPart = { hash: string | null; offset: number; frames: number };
export type ExportChunk = {
	start: number;
	end: number;
	parts: ChunkPart[];
	clipIds: string[];
	mediaIds: string[];
	fontIds: string[];
};

type Span = { start: number; end: number };
type Segment = Pick<
	RenderPreviewSegment,
	'startFrame' | 'frames' | 'hash' | 'clipIds' | 'mediaIds' | 'fontIds'
>;

/**
 * The chunks of `range`. A boundary between two render segments is a cut when its rank (a hash of the clips on both
 * sides, which an edit inside a clip does not change) is the lowest within the shortest chunk length around it: that is
 * decided by its neighbourhood alone, so an insert, a trim or a ripple moves no cut further away. Stretches longer than
 * the longest chunk are cut again the same way, or at fixed distances from their start inside one long segment. The
 * cuts are those of the whole sequence, whatever the range, plus `forced` ones.
 */
export function exportChunks(o: {
	segments: readonly Segment[];
	range: Span;
	fps: { num: number; den: number };
	forced?: readonly number[];
	policy: Pick<SegmentCachePolicy, 'minSec' | 'maxSec'>;
}): ExportChunk[] {
	const { segments, range } = o;
	const rate = o.fps.num / o.fps.den;
	const min = Math.max(1, Math.round(o.policy.minSec * rate));
	const max = Math.max(2 * min, Math.round(o.policy.maxSec * rate));
	const last = segments.at(-1);
	const end = Math.max(range.end, last ? last.startFrame + last.frames : 0);

	const bounds: { at: number; rank: string }[] = [];
	const ids = (s: Segment | undefined) => (s ? s.clipIds.join(',') : '');
	const bound = (at: number, before: Segment | undefined, after: Segment | undefined) => {
		if (at > 0 && at < end) bounds.push({ at, rank: hash128(`${ids(before)}|${ids(after)}`) });
	};
	for (const [i, s] of segments.entries()) {
		const prev = segments[i - 1];
		const next = segments[i + 1];
		const stop = s.startFrame + s.frames;
		bound(s.startFrame, prev && prev.startFrame + prev.frames === s.startFrame ? prev : undefined, s);
		// (a segment followed by a gap; one that touches the next is that one's start)
		if (!next || next.startFrame > stop) bound(stop, s, undefined);
	}

	const cuts = new Set<number>([0, end]);
	let lo = 0;
	let hi = 0;
	for (const [i, b] of bounds.entries()) {
		while (bounds[lo]!.at <= b.at - min) lo++;
		while (hi < bounds.length && bounds[hi]!.at < b.at + min) hi++;
		let lowest = true;
		for (let k = lo; k < hi && lowest; k++)
			if (k !== i && (bounds[k]!.rank < b.rank || (bounds[k]!.rank === b.rank && k < i))) lowest = false;
		if (lowest) cuts.add(b.at);
	}
	for (const f of o.forced ?? []) if (f > 0 && f < end) cuts.add(f);

	const sorted = [...cuts].sort((a, b) => a - b);
	const spans: Span[] = [];
	const todo: Span[] = sorted
		.slice(1)
		.map((e, i) => ({ start: sorted[i]!, end: e }))
		.reverse();
	let from = 0;
	while (todo.length) {
		const s = todo.pop()!;
		if (s.end - s.start <= max) {
			spans.push(s);
			continue;
		}
		while (from < bounds.length && bounds[from]!.at < s.start + min) from++;
		let best: { at: number; rank: string } | null = null;
		for (let k = from; k < bounds.length && bounds[k]!.at <= s.end - min; k++)
			if (!best || bounds[k]!.rank < best.rank) best = bounds[k]!;
		const at = best?.at ?? Math.min(s.start + max, s.end - min);
		todo.push({ start: at, end: s.end }, { start: s.start, end: at });
	}

	const out: ExportChunk[] = [];
	let first = 0;
	for (const s of spans) {
		const start = Math.max(s.start, range.start);
		const stop = Math.min(s.end, range.end);
		if (stop <= start) continue;
		const parts: ChunkPart[] = [];
		const media = new Set<string>();
		const fonts = new Set<string>();
		const clips = new Set<string>();
		let at = start;
		while (first < segments.length && segments[first]!.startFrame + segments[first]!.frames <= start) first++;
		for (let k = first; k < segments.length && segments[k]!.startFrame < stop; k++) {
			const g = segments[k]!;
			const a = Math.max(start, g.startFrame);
			const b = Math.min(stop, g.startFrame + g.frames);
			if (a > at) parts.push({ hash: null, offset: 0, frames: a - at });
			parts.push({ hash: g.hash, offset: a - g.startFrame, frames: b - a });
			for (const id of g.mediaIds) media.add(id);
			for (const id of g.fontIds) fonts.add(id);
			for (const id of g.clipIds) clips.add(id);
			at = b;
		}
		if (at < stop) parts.push({ hash: null, offset: 0, frames: stop - at });
		const [clipIds, mediaIds, fontIds] = [clips, media, fonts].map((s) => [...s].sort()) as [
			string[],
			string[],
			string[],
		];
		out.push({ start, end: stop, parts, clipIds, mediaIds, fontIds });
	}
	return out;
}

/** The output settings that decide the encoded picture (not its length, its sound or how the encoder was chosen). */
export function pictureSettings(o: OutputSpec): unknown {
	const {
		frames: _frames,
		durationSec: _duration,
		audioChannels: _channels,
		audioBitrateKbps: _bitrate,
		audioSampleRate: _rate,
		audioPcm: _pcm,
		normalize: _normalize,
		videoOnly: _videoOnly,
		encoder,
		...picture
	} = o;
	return {
		...picture,
		encoder: encoder && {
			encoder: encoder.encoder,
			codec: encoder.codec,
			container: encoder.container,
			rateControl: encoder.rateControl,
		},
	};
}

/** What a chunk's key is made of besides its parts. */
export type ChunkKeyInput = {
	/** Identity of the code and tools that draw and encode (`RangeRenderer.id`). */
	renderer: string;
	planned: Pick<PlannedExport, 'output' | 'snapshot' | 'media'>;
	/** The files behind the sequence's font faces; `fontId` null = in every key (what templates load). */
	fonts: readonly { fontId: string | null; face: string; sha256: string | null }[];
	/** Fonts of this computer that draw letters those lack, by clip of the sequence, named with their content. */
	installed?: ReadonlyMap<string, readonly string[]>;
	/** How the chunk is drawn when not by the native composite (a routed span). */
	route?: string;
};

/** `PlannedExport.installedFonts` by clip of the sequence itself: a nest draws with those of the clips inside it. */
export function installedByClip(
	p: Pick<PlannedExport, 'snapshot' | 'installedFonts'>,
): Map<string, readonly string[]> {
	const out = new Map<string, readonly string[]>();
	if (!p.installedFonts?.size) return out;
	const namesOf = (c: RenderVisualClip) => {
		const inside = 'nest' in c.source ? [...clipsOf(c.source.nest.snapshot)].map((x) => x.clip) : [];
		return [c, ...inside].flatMap((x) => p.installedFonts!.get(x.clipId) ?? []);
	};
	// (a chunk lists the clips it shows: those of a hidden track count for the clips that read it)
	const hidden = new Map((p.snapshot.matteTracks ?? []).map((t) => [t.trackId, t.clips.flatMap(namesOf)]));
	for (const t of p.snapshot.videoTracks)
		for (const c of t.clips) {
			const names = [...namesOf(c), ...trackMatteTracksOf(c).flatMap((id) => hidden.get(id) ?? [])];
			if (names.length) out.set(c.clipId, names);
		}
	return out;
}

export function chunkKey(c: ExportChunk, i: ChunkKeyInput): string {
	const { snapshot, media, output } = i.planned;
	const fonts = new Set(c.fontIds);
	const installed = [...new Set(c.clipIds.flatMap((id) => i.installed?.get(id) ?? []))].sort();
	return createHash('sha256')
		.update(
			canonicalJson({
				v: SEGMENT_CACHE_VERSION,
				renderer: i.renderer,
				route: i.route ?? null,
				output: pictureSettings(output),
				settings: snapshot.settings,
				parts: c.parts,
				media: c.mediaIds.map((id) => {
					const m = media[id]?.record;
					return [id, m ? [m.mediaKey, m.fingerprint ?? null, m.sizeBytes, Math.round(m.mtimeMs)] : null];
				}),
				fonts: i.fonts
					.filter((f) => f.fontId === null || fonts.has(f.fontId))
					.map((f) => [f.face, f.sha256])
					.sort(),
				...(installed.length ? { installed } : {}),
			}),
		)
		.digest('hex')
		.slice(0, 40);
}

const MetaSchema = z.object({
	v: z.literal(SEGMENT_CACHE_VERSION),
	frames: z.number().int().positive(),
	bytes: z.number().int().positive(),
	/** Hash of the codec parameter sets: files join by stream copy only when these are equal. */
	parameters: z.string(),
	/** Frames the decode order runs ahead of the display order (B-frames). */
	reorder: z.number().int().min(0).max(64),
	/** CRC-32 of the picture file, checked while it is copied into an export. */
	crc: z.number().int().min(0).max(0xffffffff),
});
type StoredMeta = z.infer<typeof MetaSchema>;
export type SegmentMeta = Omit<StoredMeta, 'v' | 'bytes'>;
export type CachedSegment = { file: string; meta: SegmentMeta };

async function syncFile(path: string): Promise<void> {
	const fh = await open(path, 'r');
	try {
		await fh.sync();
	} finally {
		await fh.close();
	}
}

/** The files of the cached segments. */
export class SegmentStore {
	constructor(readonly root: string) {}

	dirOf(key: string): string {
		return join(this.root, key);
	}

	/** The segment of a key, or null when it is missing or its files do not agree (it is rendered again). */
	async get(key: string, frames: number): Promise<CachedSegment | null> {
		const dir = this.dirOf(key);
		try {
			const meta = MetaSchema.parse(JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')));
			const name = (await readdir(dir)).find((n) => n.startsWith('picture.'));
			if (!name || meta.frames !== frames) return null;
			const file = join(dir, name);
			return (await stat(file)).size === meta.bytes ? { file, meta } : null;
		} catch {
			return null;
		}
	}

	/** Forgets a segment whose bytes are not the ones that were written. */
	async drop(file: string): Promise<void> {
		if (dirname(dirname(file)) === this.root) await rm(dirname(file), { recursive: true, force: true });
	}

	/** Where a segment is written until it is complete (swept as a leftover write if the engine dies). */
	partialDir(key: string): string {
		return join(this.root, `${key}.partial-${randomBytes(4).toString('hex')}`);
	}

	/** Puts a complete `file` of a partial directory in place: data on disk first, then one rename. */
	async commit(key: string, file: string, meta: SegmentMeta): Promise<CachedSegment> {
		const partial = dirname(file);
		const dir = this.dirOf(key);
		const full: StoredMeta = { v: SEGMENT_CACHE_VERSION, bytes: (await stat(file)).size, ...meta };
		const metaFile = join(partial, 'meta.json');
		await writeFile(metaFile, JSON.stringify(full));
		await syncFile(file);
		await syncFile(metaFile);
		await fsyncDir(partial);
		try {
			await rename(partial, dir);
		} catch (e) {
			// another export finished the same segment first, or an unreadable entry holds the name
			const there = await this.get(key, meta.frames);
			if (there) {
				await rm(partial, { recursive: true, force: true });
				return there;
			}
			if (!['ENOTEMPTY', 'EEXIST', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
			await rm(dir, { recursive: true, force: true });
			await rename(partial, dir);
		}
		await fsyncDir(this.root);
		return { file: join(dir, file.slice(partial.length + 1)), meta: full };
	}
}
