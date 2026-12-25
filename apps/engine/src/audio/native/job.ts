// The mix of a render snapshot as the native engine's job (native/audio, job.rs): plain numbers, decoded files and
// effects with constant settings. What the engine cannot do is named: a clip whose effects or source it does not know is
// rendered alone by the JavaScript mixer (`stems`, a file the job reads); a mix it cannot do at all throws
// `NativeUnsupported` and goes through the JavaScript mixer whole.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { conversionMatrix, type Layout, layoutFromChannels, type Mixdown } from '@jasper/audio-dsp';
import { type AudioKernel, effectKernel } from '@jasper/audio-fx';
import {
	type Animatable,
	audioProcessorFactory,
	clampFadeValue,
	clipClock,
	expressionBindingOf,
	flicksPerFrame,
	formatWidth,
	isAnimated,
	MIX_BLOCK,
	type RenderAudioClip,
	type RenderSnapshot,
	type RenderStrip,
	rovingRuns,
	segmentShape,
	spanOf,
} from '@jasper/project';
import { engineCodeId, toolId } from '../../export/range-renderer.ts';
import type { Ffmpeg } from '../../tools/ffmpeg.ts';
import { ENGINE_VERSION } from '../../version.ts';
import { clipDecodeArgs, needsSampleExactDecode } from '../decode.ts';
import type { MixSource } from '../mixdown.ts';
import { pcmPath } from '../pcm-files.ts';
import { joinFadeSamples } from '../pieces.ts';
import {
	CHUNK_GUARD,
	CHUNK_SECONDS,
	chunkArgs,
	type PcmSource,
	pcmSpan,
	sourceKey,
	stampOf,
} from '../source-pcm.ts';

/** `job.rs` `VERSION`. */
export const JOB_VERSION = 2;
/** Samples (all channels) of a clip the engine runs effects on in memory (`MAX_FX_SAMPLES`, job.rs). */
const MAX_EFFECT_SAMPLES = 64 * 1024 * 1024;
/** Changes when a decoded clip would sound different without its settings having changed. */
const DECODE_VERSION = `${ENGINE_VERSION}/1`;

/** Why a mix goes through the JavaScript engine. */
export class NativeUnsupported extends Error {}

type Lane = {
	value: number;
	keys?: { t: number; v: number; hold?: boolean; ease?: [number, number, number, number] }[];
};
type Audio = { file: number; count: number; chunk: number; per: number; from: number; map: number[] };
type Make =
	| { kind: 'decode'; args: string[] }
	| { kind: 'fx'; audio: Audio; chain: AudioKernel[] }
	| { kind: 'given' };
type PcmFile = { path: string; channels: number; frames: number; make: Make };

/** A clip the JavaScript mixer renders (from its first sample, `frames` long) into `path`. */
export type ClipStem = {
	clip: RenderAudioClip;
	reason: string;
	path: string;
	channels: 1 | 2 | 6;
	frames: number;
};

export type NativeJob = {
	/** What the process reads. */
	job: Record<string, unknown>;
	stems: ClipStem[];
	/** File of the results kept between renders (`keep`). */
	pack: string | null;
	/** Clip ids, in the job's order (of the parts one after the other). */
	clips: string[];
	channels: number;
};

/** One range of the sequence, mixed from its own snapshot: `length` samples from sample `start`. */
export type NativePart = { snapshot: RenderSnapshot; start: number; length: number };

export type NativeJobOptions = {
	ff: Ffmpeg;
	/** Folder of the decoded files. */
	cacheDir: string;
	/** Keep the results for the next render of this programme, which then only renders what changed. */
	keep?: boolean;
	/** The ranges the programme plays one after the other (one, usually). */
	parts: readonly NativePart[];
	media(mediaId: string): MixSource | null;
	soxr: boolean;
	outputLayout?: Layout | undefined;
	mixdown?: Mixdown | undefined;
	onlyTracks?: ReadonlySet<string> | undefined;
	onlyClips?: ReadonlySet<string> | undefined;
	tap?: 'master' | 'track-inputs' | undefined;
};

