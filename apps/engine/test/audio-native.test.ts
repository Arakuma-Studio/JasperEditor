// The native audio engine (native/audio) renders what the JavaScript mixer renders: the same mix, sample by sample, and
// the same delivery. The JavaScript mixer is the oracle. Needs the binary (`pnpm audio:build`).
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExportResult, ExportSettings } from '@jasper/api';
import { mgRegistry } from '@jasper/mg-templates';
import { type AudioClip, defaultRegistries, FLICKS_PER_SECOND } from '@jasper/project';
import { measureLoudness } from '@jasper/testkit/oracle';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type MixdownOptions, renderMixdown } from '../src/audio/mixdown.ts';
import { nativeJob } from '../src/audio/native/job.ts';
import { NativeAudioSession } from '../src/audio/native/session.ts';
import type { IdleSource } from '../src/idle/service.ts';
import { audioWorld } from '../src/sound-design/bed.ts';
import { checkSequence } from '../src/sound-design/check.ts';
import { Ffmpeg } from '../src/tools/ffmpeg.ts';
import { resolveNativeBinary } from '../src/tools/native-binary.ts';
import { coreServices } from '../src/tools/services.ts';
import { TEST_FFMPEG } from './fixtures.ts';
import { closeApps, DocBuilder, makeApp, register, tempAppdir } from './helpers.ts';

const { path: binary } = resolveNativeBinary('audio');
let app: FastifyInstance;
const files: Record<string, string> = {};

