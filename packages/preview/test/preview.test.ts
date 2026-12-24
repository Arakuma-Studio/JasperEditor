import {
	applyTransaction,
	buildRenderSnapshot,
	type Command,
	createCounterIdSource,
	createEmptyProject,
	defaultRegistries,
	type ProjectDocument,
	type RenderSnapshot,
	type RenderVisualClip,
} from '@jasper/project';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { PictureClock } from '../src/clock.ts';
import { choose } from '../src/decode/frames.ts';
import { SnapshotReceiver, SnapshotSender } from '../src/delta.ts';
import type { Executor } from '../src/gl/executor.ts';
import { PreviewEngine } from '../src/host.ts';
import { Pages } from '../src/pages.ts';
import type { FromWorker, ToWorker } from '../src/protocol.ts';
import { Refusals } from '../src/refusals.ts';
import { patient } from '../src/shelf.ts';

const ids = createCounterIdSource(1);
function edit(doc: ProjectDocument, commands: Command[]): ProjectDocument {
	const sequenceId = Object.keys(doc.sequences)[0]!;
	const { document, result } = applyTransaction(
		doc,
		{ label: 'test', origin: 'system', sequenceId, commands },
		{ ids, now: () => '', revision: 0, registries: defaultRegistries() },
	);
	if (!result.ok) throw new Error(JSON.stringify(result));
	return document;
}

describe('the picture of a time', () => {
	const file = fc.array(fc.integer({ min: 100, max: 60_000 }), { minLength: 1, maxLength: 40 });
	it('is the one an export takes, or none while it may be missing', () => {
		fc.assert(
			fc.property(
				file,
				fc.nat(),
				fc.constantFrom('at' as const, 'nearest' as const),
				fc.nat(),
				(gaps, at, pick, hole) => {
					let t = 0;
					// `nearest` asks for the start of a picture on a grid; `at` for any time, at any rate.
					const all = [0, ...gaps.map((g) => (pick === 'at' ? g : gaps[0]!))].map((g) => (t += g));
					const time = at % (t + 50_000);
					const frames = all.map((ts, i) => ({
						ts,
						dur: (all[i + 1] ?? ts + (pick === 'at' ? 20_000 : gaps[0]!)) - ts,
						exact: true,
						last: i === all.length - 1,
					}));
					const right =
						pick === 'at'
							? all.filter((ts) => ts <= time).at(-1)!
							: all.reduce((a, b) => (Math.abs(b - time) < Math.abs(a - time) ? b : a));
					const find = (l: typeof frames) => choose(l, l.filter((f) => f.ts <= time).length, time, pick);
					// (containers round to the microsecond)
					const far = (f: { ts: number }) => Math.abs(f.ts - time) - Math.abs(right - time);
					expect(far(find(frames)!)).toBeLessThanOrEqual(4);
					// With one frame not decoded yet the answer is the right one or none, never another.
					const missing = hole % all.length;
					const got = find(frames.filter((_, i) => i !== missing));
					if (got) expect(far(got)).toBeLessThanOrEqual(4);
				},
			),
			{ numRuns: 1000 },
		);
	});
});

describe('the clock of playback', () => {
	it('shows every frame once although the reports come late and unevenly', () => {
		const clock = new PictureClock(60);
		const shown: number[] = [];
		let last: number | null = null;
		for (let i = 0; i < 300; i++) {
			const now = 1000 + (i * 1000) / 60;
			// The transport looks up to 12 ms late.
			clock.report(100 + i, now + ((i * 7) % 13));
			last = clock.frameAt(now + 14, last);
			shown.push(last);
		}
		const steps = shown.slice(30).map((f, i) => f - shown[29 + i]!);
		expect(new Set(steps)).toEqual(new Set([1]));
	});

	it('follows a jump at once', () => {
		const clock = new PictureClock(30);
		for (let i = 0; i < 40; i++) clock.report(i, i * 33.3);
		clock.report(900, 1400);
		expect(clock.frameAt(1410, 40)).toBe(900);
	});
});

describe('snapshots sent to the worker', () => {
	it('carry only the clips an edit touched, and arrive whole', () => {
		let doc = createEmptyProject({ ids, name: 'Test' });
		const seq = Object.keys(doc.sequences)[0]!;
		doc.synthetics.syn_00000000000008ZZ = {
			id: 'syn_00000000000008ZZ',
			kind: 'color-matte',
			name: 'Red',
			color: [1, 0, 0, 1],
		} as never;
		const place = (n: number) =>
			({
				type: 'clip.place',
				source: { syntheticId: 'syn_00000000000008ZZ' },
				at: n * 30,
				sourceRange: { in: { flicks: 0 }, out: { flicks: 705_600_000 } },
			}) as Command;
		doc = edit(doc, [0, 1, 2, 3].map(place));
		const snapshot = (prev: RenderSnapshot | null): RenderSnapshot => {
			const next = buildRenderSnapshot(doc, seq, { resolveMedia: () => null, resolveFont: () => null });
			// (the page keeps the objects of what did not change)
			for (const [i, t] of next.videoTracks.entries())
				t.clips = t.clips.map((c, k) => {
					const old = prev?.videoTracks[i]?.clips[k];
					return old && JSON.stringify(old) === JSON.stringify(c) ? old : c;
				});
			return next;
		};
		const [from, to] = [new SnapshotSender(), new SnapshotReceiver()];
		const first = snapshot(null);
		to.apply(structuredClone(from.delta(first)));
		const moved = first.videoTracks.flatMap((t) => t.clips)[2]!.clipId;
		doc = edit(doc, [{ type: 'clip.update', clipId: moved, patch: { enabled: false } } as Command]);
		const second = snapshot(first);
		const delta = structuredClone(from.delta(second));
		expect(delta.clips.length).toBeLessThanOrEqual(1);
		const { audioClips: _a, audioMix: _m, ...rest } = second;
		expect(to.apply(delta)).toEqual({ ...structuredClone(rest), audioClips: [] });
	});
});