function lane(a: Animatable<number>, what: string, hold = false): Lane {
	if (expressionBindingOf(a)) throw new NativeUnsupported(`${what} has an expression`);
	const kfs = a.keyframes;
	if (kfs.length === 0) return { value: a.value };
	if (rovingRuns(kfs).length > 0) throw new NativeUnsupported(`${what} has roving keyframes`);
	return {
		value: a.value,
		keys: kfs.map((k, i) => {
			const key = { t: k.time, v: k.value };
			if (hold) return { ...key, hold: true };
			const shape = i + 1 < kfs.length ? segmentShape(kfs, i) : 'linear';
			if (shape === 'linear') return key;
			if (shape === 'hold') return { ...key, hold: true };
			// (the control points of `bezierProgress`)
			const x1 = Math.min(1, Math.max(0, shape.out.influence));
			const x2 = 1 - Math.min(1, Math.max(0, shape.in.influence));
			return { ...key, ease: [x1, x1 * shape.out.slope, x2, 1 - (1 - x2) * shape.in.slope] };
		}),
	};
}

const FLAT: Animatable<number> = { value: 0, keyframes: [] };

function strip(s: RenderStrip, index: ReadonlyMap<string, number>, master: number) {
	const isMaster = index.get(s.id) === master;
	// (a strip whose output is gone feeds nothing)
	const output = s.output === null ? undefined : index.get(s.output);
	return {
		width: formatWidth(s.format),
		silent: s.silent || (!isMaster && output === undefined),
		inputMap: s.inputMap,
		volumeDb: lane(s.volumeDb, `${s.label}: volume`),
		mute: isMaster ? { value: 0 } : lane(s.mute, `${s.label}: mute`, true),
		pan: lane(s.pan, `${s.label}: pan`),
		pan51: {
			x: lane(s.pan51.x, `${s.label}: 5.1 pan`),
			y: lane(s.pan51.y, `${s.label}: 5.1 pan`),
			center: lane(s.pan51.center, `${s.label}: 5.1 centre`),
			lfe: lane(s.pan51.lfe, `${s.label}: 5.1 LFE`),
		},
		sends: s.sends.flatMap((x) => {
			const target = index.get(x.target);
			return target === undefined
				? []
				: [
						{
							target,
							preFader: x.preFader,
							levelDb: lane(x.levelDb, `${s.label}: send level`),
							pan: x.pan,
						},
					];
		}),
		...(isMaster ? {} : { output: output ?? master }),
	};
}

/** The strips the clips of `from` reach through outputs and sends. */
function reached(strips: readonly RenderStrip[], from: Iterable<string>): Set<string> {
	const byId = new Map(strips.map((s) => [s.id, s]));
	const seen = new Set<string>();
	const stack = [...from, strips[strips.length - 1]!.id];
	for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
		const s = byId.get(id);
		if (!s || seen.has(id)) continue;
		seen.add(id);
		stack.push(...(s.output === null ? [] : [s.output]), ...s.sends.map((x) => x.target));
	}
	return seen;
}

const hash = (v: unknown) => createHash('sha1').update(JSON.stringify(v)).digest('hex');

