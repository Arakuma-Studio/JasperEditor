import {
	applyTransaction,
	buildRenderSnapshot,
	type Command,
	createCounterIdSource,
	createEmptyProject,
	DEFAULT_LEADER_STYLE,
	defaultRegistries,
	FLICKS_PER_SECOND,
	type RenderSnapshot,
	renderBars,
	renderCountingLeader,
} from '@jasper/project';
import { describe, expect, it } from 'vitest';
import {
	type BakePlanner,
	decodeRange,
	EMPTY,
	encodeRange,
	type FrameRange,
	planRange,
	type RangeTables,
} from '../src/index.ts';

const W = 320;
const H = 180;
const cmd = (c: Record<string, unknown>) => c as unknown as Command;
const media = (kind: 'image' | 'video', ref: string) =>
	cmd({
		type: 'media.register',
		ref,
		asset: {
			kind,
			fingerprint: `q1:${ref.padStart(64, '0')}`,
			originalName: ref,
			sizeBytes: 1,
			container: kind === 'image' ? 'png_pipe' : 'mov,mp4',
			probe: {
				durationFlicks: kind === 'image' ? null : 4 * FLICKS_PER_SECOND,
				startTimecode: null,
				streams: [
					{
						index: 0,
						type: 'video',
						codec: kind === 'image' ? 'png' : 'h264',
						width: W,
						height: H,
						pixelAspect: { num: 1, den: 1 },
						frameRate: { num: 30, den: 1 },
						pixelFormat: 'yuv420p',
						bitDepth: 8,
						color: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', range: 'tv' },
						browserDecodable: true,
					},
				],
				rotationDegrees: 0,
				hasAlpha: false,
				variableFrameRate: false,
			},
			locators: [{ type: 'url', url: `x:${ref}` }],
			derivation: null,
			importedAt: '2026-10-05T10:00:00.000Z',
		},
	});
const place = (m: string, track: string, ref: string, at = 0) =>
	cmd({ type: 'clip.place', source: { mediaId: m }, at, tracks: { video: track }, ref });
const set = (target: string[], value: unknown) => cmd({ type: 'param.set', target, value });
const motion = (clip: string, k: string, value: unknown) => set(['clip', clip, 'transform', k], value);
const effect = (clip: string, effectId: string, ref: string, params: Record<string, unknown> = {}) => [
	cmd({ type: 'effect.add', target: { clipId: clip }, effectId, ref }),
	...Object.entries(params).map(([k, v]) => set(['effect', ref, k], v)),
];
const tracks = (count: number) => cmd({ type: 'track.add', kind: 'video', count });

function scene(commands: Command[]): RenderSnapshot {
	const ids = createCounterIdSource(1);
	const project = createEmptyProject({ ids, name: 'plan', preset: 'hd-720p-30' });
	const sequenceId = Object.keys(project.sequences)[0]!;
	const size = cmd({
		type: 'sequence.updateSettings',
		sequenceId,
		settings: { width: W, height: H },
	});
	const { document, result } = applyTransaction(
		project,
		{ label: 'plan', origin: 'user', sequenceId, commands: [size, ...commands] },
		{ ids, now: () => '2026-10-08T00:00:00.000Z', revision: 0, registries: defaultRegistries() },
	);
	if (!result.ok) throw new Error(JSON.stringify(result.errors, null, 1));
	return buildRenderSnapshot(document, sequenceId, {
		resolveMedia: (a) => ({
			url: '',
			proxyUrl: null,
			kind: a.kind,
			width: W,
			height: H,
			durationFlicks: a.probe.durationFlicks,
			hasAudio: false,
			rotation: 0,
		}),
		resolveFont: () => 'x',
	});
}

const INK = [20, 10, 100, 40] as const;
const bakes: BakePlanner = {
	picture: (clip) =>
		'text' in clip.source
			? { producer: 'text', payload: 'letters', rect: [...INK], animated: !!clip.source.animation?.in }
			: { refused: 'not in this test' },
	key: (r) => JSON.stringify([r.payload, r.scale, r.frames]),
};
const plan = (commands: Command[], start: number, end: number, scale = 1): FrameRange =>
	planRange(scene(commands), { start, end, scale, bakes });
const labels = (r: FrameRange, i = 0) => r.frames[i]!.passes.map((p) => r.tables.shapes[p.shape]!.label);
const shown = (r: FrameRange, i = 0) =>
	r.frames[i]!.sources.map((u) => {
		const s = r.tables.sources[u.source]!;
		return 'mediaId' in s ? `${s.kind}@${u.index}` : s.kind;
	});
const area = (r: FrameRange, i = 0) =>
	r.frames[i]!.passes.reduce((n, p) => n + (p.region[2] * p.region[3]) / (W * H), 0);
const text = (ref: string, more: Record<string, unknown> = {}) =>
	cmd({
		type: 'clip.addText',
		at: 0,
		duration: 90,
		track: 'V2',
		content: { text: 'Letters', style: { sizePx: 30 } },
		ref,
		...more,
	});

