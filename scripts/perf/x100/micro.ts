// A synthetic project with the features of a busy vertical-video edit (scripts/perf/x100), so pictures, sound and speed
// can be compared without anyone's footage: generated video, stills and tones, 1920×1080 at 60 fps, one section per
// feature group.
//
//   tsx scripts/perf/x100/micro.ts --appdir <new dir> [--only titles,keying]
//
// writes an app directory with the media registered and the project saved, and prints its project id. golden.ts and
// run.ts take that directory like a copy of a user's. Sections: titles (pixel-pop subtitles with S_Shake), adjustments
// (mirror ×4 + replicate + transform, offset + directional blur, shake with motion blur), keying (ultra key, alpha glow,
// gaussian blur, levels, proc amp, VHS and TV damage), stills (drop shadow, shake, smooth slide in and out, frame over a
// matte), card (an HTML composition, a speed change), sound (crossfades, filter, distortion, delay, reverb, mute).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RegisteredMedia } from '../../../packages/api/src/index.ts';
import {
	applyTransaction,
	createCounterIdSource,
	createEmptyProject,
	defaultRegistries,
	makeEnvelope,
} from '../../../packages/project/src/index.ts';
import { ffmpegPath } from '../../../packages/testkit/src/index.ts';
// @ts-expect-error a script module without types
import { fixtureH264Args } from '../../fixture-encoding.mjs';
import { arg, ROOT } from './cli.ts';

const NOW = '2026-01-01T00:00:00.000Z';

class Builder {
	private readonly ids = createCounterIdSource(100);
	private revision = 0;
	doc = createEmptyProject({ ids: this.ids, name: 'x100 micro', preset: 'hd-1080p-30' });
	readonly seqId = Object.keys(this.doc.sequences)[0]!;

	tx(commands: unknown[]): { refs: Record<string, string>; results: unknown[] } {
		const { document, result } = applyTransaction(
			this.doc,
			{ label: 'x100', origin: 'user', sequenceId: this.seqId, commands: commands as never },
			{ ids: this.ids, now: () => NOW, revision: this.revision, registries: defaultRegistries() },
		);
		if (!result.ok) throw new Error(`transaction: ${JSON.stringify(result.errors).slice(0, 800)}`);
		this.doc = document;
		this.revision = result.revision;
		return result;
	}
	media(m: RegisteredMedia): string {
		const { mediaKey: _k, browserPlayable: _b, ...asset } = m;
		const r = this.tx([{ type: 'media.register', asset: { ...asset, derivation: null } }]);
		return (r.results[0] as { mediaId: string }).mediaId;
	}
	/** Linear keyframes on one parameter: `[frame, value]`. */
	keys(target: unknown[], keys: [number, unknown][]) {
		this.tx(
			keys.map(([frame, value]) => ({
				type: 'keyframe.add',
				target,
				at: { sequenceFrame: frame },
				value,
				interpolation: 'linear',
			})),
		);
	}
	effect(clipId: string, effectId: string, params: Record<string, unknown> = {}): string {
		return this.tx([{ type: 'effect.add', target: { clipId }, effectId, params, ref: '$e' }]).refs.$e!;
	}
	envelope() {
		return makeEnvelope(this.doc, { revision: this.revision, savedAt: NOW, platform: 'x100' });
	}
}

/** One matte: what warms an engine up (bundle, browser, WebGL) without touching the caches of a measured project. */
export function warmUpEnvelope() {
	const b = new Builder();
	b.tx([{ type: 'clip.addSolid', at: 0, duration: 2, track: 'V1', color: [0.2, 0.4, 0.6, 1] }]);
	return { envelope: b.envelope(), sequenceId: b.seqId };
}

type Media = { pattern: string; green: string; avatar: string; tone: string; noise: string; page: string };
type Section = { name: string; frames: number; build(b: Builder, at: number, m: Media): void };