/** What a part mixes: its strips as the job has them, and its clips in order. */
function partMix(o: NativeJobOptions, part: NativePart) {
	const snap = part.snapshot;
	const mix = snap.audioMix;
	if (!mix) throw new Error('render snapshot without audioMix');
	const fps = snap.settings.fps;
	const strips = mix.strips;
	const index = new Map(strips.map((s, i) => [s.id, i]));
	const master = strips.length - 1;
	const played = new Set(strips.filter((s) => s.kind === 'track' && !s.inaudible).map((s) => s.id));
	const clips = snap.audioClips
		.filter(
			(c) =>
				played.has(c.trackId) &&
				(!o.onlyTracks || o.onlyTracks.has(c.trackId)) &&
				(!o.onlyClips || o.onlyClips.has(c.clipId)),
		)
		.map((clip) => ({ clip, span: spanOf(clip, fps, mix.sampleRate) }))
		.filter(({ span: [s0, s1] }) => s1 > part.start && s0 < part.start + part.length && s1 > s0)
		.sort((a, b) => a.span[0] - b.span[0]);
	if (o.tap === 'track-inputs') {
		// the clips as they reach their tracks, added up: every track the Mix's own format, or it converts them
		const width = formatWidth(mix.masterFormat);
		if (clips.some(({ clip }) => formatWidth(strips[index.get(clip.trackId)!]!.format) !== width))
			throw new NativeUnsupported('track inputs of several formats');
		const flat = { x: FLAT, y: FLAT, center: FLAT, lfe: FLAT };
		const plain = { volumeDb: FLAT, mute: FLAT, pan: FLAT, pan51: flat, silent: false };
		const bus: RenderStrip = { ...strips[master]!, ...plain, inputMap: 'stereo', sends: [], output: null };
		return { part, clips, strips: [strip(bus, new Map([[bus.id, 0]]), 0)], stripOf: () => 0 };
	}
	const live = reached(strips, new Set(clips.map(({ clip }) => clip.trackId)));
	for (const s of strips)
		if (live.has(s.id) && s.inserts.some((e) => e.enabled && audioProcessorFactory(e.effectId)))
			throw new NativeUnsupported(`${s.label} has effects`);
	return {
		part,
		clips,
		strips: strips.map((s) => strip(s, index, master)),
		stripOf: (c: RenderAudioClip) => index.get(c.trackId)!,
	};
}