describe('planRange', () => {
	it('shows an opaque video that fills the frame without a pass, and nothing of what it hides', () => {
		const r = plan(
			[
				media('image', '$i'),
				media('video', '$v'),
				tracks(1),
				place('$i', 'V1', '$a'),
				place('$v', 'V2', '$b'),
			],
			3,
			5,
		);
		expect(r.frames.map((f) => f.passes.length)).toEqual([0, 0]);
		expect([shown(r, 0), shown(r, 1)]).toEqual([['video@3'], ['video@4']]);
		expect(r.frames.every((f) => f.output <= -2)).toBe(true);
	});

	it('draws what lies below a layer as soon as the layer is not opaque or does not cover the frame', () => {
		const stack = [
			media('image', '$i'),
			media('video', '$v'),
			tracks(1),
			place('$i', 'V1', '$a'),
			place('$v', 'V2', '$b'),
		];
		for (const change of [set(['clip', '$b', 'opacity'], 50), motion('$b', 'scale', 50)])
			expect(shown(plan([...stack, change], 3, 4)).sort()).toEqual(['image@0', 'video@3']);
	});

	it('says that a frame repeats the one before it, and only then', () => {
		const still = [media('image', '$i'), place('$i', 'V1', '$a'), motion('$a', 'scale', 50)];
		expect(plan(still, 0, 4).frames.map((f) => f.same)).toEqual([false, true, true, true]);
		const shaken = [...still, ...effect('$a', 'jasper.s.shake', '$s', { wrapX: 'no', wrapY: 'no' })];
		expect(plan(shaken, 0, 3).frames.map((f) => f.same)).toEqual([false, false, false]);
	});

	it('draws a small layer in its own pixels only', () => {
		const r = plan(
			[
				media('image', '$i'),
				media('video', '$v'),
				tracks(1),
				place('$v', 'V1', '$a'),
				place('$i', 'V2', '$b'),
				motion('$b', 'scale', 25),
			],
			0,
			1,
		);
		expect(labels(r)).toEqual(['composite', 'layer']);
		const [, , w, h] = r.frames[0]!.passes[1]!.region;
		expect((w * h) / (W * H)).toBeLessThan(0.08);
	});

	it('samples a moved, shaken and faded text once, inside the rectangle its producer draws', () => {
		const r = plan(
			[
				media('video', '$v'),
				tracks(1),
				place('$v', 'V1', '$b'),
				text('$t'),
				...effect('$t', 'jasper.transform', '$x', { scaleHeight: 90, rotation: 4, opacity: 70 }),
				...effect('$t', 'jasper.s.shake', '$s', { wrapX: 'no', wrapY: 'no' }),
			],
			5,
			6,
		);
		expect(labels(r)).toEqual(['composite', 'layer']);
		expect(area(r)).toBeLessThan(1 + (1.6 * INK[2] * INK[3]) / (W * H));
	});

	it('prepares the whole layer for an effect that reads far away, for a local one what is seen', () => {
		const first = (next: string) =>
			plan(
				[
					media('image', '$i'),
					place('$i', 'V1', '$a'),
					motion('$a', 'scale', 400),
					...effect('$a', 'jasper.levels', '$l'),
					...effect('$a', next, '$e'),
				],
				0,
				1,
			).frames[0]!.passes[0]!.region;
		expect(first('jasper.offset')).toEqual([0, 0, W, H]);
		const [, , w, h] = first('jasper.proc-amp');
		expect(w * h).toBeLessThan((W * H) / 10);
	});

	it('refuses a feature nobody can draw, naming the clip, in every frame that needs it', () => {
		const r = plan(
			[
				cmd({
					type: 'clip.addShape',
					at: 1,
					duration: 60,
					track: 'V1',
					shape: { type: 'rect', size: [80, 50], fill: [1, 1, 1, 1] },
				}),
			],
			0,
			3,
		);
		expect(r.frames.map((f) => f.unsupported.map((u) => [u.feature, u.detail]))).toEqual([
			[],
			[['shape', 'not in this test']],
			[['shape', 'not in this test']],
		]);
		expect(r.frames[1]!.unsupported[0]!.clipId).toMatch(/^clp_/);
	});

	it('asks a producer for a still text once and for an animated one frame by frame', () => {
		const still = plan([tracks(1), text('$t')], 0, 40);
		expect(still.tables.bakes.map((b) => b.frames)).toEqual([null]);
		const moving = plan(
			[tracks(1), text('$t', { textAnimation: { in: { preset: 'fade', durationFrames: 10 } } })],
			0,
			3,
		);
		const [bake] = moving.tables.bakes;
		expect(bake!.frames!.slice(0, 3).map((f) => f.local)).toEqual([0, 1, 2]);
		expect(moving.frames.map((f) => f.sources[0]!.index)).toEqual([0, 1, 2]);
		expect([bake!.width, bake!.height]).toEqual([INK[2], INK[3]]);
	});

	it('carries the pixels of the generators: the bars once, the leader once for each of its frames', () => {
		const doc = scene([media('image', '$m'), place('$m', 'V1', '$c')]);
		const show = (generator: object) => {
			const clips = [{ ...doc.videoTracks[0]!.clips[0]!, source: { generator } as never }];
			const videoTracks = [{ ...doc.videoTracks[0]!, clips }];
			return planRange({ ...doc, videoTracks }, { start: 0, end: 3, bakes });
		};
		const bars = show({ kind: 'bars' });
		expect(bars.tables.data.map((d) => [d.bytes, !!d.transient])).toEqual([
			[new Uint8Array(renderBars(W, H).buffer), false],
		]);
		expect(bars.frames.map((f) => f.same)).toEqual([false, true, true]);
		const style = { ...DEFAULT_LEADER_STYLE };
		const leader = show({ kind: 'counting-leader', style });
		expect(leader.tables.data.map((d) => [d.bytes, !!d.transient])).toEqual(
			[0, 1, 2].map((n) => [new Uint8Array(renderCountingLeader(W, H, n / 30, style, 1 / 30).buffer), true]),
		);
	});

	it('asks for baked pictures at the scale of the output', () => {
		const r = plan([tracks(1), text('$t')], 0, 1, 0.5);
		expect([r.header.width, r.header.height]).toEqual([W / 2, H / 2]);
		expect([r.tables.bakes[0]!.width, r.tables.bakes[0]!.height]).toEqual([INK[2] / 2, INK[3] / 2]);
	});

	it('shrinks the picture of a producer that makes one size only', () => {
		const full: BakePlanner = { ...bakes, picture: (c) => ({ ...bakes.picture(c), scale: 1 }) };
		const drawn = (b: BakePlanner) => {
			const r = planRange(scene([tracks(1), text('$t')]), { start: 0, end: 1, scale: 0.5, bakes: b });
			const { width, height } = r.tables.bakes[0]!;
			return { size: [width, height], regions: r.frames[0]!.passes.map((p) => p.region) };
		};
		expect(drawn(full)).toEqual({ ...drawn(bakes), size: [INK[2], INK[3]] });
	});

	it('asks for a text at the size Motion shows it, and in layer pixels for an effect', () => {
		const large = [tracks(1), text('$t'), motion('$t', 'scale', 250)];
		const width = (commands: Command[]) => plan(commands, 0, 1).tables.bakes[0]!.width;
		expect(width(large)).toBe(INK[2] * 2.5);
		expect(width([...large, ...effect('$t', 'jasper.gaussian-blur', '$e')])).toBe(INK[2]);
	});

	it('plans both sides of a transition, and one side when the other has ended', () => {
		const r = plan(
			[
				media('video', '$v'),
				media('image', '$i'),
				place('$v', 'V1', '$a'),
				place('$i', 'V1', '$b', 110),
				cmd({
					type: 'transition.add',
					clipId: '$b',
					edge: 'in',
					effectId: 'jasper.smooth-slide',
					alignment: 'start-at-cut',
					duration: 20,
				}),
			],
			100,
			140,
		);
		const kinds = r.frames.map((_, i) => (r.frames[i]!.same ? null : shown(r, i).length));
		expect(kinds.includes(2)).toBe(true);
		expect(kinds[0]).toBe(1);
		expect(r.frames.every((f) => f.unsupported.length === 0)).toBe(true);
	});

	it('is black where nothing lies', () => {
		const r = plan([media('image', '$i'), place('$i', 'V1', '$a', 5)], 0, 1);
		expect([r.frames[0]!.output, r.frames[0]!.passes.length]).toEqual([EMPTY, 0]);
	});

	it('refers to earlier passes and to table entries that were there before, and survives the transport', () => {
		const r = plan(
			[
				media('image', '$i'),
				media('video', '$v'),
				tracks(2),
				place('$v', 'V1', '$a'),
				place('$i', 'V2', '$b'),
				motion('$b', 'scale', 40),
				...effect('$b', 'jasper.drop-shadow', '$d', { distance: 9, softness: 12 }),
				...effect('$b', 'jasper.brightness-contrast', '$c', { brightness: 20 }),
				cmd({ type: 'clip.update', clipId: '$b', patch: { blendMode: 'vivid-light' } }),
				cmd({ type: 'clip.addAdjustment', at: 0, duration: 60, track: 'V3', ref: '$j' }),
				...effect('$j', 'jasper.gaussian-blur', '$g', { radius: 4 }),
			],
			0,
			5,
		);
		const size = (t: RangeTables) => [t.shapes.length, t.sources.length] as const;
		const [shapes, sources] = size(r.tables);
		for (const f of r.frames) {
			f.passes.forEach((p, i) => {
				expect(p.shape).toBeLessThan(shapes);
				for (const x of [p.base, ...p.inputs]) expect(x).toBeLessThan(i);
				const [x, y, w, h] = p.region;
				expect([x, y, w, h].every(Number.isInteger)).toBe(true);
				expect(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= p.width && y + h <= p.height).toBe(true);
			});
			for (const u of f.sources) expect(u.source).toBeLessThan(sources);
		}
		expect(decodeRange(encodeRange(r)).frames).toEqual(r.frames);
	});
});