const place = (b: Builder, mediaId: string, at: number, frames: number, track: string, from = 0): string => {
	const audio = track.startsWith('A');
	b.tx([
		{
			type: 'clip.place',
			source: { mediaId },
			at,
			sourceRange: { in: { seconds: from }, out: { seconds: from + frames / 60 } },
			tracks: audio ? { audio: track } : { video: track },
			...(audio ? { video: false } : { audio: false }),
			mode: 'overwrite',
		},
	]);
	const seq = b.doc.sequences[b.seqId]!;
	const tracks = audio ? seq.audioTracks : seq.videoTracks;
	const id = tracks[Number(track.slice(1)) - 1]!.id;
	return Object.values(seq.clips).find((c) => c.trackId === id && c.start === at)!.id;
};
const adjustment = (b: Builder, at: number, frames: number, track = 'V4'): string =>
	b.tx([{ type: 'clip.addAdjustment', at, duration: frames, track, ref: '$a' }]).refs.$a!;

/** Subtitles as the pixel-pop template makes them: a scale and opacity pop, then a slow shake. */
function subtitles(b: Builder, at: number, words: string[], each: number) {
	for (const [i, text] of words.entries()) {
		const start = at + i * each;
		const clip = b.tx([
			{
				type: 'clip.addText',
				at: start,
				duration: each,
				track: 'V5',
				content: {
					text,
					style: {
						fontId: Object.keys(b.doc.fonts)[0]!,
						weight: 700,
						sizePx: 98,
						fill: [1, 1, 1, 1],
						strokes: [{ color: [0.68, 0, 1, 1], widthPx: 11.5, position: 'outside' }],
						shadow: { color: [0.13, 0.11, 0.35, 0.8], angleDeg: 0, distancePx: 0, blurPx: 12 },
					},
				},
				box: { width: 1440, height: 108, autoSize: 'none' },
				transform: { position: [960, 880] },
				ref: '$t',
			},
		]).refs.$t!;
		const t = b.effect(clip, 'jasper.transform', { useCompShutterAngle: false, shutterAngle: 360 });
		b.keys(
			['effect', t, 'scaleHeight'],
			[
				[start, 75],
				[start + 6, 108],
				[start + 10, 100],
			],
		);
		b.keys(
			['effect', t, 'opacity'],
			[
				[start, 0],
				[start + 3, 100],
			],
		);
		b.effect(clip, 'jasper.s.shake', {
			amplitude: 0.6,
			frequency: 1,
			wrapX: 'no',
			wrapY: 'no',
			xRandAmp: 0.267,
			yRandAmp: 0.133,
			tiltRandAmp: 1,
		});
	}
}