export async function nativeJob(o: NativeJobOptions): Promise<NativeJob> {
	const snap = o.parts[0]!.snapshot;
	const mix = snap.audioMix!;
	const parts = o.parts.map((p) => partMix(o, p));
	const fps = snap.settings.fps;
	const sr = mix.sampleRate;
	const masterLayout = mix.masterFormat as Layout;
	const outputLayout = o.outputLayout ?? masterLayout;
	const clips = parts.flatMap((p) => p.clips);

	const tool = await o.ff.forTool();
	const program = toolId(o.ff.bins.audio?.binary);
	/** What makes the sound of an effect or of a clip the JavaScript mixer renders. */
	const made = [engineCodeId(), program];
	const files: PcmFile[] = [];
	/** Files that hold one clip, by path. */
	const single = new Map<string, number>();
	const stems: ClipStem[] = [];
	const file = (f: PcmFile, isNew?: () => void): number => {
		const known = single.get(f.path);
		if (known !== undefined) return known;
		isNew?.();
		single.set(f.path, files.length);
		return files.push(f) - 1;
	};
	const at = (key: string, k: number) => pcmPath(o.cacheDir, key, k);

	// the chunks of every shared source, as one run of files per source
	type Placed = { source: PcmSource; from: number; map: number[] };
	const spans = new Map<RenderAudioClip, Placed>();
	const sources = new Map<string, { source: PcmSource; k0: number; k1: number; first: number }>();
	const per = CHUNK_SECONDS * sr;
	const idOf = (s: PcmSource) => `${s.path}|${s.stamp}|${s.stream}`;
	const audioStream = (clip: RenderAudioClip) => {
		const media = o.media(clip.mediaId);
		const stream =
			media?.streams.find((s) => s.index === clip.channels.streamIndex) ??
			media?.streams.find((s) => s.type === 'audio');
		return media && stream ? { media, stream } : null;
	};
	for (const { clip, span } of clips) {
		const s = clip.generator ? null : audioStream(clip);
		const length = span[1] - span[0];
		const p = s && pcmSpan(clip, s.media, s.stream, fps, { offset: 0, length, sampleRate: sr }, o.soxr);
		if (!p) continue;
		spans.set(clip, p);
		const k0 = Math.floor(Math.max(0, p.from) / per);
		const k1 = Math.floor(Math.max(0, p.from + length - 1) / per) + 1;
		const known = sources.get(idOf(p.source));
		if (known) {
			known.k0 = Math.min(known.k0, k0);
			known.k1 = Math.max(known.k1, k1);
		} else sources.set(idOf(p.source), { source: p.source, k0, k1, first: 0 });
	}
	for (const s of sources.values()) {
		const key = await sourceKey(s.source);
		s.first = files.length;
		for (let k = s.k0; k < s.k1; k++)
			files.push({
				path: at(key, k),
				channels: s.source.channels,
				frames: per + CHUNK_GUARD,
				make: { kind: 'decode', args: tool.restrict(chunkArgs(s.source, k)) },
			});
	}

	const ids: string[] = [];
	const F = flicksPerFrame(fps);
	const jobClip = async ({ clip, span }: (typeof clips)[number], strip: number) => {
		const [s0, s1] = span;
		const length = s1 - s0;
		const source = clip.generator ? null : audioStream(clip);
		if (!clip.generator && !source) return []; // (offline: silent)
		const effects = clip.effects.filter((e) => e.enabled && audioProcessorFactory(e.effectId));
		const placed = spans.get(clip);
		let audio: Audio | null = null;
		let channels = 0;
		if (placed) {
			const s = sources.get(idOf(placed.source))!;
			channels = placed.map.length;
			audio = { file: s.first, count: s.k1 - s.k0, chunk: s.k0, per, from: placed.from, map: placed.map };
		} else if (source) {
			const d = clipDecodeArgs({
				clip,
				path: source.media.path,
				stream: source.stream,
				fps,
				sampleRate: sr,
				offset: 0,
				length,
				soxr: o.soxr,
				sampleExact: needsSampleExactDecode(source.media, source.stream),
			});
			channels = d.channels;
			const key = hash([DECODE_VERSION, stampOf(source.media.path), d.args]);
			const make: Make = { kind: 'decode', args: tool.restrict(d.args) };
			audio = whole(file({ path: at(key, 0), channels, frames: length, make }), length, channels);
		} else {
			channels = Math.max(1, Math.min(6, clip.channels.map.length || 2));
		}
		if (channels !== 1 && channels !== 2 && channels !== 6)
			throw new NativeUnsupported(`a clip of ${channels} channels`);
		if (effects.length > 0 || !audio) {
			const chain: AudioKernel[] = [];
			let reason = audio ? '' : 'a generated sound';
			if (!reason && length * channels > MAX_EFFECT_SAMPLES) reason = 'effects on a long clip';
			// (the clock of the mixer's blocks)
			const time = (i: number) => {
				const clock = clipClock(clip, s0 + i - (i % MIX_BLOCK), fps, sr);
				return clock.time + (i % MIX_BLOCK) * clock.flicksPerSample;
			};
			for (const e of reason ? [] : effects) {
				const k = effectKernel(e, sr, channels, length, time);
				if (k) chain.push(k);
				else reason ||= `effect ${e.effectId}`;
			}
			// named by what the clip plays, whatever its name, place, track and levels
			const stamp = source && [stampOf(source.media.path), source.media.path, source.stream];
			const phase = Math.round((s0 - (clip.start * sr * fps.den) / fps.num) * 1e6);
			const { sourceIn, duration, speed, mediaTime, generator, channels: own } = clip;
			const plays = [sourceIn, duration, clip.headHandle, clip.tailHandle, speed, mediaTime, generator, own];
			const how = reason ? effects : chain;
			const key = hash([made, !!reason, plays, phase, stamp, fps, sr, o.soxr, length, how]);
			const path = at(key, 0);
			const make: Make = reason ? { kind: 'given' } : { kind: 'fx', audio: audio!, chain };
			const isNew = () => {
				if (reason) stems.push({ clip, reason, path, channels: channels as 1 | 2 | 6, frames: length });
			};
			audio = whole(file({ path, channels, frames: length, make }, isNew), length, channels);
		}
		const rate = F * clip.speed.rate;
		const animated = isAnimated(clip.volumeDb);
		ids.push(clip.clipId);
		return [
			{
				strip,
				s0,
				s1,
				start: clip.start,
				duration: clip.duration,
				sourceIn: clip.sourceIn,
				flicksPerFrame: clip.speed.reverse ? -rate : rate,
				gainDb: clip.gainDb,
				volumeDb: animated ? lane(clip.volumeDb, 'a clip volume') : { value: clip.volumeDb.value },
				pan: isAnimated(clip.pan) ? lane(clip.pan, 'a clip pan') : { value: clip.pan.value },
				constantPower: channels === 1 && clip.monoPanLaw === '-3dB',
				...(clip.nestGain?.length ? { nest: clip.nestGain.map((r) => [r.start, r.end, r.db]) } : {}),
				...(clip.fades?.length
					? {
							fades: clip.fades.map((f) => ({
								rises: f.type === 'in',
								start: f.start,
								frames: f.frames,
								curve: f.curve,
								...(f.shape
									? { cosine: f.shape.type === 'cosine', value: clampFadeValue(f.shape.value) }
									: {}),
							})),
						}
					: {}),
				audio,
			},
		];
	};
	const jobParts = [];
	for (const { part, clips, strips, stripOf } of parts) {
		const own: Record<string, unknown>[] = [];
		for (const c of clips) own.push(...(await jobClip(c, stripOf(c.clip))));
		jobParts.push({ start: part.start, length: part.length, strips, clips: own });
	}
	const out = conversionMatrix(masterLayout, outputLayout, o.mixdown ?? 'frontRear');
	const pack = o.keep
		? join(o.cacheDir, hash(['pack', program, snap.sequenceId, sr, out]), 'mix.pack')
		: null;
	return {
		job: {
			version: JOB_VERSION,
			sampleRate: sr,
			fps: [fps.num, fps.den],
			ffmpeg: tool.binary,
			ffmpegArgs: tool.before,
			out,
			fold: conversionMatrix('5.1', 'stereo', o.mixdown ?? 'frontRear'),
			clipFold: conversionMatrix('5.1', 'stereo'),
			...(pack ? { pack } : {}),
			files,
			parts: jobParts,
			joinFade: joinFadeSamples(sr),
		},
		stems,
		pack,
		clips: ids,
		channels: out.length,
	};
}

