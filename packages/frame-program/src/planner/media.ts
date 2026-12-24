// Which picture of a file a clip shows, from integers.
import {
	FLICKS_PER_SECOND,
	type FramePick,
	type FrameTimes,
	frameIndexAt,
	type MediaAsset,
	type MediaHandle,
	pickFrames,
	type Rational,
	type TimeInterpolation,
} from '@jasper/project';
import type { ResourceRef, SourceDef, VideoColor } from '../contract.ts';
import { UNMATTE_FS } from '../shaders/layer.ts';
import type { Emitter } from './emit.ts';
import { uniform } from './plan-passes.ts';

/** What the planner must know of a video file (the engine's probe). */
export type VideoFacts = {
	/** The stream's own frame rate. */
	rate: Rational;
	/** Pictures in the stream; null = unknown (the last picture repeats). */
	frames: number | null;
	/** Presentation times in seconds from the first picture, ascending: files whose frame rate varies. */
	times?: ArrayLike<number>;
	/** The rate varies and `times` is not known: the executor picks by time; blended frames are refused. */
	variable?: boolean;
	color: VideoColor;
};

/** What browsers assume of a file that does not say: BT.709 from 720 lines on, BT.601 below, limited range. */
export function assumedVideoColor(height: number): VideoColor {
	return { matrix: height >= 720 ? 'bt709' : 'bt601', range: 'tv', siting: 'center', bitDepth: 8 };
}

/** What the probe of a media says of its video; null = it has none. */
export function videoFactsOf(asset: Pick<MediaAsset, 'probe'>): VideoFacts | null {
	const v = asset.probe.streams.find((s) => s.type === 'video');
	if (v?.type !== 'video') return null;
	const m = v.color.matrix;
	// Untagged footage is BT.709 whatever its size, as previews and exports have always shown it (docs/wp-notes/time.md §15).
	const matrix = /^bt2020/.test(m)
		? 'bt2020'
		: m === 'bt470bg' || m === 'smpte170m'
			? 'bt601'
			: /^(?:gbr|rgb)$/.test(m)
				? 'rgb'
				: 'bt709';
	return {
		rate: v.frameRate,
		frames: null,
		...(asset.probe.variableFrameRate ? { variable: true } : {}),
		color: { matrix, range: v.color.range, siting: 'center', bitDepth: v.bitDepth },
	};
}

export class VideoFile {
	readonly source: number;
	private readonly table: FrameTimes | null;

	constructor(
		private readonly emit: Emitter,
		id: string,
		readonly def: VideoSource,
		private readonly facts: VideoFacts,
		private readonly loop: boolean,
		/** What is left to do to its alpha. */
		private readonly alpha: { matte: readonly number[]; invert: boolean } | null = null,
	) {
		this.source = emit.source(`video:${id}`, () => def);
		this.table = facts.times
			? { kind: 'list', times: facts.times }
			: facts.variable
				? null
				: { kind: 'cfr', rate: facts.rate, count: facts.frames ?? Number.MAX_SAFE_INTEGER };
	}

	/** The pictures shown at file time `flicks`, or null when only the executor can tell. */
	pick(flicks: number, mode: TimeInterpolation): FramePick | null {
		if (!this.table) return null;
		return pickFrames(this.table, this.seconds(flicks), mode);
	}

	private seconds(flicks: number): number {
		const t = Math.max(0, flicks) / FLICKS_PER_SECOND;
		const { frames, rate } = this.facts;
		return this.loop && frames ? t % ((frames * rate.den) / rate.num) : t;
	}

	/** The picture at file time `flicks`. */
	at(flicks: number): ResourceRef {
		if (!this.table)
			return this.upright(this.emit.use(this.source, 'at', -1, Math.max(0, Math.round(flicks))));
		return this.frame(frameIndexAt(this.table, this.seconds(flicks)));
	}

	/** Picture number `index`. */
	frame(index: number): ResourceRef {
		const { times, rate } = this.facts;
		const start = times
			? times[index]! * FLICKS_PER_SECOND
			: (index * rate.den * FLICKS_PER_SECOND) / rate.num;
		return this.upright(this.emit.use(this.source, 'nearest', index, Math.round(start)));
	}

	/** The stored picture with its alpha as interpreted. */
	private upright(ref: ResourceRef): ResourceRef {
		const { alpha, def, emit } = this;
		if (!alpha || (!alpha.invert && alpha.matte.every((v) => v === 0))) return ref;
		return emit.pass({
			label: 'unmatte',
			fragment: UNMATTE_FS,
			size: def,
			inputs: { u_in: { ref, filter: 'nearest' } },
			uniforms: [[uniform('u_matte', ...alpha.matte), uniform('u_invert', alpha.invert ? 1 : 0)]],
		});
	}
}

type VideoSource = Extract<SourceDef, { kind: 'video' }>;

/** A project video as its interpretation reads it. */
export function videoFile(
	emit: Emitter,
	mediaId: string,
	m: MediaHandle,
	facts: VideoFacts,
	loop: boolean,
): VideoFile {
	const a = m.pixel?.alpha;
	const field = m.pixel?.deinterlace;
	// What a decoder cannot undo itself: a file premultiplied over a colour, an alpha ignored and then inverted.
	const own = a && (a.mode === 'premultiplied' || (a.mode === 'ignore' && a.invert)) ? a : null;
	const def: VideoSource = {
		kind: 'video',
		mediaId,
		width: m.width ?? 1,
		height: m.height ?? 1,
		opaque: !m.alpha,
		color: facts.color,
		alpha: !m.alpha || a?.mode === 'ignore' ? 'none' : own ? 'premultiplied' : 'straight',
		...(a?.invert && !own ? { invertAlpha: true } : {}),
		rotation: m.rotation ?? 0,
		...(field ? { deinterlace: field === 'upper' ? ('top' as const) : ('bottom' as const) } : {}),
		store: emit.deep && facts.color.bitDepth > 8 ? 'rgba16f' : 'rgba8',
	};
	return new VideoFile(emit, mediaId, def, facts, loop, own);
}