const clip = (over: Partial<RenderVisualClip>): RenderVisualClip =>
	({
		clipId: 'clp',
		kind: 'composition',
		trackId: 't',
		name: 'c',
		start: 100,
		duration: 60,
		sourceIn: 0,
		speed: { rate: 1, reverse: false, maintainPitch: true },
		transform: null,
		opacity: { value: 100, keyframes: [] },
		blendMode: 'normal',
		effects: [],
		source: {},
		intrinsicBox: { width: 4, height: 2 },
		engine: 'remotion',
		bounded: false,
		...over,
	}) as RenderVisualClip;

describe('what is left to the browser', () => {
	it('is the clip that cannot be drawn, and it is remembered for the clip', () => {
		const good = clip({ clipId: 'a', start: 0 });
		const bad = clip({ clipId: 'b', start: 100, headHandle: 5 });
		const doc = { videoTracks: [{ trackId: 't', clips: [good, bad] }] } as unknown as RenderSnapshot;
		const verdicts = new WeakMap();
		const r = new Refusals(doc, verdicts, {}, 0);
		r.learn(110, {
			frame: 110,
			same: false,
			sources: [],
			passes: [],
			output: -1,
			unsupported: [{ clipId: 'b', feature: 'glow', detail: 'no' }],
		} as never);
		expect(r.list()).toEqual([{ start: 95, end: 160, reason: 'glow: no' }]);
		expect(r.at(20)).toBeNull();
		// The next document has the same clip: nothing has to be planned to know.
		expect(new Refusals(doc, verdicts, {}, 0).at(120)?.reason).toBe('glow: no');
	});
});

describe('web compositions', () => {
	const page = clip({
		source: {
			composition: {
				mediaId: 'med',
				compositionId: 'c',
				props: {},
				canvas: { width: 4, height: 2 },
				bundle: { key: 'k', hash: 'h', remotionVersion: '4' },
				info: { width: 4, height: 2, fps: 30, durationInFrames: 60 },
			},
		},
	});
	const doc = { settings: { fps: { num: 30, den: 1 } } } as RenderSnapshot;
	const pages = (frames: number[]) => {
		const fetcher = vi.fn(async () => new Response(JSON.stringify({ frames })));
		return new Pages({} as Executor, fetcher, { ready() {} }, 1);
	};

	it('are drawn once every frame is captured', async () => {
		const frames = Array.from({ length: 60 }, (_, i) => i >> 1);
		const got = await pages(frames).picture(page, doc);
		expect(got).toMatchObject({ producer: 'html', rect: [0, 0, 4, 2], animated: true });
		expect(await pages([...frames.slice(0, 59), -1]).picture(page, doc)).toEqual({
			refused: 'not captured yet',
		});
		expect(await pages([]).picture(page, doc)).toEqual({ refused: 'not captured yet' });
	});

	it('ask for a picture that lasts once', async () => {
		const p = pages([7, 7, 7, 8, ...Array(56).fill(9)]);
		const got = await p.picture(page, doc);
		if ('refused' in got) throw new Error(got.refused);
		const frames = [0, 1, 2, 3].map((n) => ({ content: (n * 705_600_000) / 30 }));
		expect(p.distinct(got.payload, frames)).toEqual([0, 0, 0, 3]);
	});
});

it('a request waits for an engine that restarts instead of giving the picture up', async () => {
	const answers = [
		() => Promise.reject(new TypeError('Failed to fetch')),
		() => new Response('', { status: 502 }),
		// Fastify while it closes; the engine's own refusals have a code.
		() => Response.json({ error: 'Service Unavailable' }, { status: 503 }),
	];
	const waits: number[] = [];
	const get = patient(
		async () => (answers.shift() ?? (() => new Response('here')))(),
		async (ms) => void waits.push(ms),
	);
	expect(await (await get('/x')).text()).toBe('here');
	expect(waits).toEqual([500, 1000, 2000]);
	const missing = async () => Response.json({ error: { code: 'BINARY_MISSING' } }, { status: 503 });
	expect((await patient(missing)('/x')).status).toBe(503);
});

it('a worker that is lost is replaced, unless the one before it was lost just now', () => {
	vi.useFakeTimers();
	const canvas = { transferControlToOffscreen: () => ({}) };
	vi.stubGlobal('document', { createElement: () => canvas, visibilityState: 'visible' });
	const workers: Worker[] = [];
	const worker = () => {
		const w = {
			terminate() {},
			postMessage: (m: ToWorker) => m.type === 'ping' && tell(w, { type: 'pong', id: m.id }),
		} as unknown as Worker;
		workers.push(w);
		return w;
	};
	const tell = (w: Worker, data: FromWorker) => w.onmessage?.({ data } as MessageEvent);
	const runAndLose = (ms: number) => {
		const w = workers.at(-1)!;
		tell(w, { type: 'shown', frame: 0, exact: true });
		vi.advanceTimersByTime(ms);
		tell(w, { type: 'unavailable', reason: 'the graphics driver was reset' });
		return engine.getState().status;
	};
	const engine = new PreviewEngine({ worker, origin: 'http://x' });
	try {
		expect([runAndLose(5000), runAndLose(120_000), runAndLose(5000)]).toEqual([
			'starting',
			'starting',
			'failed',
		]);
	} finally {
		engine.dispose();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	}
});