const REFLECT = { wrapX: 'reflect', wrapY: 'reflect' };
const SECTIONS: Section[] = [
	{
		name: 'titles',
		frames: 150,
		build(b, at, m) {
			place(b, m.pattern, at, 70, 'V1');
			place(b, m.pattern, at + 70, 80, 'V1', 2);
			subtitles(b, at, ['HELLO', 'pixel art', '60 fps!', 'ñandú', 'last'], 30);
		},
	},
	{
		name: 'adjustments',
		frames: 180,
		build(b, at, m) {
			place(b, m.pattern, at, 180, 'V1', 0.5);
			subtitles(b, at, ['one', 'two', 'three'], 60);
			const kit = adjustment(b, at + 10, 20);
			b.effect(kit, 'jasper.replicate', { count: 3 });
			for (const [reflectionCenter, reflectionAngle] of [
				[[0.5, 0.25], -90],
				[[0.5, 0.75], 90],
				[[0.25, 0.5], 180],
				[[0.75, 0.5], 0],
			] as const)
				b.effect(kit, 'jasper.mirror', { reflectionCenter, reflectionAngle });
			const move = b.effect(kit, 'jasper.transform', { useCompShutterAngle: false, shutterAngle: 360 });
			b.keys(
				['effect', move, 'position'],
				[
					[at + 10, [0.5, -0.5]],
					[at + 30, [0.5, 0.5]],
				],
			);
			const slide = adjustment(b, at + 60, 40);
			const offset = b.effect(slide, 'jasper.offset');
			b.keys(
				['effect', offset, 'shiftCenterTo'],
				[
					[at + 60, [960, 540]],
					[at + 80, [1920, 540]],
					[at + 100, [2880, 540]],
				],
			);
			const blur = b.effect(slide, 'jasper.directional-blur', { direction: 90 });
			b.keys(
				['effect', blur, 'blurLength'],
				[
					[at + 60, 0],
					[at + 100, 80],
				],
			);
			// On its own track: with adjustment layers on two tracks the composition draws the stack on canvases of its own. With
			// one it captures the page, which misplaces a layer that has a padded shader effect and a CSS shadow.
			const shake = adjustment(b, at + 120, 50, 'V6');
			b.effect(shake, 'jasper.s.shake', {
				amplitude: 0.5,
				frequency: 14,
				seed: 3,
				motionBlur: true,
				...REFLECT,
			});
		},
	},
	{
		name: 'keying',
		frames: 200,
		build(b, at, m) {
			place(b, m.pattern, at, 200, 'V1', 1);
			const key = (start: number, frames: number) => {
				const clip = place(b, m.green, start, frames, 'V2');
				b.effect(clip, 'jasper.ultra-key', { keyColor: [0, 1, 0.004, 1] });
				b.effect(clip, 'jasper.alpha-glow', {
					glow: 18,
					startColor: [1, 1, 1, 1],
					endColor: [0.75, 0.75, 0.75, 1],
					useEndColor: true,
				});
				return clip;
			};
			const a = key(at, 60);
			const t = b.effect(a, 'jasper.transform', { useCompShutterAngle: false, shutterAngle: 360 });
			b.keys(
				['effect', t, 'position'],
				[
					[at, [0.5, 1.4]],
					[at + 20, [0.5, 0.5]],
				],
			);
			const c = key(at + 60, 60);
			const radius = b.effect(c, 'jasper.gaussian-blur', { repeatEdge: true });
			b.keys(
				['effect', radius, 'radius'],
				[
					[at + 60, 0],
					[at + 110, 40],
				],
			);
			const levels = b.effect(c, 'jasper.levels');
			b.keys(
				['effect', levels, 'whiteOutput'],
				[
					[at + 60, 255],
					[at + 110, 150],
				],
			);
			const amp = b.effect(c, 'jasper.proc-amp');
			b.keys(
				['effect', amp, 'saturation'],
				[
					[at + 60, 100],
					[at + 110, 0],
				],
			);
			const d = place(b, m.pattern, at + 120, 80, 'V2', 1);
			b.effect(d, 'jasper.s.vhs-damage', { downsampleResolution: 720, lut1Strength: 0.6 });
			b.effect(d, 'jasper.s.tv-damage', { receptionMaster: 0.16, staticAmplitude: 0.7 });
			subtitles(b, at, ['key', 'blur', 'damage'], 60);
		},
	},
	{
		name: 'stills',
		frames: 180,
		build(b, at, m) {
			b.tx([{ type: 'clip.addSolid', at, duration: 180, track: 'V1', color: [0.1, 0.12, 0.2, 1] }]);
			const still = (start: number, frames: number) => {
				const clip = place(b, m.avatar, start, frames, 'V3');
				b.effect(clip, 'jasper.s.shake', {
					amplitude: 0.8,
					frequency: 2,
					xRandAmp: 0.2,
					yRandAmp: 0.1,
					tiltRandAmp: 1,
					...REFLECT,
				});
				return clip;
			};
			const a = still(at, 90);
			b.effect(a, 'jasper.drop-shadow', { distance: 25, softness: 50, opacity: 75, direction: 135 });
			b.effect(a, 'jasper.alpha-glow', { glow: 18, startColor: [1, 1, 1, 1] });
			b.tx([
				{
					type: 'transition.add',
					clipId: a,
					edge: 'in',
					effectId: 'jasper.smooth-slide',
					duration: 30,
					params: { direction: 'up' },
				},
				{
					type: 'transition.add',
					clipId: a,
					edge: 'out',
					effectId: 'jasper.smooth-slide',
					duration: 30,
					params: { direction: 'down' },
				},
			]);
			const back = place(b, m.avatar, at + 100, 80, 'V2');
			b.effect(back, 'jasper.gaussian-blur', { radius: 60, repeatEdge: true });
			b.effect(back, 'jasper.levels', { whiteOutput: 150 });
			b.effect(still(at + 100, 80), 'jasper.drop-shadow', { distance: 25, softness: 50 });
			subtitles(b, at, ['avatar', 'slides', 'away'], 60);
		},
	},
	{
		name: 'card',
		frames: 120,
		build(b, at, m) {
			const clip = place(b, m.pattern, at, 120, 'V1');
			b.tx([{ type: 'clip.setSpeed', clipIds: [clip], rate: 1.5, ripple: false }]);
			b.tx([
				{
					type: 'clip.addComposition',
					composition: { mediaId: m.page, id: 'page' },
					at,
					duration: 120,
					track: 'V4',
				},
			]);
			subtitles(b, at, ['card', 'day 1'], 60);
		},
	},
	{
		name: 'sound',
		frames: 360,
		build(b, at, m) {
			place(b, m.pattern, at, 200, 'V1');
			const voice = [0, 60, 120, 180, 240, 300].map((f) => place(b, m.tone, at + f, 60, 'A1', 0.3 + f / 60));
			b.effect(voice[1]!, 'jasper.audio.scientific-filter', {
				type: 'butterworth',
				mode: 'bandPass',
				order: 4,
				cutoff: 420,
				highCutoff: 2900,
			});
			b.effect(voice[1]!, 'jasper.audio.distortion', { drive: 16, curve: 'tube', output: -8.5, mix: 85 });
			b.effect(voice[3]!, 'jasper.audio.delay', { time: 300, feedback: 45, mix: 40 });
			b.effect(voice[4]!, 'jasper.audio.studio-reverb', {
				preDelay: 20,
				decay: 1.5,
				damping: 45,
				roomSize: 80,
				mix: 60,
			});
			for (const f of [60, 180, 300])
				b.tx([
					{
						type: 'transition.add',
						trackId: 'A1',
						at: at + f,
						effectId: 'jasper.constant-power',
						duration: 6,
					},
				]);
			const hit = place(b, m.noise, at + 90, 120, 'A2');
			b.tx([
				{ type: 'transition.add', clipId: hit, edge: 'out', effectId: 'jasper.constant-power', duration: 40 },
			]);
		},
	},
];