const ffmpeg = (args: string[]) => {
	const r = spawnSync(TEST_FFMPEG, ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
	expect(r.status, r.stderr.toString()).toBe(0);
};
const sound = async (name: string, expr: string, ...args: string[]) => {
	const file = join(tempAppdir('jasper-audio-native-src-'), name);
	ffmpeg(['-f', 'lavfi', '-i', expr, ...args, file]);
	files[name] = file;
};

beforeAll(async () => {
	app = await makeApp();
	const chirp = '0.4*sin(2*PI*(200+40*t)*t)|0.3*sin(2*PI*(90+300*t)*t)';
	await sound('chirp.mp3', `aevalsrc=${chirp}:s=44100:d=33`, '-b:a', '192k');
	await sound('noise.wav', 'anoisesrc=r=48000:d=12:a=0.5:seed=5', '-ac', '1');
	const six = [110, 220, 330, 55, 440, 550].map((f) => `0.2*sin(2*PI*${f}*t)`).join('|');
	await sound('six.wav', `aevalsrc=${six}:s=48000:d=6:c=5.1`);
}, 120_000);
afterAll(closeApps);

/** Clips with every feature the engine plays itself, and some only the JavaScript mixer does. */
async function busyDoc(): Promise<DocBuilder> {
	const b = new DocBuilder();
	const media: Record<string, string> = {};
	for (const [name, file] of Object.entries(files)) media[name] = b.addMedia(await register(app, file));
	const place = (name: string, track: string, at: number, from: number, seconds: number) => {
		const r = b.tx([
			{
				type: 'clip.place',
				source: { mediaId: media[name] },
				sourceRange: { in: { seconds: from }, out: { seconds: from + seconds } },
				at,
				tracks: { audio: track },
				ref: '$c',
			},
		]);
		return r.refs.$c!;
	};
	// A1: a cut over the edge of a decoded chunk, a crossfade, a clip whose level moves
	place('chirp.mp3', 'A1', 0, 28.8, 2);
	const left = place('noise.wav', 'A1', 60, 1, 2);
	const right = place('chirp.mp3', 'A1', 120, 3, 2);
	b.tx([
		{
			type: 'transition.add',
			trackId: b.track('A1'),
			at: 120,
			effectId: 'jasper.constant-power',
			duration: 20,
		},
		...[0, 25, 50].map((frames, i) => ({
			type: 'keyframe.add',
			target: ['clip', right, 'volumeDb'],
			at: { frames },
			value: [-20, 3, -7][i],
			interpolation: ['linear', 'auto-bezier', 'hold'][i],
		})),
		{ type: 'param.set', target: ['clip', left, 'pan'], value: 40 },
	]);
	// A2: the effects of the native engine, one clip each; the last clip's effect it does not have
	const effects: [string, Record<string, unknown>][] = [
		['scientific-filter', {}],
		['distortion', {}],
		['delay', {}],
		['studio-reverb', {}],
		['parametric-equalizer', {}],
		['dehummer', {}],
		['single-band-compressor', {}],
		['stereo-width', { width: 160 }],
		['mute', { mute: true }],
		['chorus-flanger', {}],
	];
	effects.forEach(([id, params], i) => {
		const clipId = place(i % 2 ? 'noise.wav' : 'chirp.mp3', 'A2', i * 24, i, 0.8);
		const effectId = `jasper.audio.${id}`;
		b.tx([{ type: 'effect.add', target: { clipId }, effectId, params }]);
		// a mute that comes and goes
		if (id === 'mute')
			b.tx(
				[true, false, true].map((value, k) => ({
					type: 'keyframe.add',
					target: ['effect', (b.doc.sequences[b.seqId]!.clips[clipId] as AudioClip).effects[0]!.id, 'mute'],
					at: { frames: k * 8 },
					value,
				})),
			);
	});
	// A3: other speeds, backwards, six channels, through a submix and a send
	const fast = place('chirp.mp3', 'A3', 0, 5, 3);
	const back = place('noise.wav', 'A3', 100, 4, 1);
	place('six.wav', 'A3', 150, 0, 3);
	b.tx([
		{ type: 'clip.setSpeed', clipIds: [fast], rate: 1.5, reverse: false, ripple: false },
		{ type: 'clip.setSpeed', clipIds: [back], rate: 1, reverse: true, ripple: false },
		{ type: 'mixer.addSubmix' },
		{ type: 'mixer.updateStrip', stripId: 'S1', patch: { volumeDb: -3, pan: 20 } },
		{ type: 'mixer.updateStrip', stripId: 'A2', patch: { output: 'S1' } },
		{ type: 'mixer.addSend', stripId: 'A3', target: 'S1', preFader: true, levelDb: -6 },
		{
			type: 'mixer.writeAutomation',
			stripId: 'A3',
			lane: 'volume',
			points: [
				[0, -12],
				[5 * FLICKS_PER_SECOND, 2],
			],
		},
	]);
	return b;
}

function pcm(path: string): Float32Array {
	const raw = readFileSync(path);
	const at = raw.indexOf('data', 0, 'latin1') + 8;
	return new Float32Array(raw.buffer.slice(raw.byteOffset + at, raw.byteOffset + raw.length));
}

describe.skipIf(!binary)('native audio engine', () => {
	const dir = tempAppdir('jasper-audio-native-');
	const render = async (
		b: DocBuilder,
		engine: 'native' | 'js',
		{ ranges, ...o }: Partial<MixdownOptions> & { ranges?: { start: number; end: number }[] },
		cacheDir = '',
	) => {
		const { ffmpeg: ff, registry } = coreServices(app);
		const audio = engine === 'native' ? { binary: binary!, cacheDir: cacheDir || join(dir, 'pcm') } : null;
		const world = await audioWorld(b.doc, b.seqId, registry);
		const scratchDir = tempAppdir(`jasper-audio-native-${engine}-`);
		const fps = world.snapshot.settings.fps;
		const end = Math.ceil((8.5 * fps.num) / fps.den);
		const r = await renderMixdown({
			ff: new Ffmpeg({ ...ff.bins, audio }),
			snapshot: world.snapshot,
			media: world.media,
			range: { start: 0, end },
			...(ranges ? { pieces: ranges.map((range) => ({ snapshot: world.snapshot, range })) } : {}),
			outputLayout: 'stereo',
			scratchDir,
			...o,
		});
		expect(r.engine).toMatchObject({ native: engine === 'native' });
		return r;
	};
	const worst = (a: Float32Array, b: Float32Array) => {
		expect(a.length).toBe(b.length);
		let w = 0;
		for (let i = 0; i < a.length; i++) w = Math.max(w, Math.abs(a[i]! - b[i]!));
		return w;
	};

	it('mixes the same samples, in stereo, as joined ranges and in 5.1', async () => {
		const b = await busyDoc();
		// (the JavaScript mixer starts a clip's effects and time stretch where a range does, the native one where the clip does)
		const ranges = [
			{ start: 70, end: 200 },
			{ start: 96, end: 127 },
			{ start: 210, end: 230 },
		];
		for (const how of ['stereo', 'ranges', '5.1']) {
			const surround = how === '5.1';
			if (surround) b.tx([{ type: 'mixer.updateStrip', stripId: 'Mix', patch: { channelFormat: '5.1' } }]);
			const o = {
				outputLayout: surround ? '5.1' : 'stereo',
				...(how === 'ranges' ? { ranges } : {}),
			} as const;
			const js = await render(b, 'js', o);
			const native = await render(b, 'native', o);
			expect(native.engine).toMatchObject({ clips: [{ reason: 'effect jasper.audio.chorus-flanger' }] });
			expect(worst(pcm(native.path!), pcm(js.path!))).toBeLessThan(2e-7);
			expect(native.loudness.integrated).toBeCloseTo(js.loudness.integrated, 6);
			expect(native.loudness.truePeakDb).toBeCloseTo(js.loudness.truePeakDb, 4);
		}
	}, 240_000);

	it('delivers the same loudness-normalised sound, and mixes on after its files were damaged', async () => {
		const b = await busyDoc();
		const normalize = { targetLufs: -14, truePeakDb: -1 };
		const cache = join(dir, 'pcm-2');
		const js = await render(b, 'js', { normalize });
		const same = await render(b, 'native', { normalize }, cache);
		expect(same.normalized!.gainDb).toBeCloseTo(js.normalized!.gainDb, 3);
		expect(worst(pcm(same.path!), pcm(js.path!))).toBeLessThan(1e-4);
		const deliver = { codec: 'aac', bitrateKbps: 192, sampleRate: 48_000, channels: 2 };
		const o = { normalize, deliver };
		const native = await render(b, 'native', o, cache);
		// (what another program hears in the file is what the delivery says of it)
		const { decoded, encoded } = native.normalized!.delivery;
		const heard = measureLoudness(encoded!);
		expect(decoded!.truePeakDb).toBeLessThanOrEqual(-1);
		expect(Math.abs(heard.integrated - decoded!.integrated)).toBeLessThan(0.11);
		expect(Math.abs(heard.integrated + 14)).toBeLessThan(0.2);
		// a file cut short (a full disk, a crash) is made again
		for (const f of readdirSync(cache, { recursive: true }) as string[])
			if (statSync(join(cache, f)).isFile()) writeFileSync(join(cache, f), 'damaged');
		const again = await render(b, 'native', o, cache);
		expect(worst(pcm(again.path!), pcm(native.path!))).toBe(0);
	}, 240_000);

	it('delivers an edited programme with the gain it had, as the encoded file alone', async () => {
		const b = await busyDoc();
		const deliver = { codec: 'aac', bitrateKbps: 192, sampleRate: 48_000, channels: 2 };
		const o = { normalize: { targetLufs: -24, truePeakDb: -1 }, deliver, encodedOnly: true };
		const cache = join(dir, 'pcm-3');
		const before = (await render(b, 'native', o, cache)).normalized!.delivery;
		const clip = Object.values(b.doc.sequences[b.seqId]!.clips).find((c) => c.start === 100)!;
		b.tx([{ type: 'audio.setGain', clipIds: [clip.id], mode: 'set', db: -0.3 }]);
		const after = await render(b, 'native', o, cache);
		const { delivery } = after.normalized!;
		expect(delivery).toMatchObject({ passes: 1, encodePasses: 1, truePeakMet: true, cached: false });
		expect(delivery.params.gainDb).toBe(before.params.gainDb);
		expect(after.path).toBeNull();
		expect(Math.abs(measureLoudness(after.encoded!.file).integrated + 24)).toBeLessThan(0.2);
		// a cut early in the programme moves the rest: it keeps its sound, and the delivery its gain
		b.tx([{ type: 'range.extract', from: 50, to: 51 }]);
		const rippled = await render(b, 'native', { ...o, range: { start: 0, end: 254 } }, cache);
		expect(rippled.normalized!.delivery).toMatchObject({ passes: 1, encodePasses: 1, truePeakMet: true });
		expect(Math.abs(measureLoudness(rippled.encoded!.file).integrated + 24)).toBeLessThan(0.2);
		// without a delivery target the mix itself is encoded
		const mixed = await render(b, 'native', { deliver, encodedOnly: true }, cache);
		expect(mixed.path).toBeNull();
		const heard = measureLoudness(mixed.encoded!.file).integrated;
		expect(Math.abs(heard - mixed.encoded!.loudness.integrated)).toBeLessThan(0.11);
	}, 240_000);

	it('a cancelled session writes what it finished', async () => {
		const b = new DocBuilder();
		const mediaId = b.addMedia(await register(app, files['noise.wav']!));
		b.tx([{ type: 'clip.place', source: { mediaId }, at: 0, tracks: { audio: 'A1' }, ref: '$c' }]);
		const { ffmpeg: ff, registry } = coreServices(app);
		const { snapshot, media } = await audioWorld(b.doc, b.seqId, registry);
		const parts = [{ snapshot, start: 0, length: 480_000 }];
		const cacheDir = join(dir, 'pcm-4');
		const { job, pack } = await nativeJob({ ff, cacheDir, parts, media, soxr: true, keep: true });
		const stop = new AbortController();
		const session = new NativeAudioSession(binary!, job, { signal: stop.signal, background: 1 });
		await session.mix();
		const pass = session.pass({ gainDb: 3, ceilingDb: -1, correction: null });
		stop.abort();
		await expect(pass).rejects.toMatchObject({ code: 'JOB_CANCELLED' });
		await session.ended;
		expect(statSync(pack!).size).toBeGreaterThan(1000);
	}, 60_000);

	it('prepares the sound of the next export and the next Sound Check while the editor is idle', async () => {
		const b = await busyDoc();
		const core = coreServices(app);
		const { exports, queue, idle } = core;
		const sources = [...(idle as unknown as { sources: Set<IdleSource> }).sources];
		const ask = async () => {
			const project = { projectId: b.doc.projectId, document: b.doc, revision: b.revision };
			const plans = sources.map((s) =>
				s.plan({ ...project, sequenceId: b.seqId }, new AbortController().signal),
			);
			return (await Promise.all(plans)).flat();
		};
		const kept = () => {
			const all = readdirSync(core.ffmpeg.bins.audio!.cacheDir, { recursive: true }) as string[];
			return all.filter((f) => f.endsWith('meters')).sort();
		};
		const normalize = { targetLufs: -24, truePeakDb: -1 };
		const settings: ExportSettings = {
			...{ sequenceId: b.seqId, range: { type: 'entire' }, container: 'm4a', engine: 'auto' },
			destination: { type: 'download' },
			audio: { codec: 'aac', bitrateKbps: 128, sampleRate: 48_000, channels: 2, normalize },
		};
		const start = async () => {
			const request = { envelope: b.envelope(), sequenceId: b.seqId, settings };
			const { state, error, result } = await queue.wait((await exports.start(request)).id);
			expect(state, JSON.stringify(error)).toBe('succeeded');
			return result as ExportResult;
		};
		await start();
		const before = await ask();
		expect(before.map((t) => t.job.kind)).toEqual(['export-sound', 'sound-check-ahead']);
		b.tx([{ type: 'clip.addSolid', at: 0, duration: 100, track: 'V3', color: [0, 1, 0, 1] }]);
		expect((await ask()).map((t) => t.key)).toEqual(before.map((t) => t.key));
		const clip = Object.values(b.doc.sequences[b.seqId]!.clips).find((c) => c.start === 100)!;
		b.tx([{ type: 'audio.setGain', clipIds: [clip.id], mode: 'set', db: -7 }]);
		for (const t of await ask()) {
			expect(before.map((x) => x.key)).not.toContain(t.key);
			const { state, error } = await queue.wait(queue.submit({ ...t.job, priority: 'background' }).id);
			expect(state, JSON.stringify(error)).toBe('succeeded');
		}
		expect((await start()).audioLoudness).toMatchObject({
			deliveryReused: true,
			loudnessPasses: 1,
			encodePasses: 1,
		});
		const meters = kept();
		expect(meters.length).toBeGreaterThan(0);
		await checkSequence(
			b.doc,
			b.doc.sequences[b.seqId]!,
			{
				projectId: b.doc.projectId,
				revision: 1,
				preset: 'web',
				exportAudio: { codec: 'aac', bitrateKbps: 128 },
			},
			{
				...{ ff: core.ffmpeg, registry: core.registry, mgTemplates: mgRegistry },
				...{ registries: defaultRegistries(mgRegistry), scratchDir: tempAppdir('jasper-check-') },
			},
		);
		expect(kept()).toEqual(meters);
	}, 240_000);
});

it('names why the JavaScript engine mixed when the native one fails', async () => {
	const b = await busyDoc();
	const { ffmpeg: ff, registry } = coreServices(app);
	const world = await audioWorld(b.doc, b.seqId, registry);
	const r = await renderMixdown({
		ff: new Ffmpeg({ ...ff.bins, audio: { binary: '/bin/false', cacheDir: tempAppdir('jasper-pcm-') } }),
		snapshot: world.snapshot,
		media: world.media,
		range: { start: 0, end: 30 },
		scratchDir: tempAppdir('jasper-audio-native-fails-'),
	});
	expect(r.engine).toMatchObject({ native: false, reason: expect.stringContaining('jasper-audio') });
	expect(pcm(r.path!).some((v) => v !== 0)).toBe(true);
}, 60_000);