function whole(file: number, frames: number, channels: number): Audio {
	return { file, count: 1, chunk: 0, per: Math.max(1, frames), from: 0, map: [...Array(channels).keys()] };
}

/** The snapshot whose track inputs are a clip alone at its source level: `renderPass1` writes a stem from it. */
export function stemSnapshot(snapshot: RenderSnapshot, s: ClipStem): RenderSnapshot {
	const mix = snapshot.audioMix!;
	const format = layoutFromChannels(s.channels);
	const { fades: _f, nestGain: _n, monoPanLaw: _m, ...clip } = s.clip;
	const master = mix.strips[mix.strips.length - 1]!;
	const plain: RenderStrip = {
		...master,
		format,
		outputFormat: null,
		inserts: [],
		sends: [],
		volumeDb: FLAT,
		mute: FLAT,
		pan: FLAT,
		inputMap: 'stereo',
		silent: false,
		inaudible: false,
	};
	return {
		...snapshot,
		videoTracks: [],
		audioClips: [{ ...clip, trackId: 'stem', gainDb: 0, volumeDb: FLAT, pan: FLAT }],
		audioMix: {
			...mix,
			masterFormat: format,
			loudness: null,
			strips: [{ ...plain, id: 'stem', kind: 'track', output: master.id, outputFormat: format }, plain],
		},
	};
}