/** Generated media: the same command gives the same files with one FFmpeg build. */
function makeMedia(dir: string): Record<Exclude<keyof Media, 'page'>, string> {
	mkdirSync(dir, { recursive: true });
	const ff = ffmpegPath();
	if (!ff) throw new Error('ffmpeg is not installed');
	const h264 = fixtureH264Args(
		spawnSync(ff, ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout,
		process.env.JASPER_FFMPEG_LGPL_ONLY === '1',
	);
	const make = (name: string, args: string[]) => {
		const file = join(dir, name);
		if (existsSync(file)) return file;
		const r = spawnSync(
			ff,
			[
				'-y',
				'-v',
				'error',
				'-bitexact',
				...args,
				'-fflags',
				'+bitexact',
				'-flags',
				'+bitexact',
				'-threads',
				'1',
				file,
			],
			{ encoding: 'utf8' },
		);
		if (r.status !== 0) throw new Error(`${name}: ${r.stderr}`);
		return file;
	};
	const bt709 = [
		'-color_primaries',
		'bt709',
		'-color_trc',
		'bt709',
		'-colorspace',
		'bt709',
		'-color_range',
		'tv',
	];
	const to709 = 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p';
	return {
		pattern: make('pattern.mp4', [
			'-f',
			'lavfi',
			'-i',
			'testsrc2=size=1920x1080:rate=60:duration=6',
			'-vf',
			to709,
			...h264,
			...bt709,
		]),
		// A person-sized orange shape with a soft edge that sways over a green screen.
		green: make('green.mp4', [
			...['-f', 'lavfi', '-i', 'color=0x00ff01:size=480x270:rate=60:duration=4'],
			'-vf',
			`format=gbrp,geq=r='255*lt(hypot((X-240-60*sin(T*3))/70,(Y-150)/110),1)':g='if(lt(hypot((X-240-60*sin(T*3))/70,(Y-150)/110),1),120+Y/4,255)':b='1',scale=1920:1080:flags=bicubic,${to709}`,
			...h264,
			...bt709,
		]),
		avatar: make('avatar.png', [
			...['-f', 'lavfi', '-i', 'color=black:size=900x1000:duration=1:rate=1'],
			'-vf',
			"format=rgba,geq=r='160+60*sin(X/40)':g='70+Y/9':b='200-Y/8':a='255*clip(12*(1-hypot((X-450)/400,(Y-500)/470)),0,1)'",
			...['-frames:v', '1'],
		]),
		tone: make('tone.wav', [
			...[
				'-f',
				'lavfi',
				'-i',
				"aevalsrc='0.3*sin(2*PI*220*t)*(0.6+0.4*sin(2*PI*3*t))+0.1*sin(2*PI*1760*t)|0.3*sin(2*PI*220*t+0.5)*(0.6+0.4*sin(2*PI*3*t))':s=48000:d=8",
			],
			...['-c:a', 'pcm_s24le'],
		]),
		noise: make('noise.wav', [
			'-f',
			'lavfi',
			'-i',
			'anoisesrc=seed=7:color=pink:amplitude=0.4:sample_rate=48000:duration=3',
			'-ac',
			'2',
			'-c:a',
			'pcm_s24le',
		]),
	};
}

async function main() {
	const appdir = arg('appdir');
	if (!appdir) throw new Error('Usage: micro.ts --appdir <new dir> [--only titles,keying]');
	const only = arg('only')?.split(',');
	const sections = SECTIONS.filter((s) => !only || only.includes(s.name));
	if (sections.length !== (only?.length ?? SECTIONS.length))
		throw new Error(`Sections: ${SECTIONS.map((s) => s.name).join(', ')}`);
	const files = makeMedia(resolve(appdir, 'micro-media'));
	const { startEngine } = await import('../../../apps/engine/src/index.ts');
	const engine = await startEngine({ appdir: resolve(appdir), port: 0, logger: false });
	try {
		const post = async <T>(path: string, body: unknown): Promise<T> => {
			const r = await fetch(`${engine.url}${path}`, {
				method: 'POST',
				headers: { authorization: `Bearer ${engine.token}`, 'content-type': 'application/json' },
				body: JSON.stringify(body),
			});
			if (!r.ok) throw new Error(`${path}: ${r.status} ${(await r.text()).slice(0, 800)}`);
			return (await r.json()) as T;
		};
		const b = new Builder();
		b.tx([
			{ type: 'sequence.updateSettings', sequenceId: b.seqId, settings: { frameRate: { num: 60, den: 1 } } },
			{ type: 'track.add', kind: 'video', count: 3 },
			{ type: 'font.add', family: 'JetBrains Mono' },
		]);
		const register = async (path: string) => {
			const r = await post<{ items: RegisteredMedia[]; errors: unknown[] }>('/api/media/register', {
				projectId: b.doc.projectId,
				paths: [path],
			});
			if (!r.items[0]) throw new Error(`${path}: ${JSON.stringify(r.errors)}`);
			return b.media(r.items[0]);
		};
		const media = {} as Media;
		for (const [name, file] of Object.entries(files))
			media[name as keyof typeof files] = await register(file);
		if (sections.some((s) => s.name === 'card'))
			media.page = b.media(
				await post<RegisteredMedia>('/api/mg-bundles/import-html', {
					path: join(ROOT, 'fixtures/html-composition/page.html'),
					width: 1920,
					height: 1080,
					fps: 60,
				}),
			);
		let at = 0;
		for (const s of sections) {
			console.log(`${s.name}: frames ${at}–${at + s.frames}`);
			s.build(b, at, media);
			at += s.frames;
		}
		// The project's file as the engine stores it: a request can only create an empty project with an id of its own.
		const dir = join(resolve(appdir), 'projects', b.doc.projectId);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'project.jasper'), JSON.stringify(b.envelope()));
		console.log(`project ${b.doc.projectId} sequence ${b.seqId}`);
	} finally {
		await engine.stop();
	}
}

if (process.argv[1]?.endsWith('micro.ts'))
	main().then(
		() => process.exit(0),
		(e) => {
			console.error(e);
			process.exit(1);
		},
	);
