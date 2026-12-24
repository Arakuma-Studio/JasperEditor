// The clip readers of one render of the offline mixer (export, sound check stems, analysis): clips that play their file
// as it is read the shared chunks of `source-pcm.ts`; the others get an ffmpeg of their own (`clipDecodeArgs`).
import type { ChildProcess } from 'node:child_process';
import {
	type AudioStream,
	type ClipReader,
	FLICKS_PER_SECOND,
	flicksPerFrame,
	frameToSample,
	type RenderAudioClip,
	type RenderSnapshot,
} from '@jasper/project';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { clipDecodeArgs, needsSampleExactDecode, PcmStreamReader } from './decode.ts';
import type { MixSource } from './mixdown.ts';
import { type PcmSpan, PcmSpanReader, pcmSpan, prefetchSpan } from './source-pcm.ts';

/** Sequence time before a clip starts when its source begins to decode. */
const AHEAD_SECONDS = 10;

type At = { offset: number; length: number; sampleRate: number };

export class ClipDecoders {
	/** Decoders of single clips started. */
	started = 0;
	private next = 0;
	private readonly stop = new AbortController();
	constructor(
		private readonly o: {
			ff: Ffmpeg;
			snapshot: RenderSnapshot;
			media(mediaId: string): MixSource | null;
			soxr: boolean;
			signal?: AbortSignal | undefined;
			onSpawn?: ((child: ChildProcess) => void) | undefined;
			/** Clips that will be opened (default all). */
			plays?(clip: RenderAudioClip): boolean;
		},
	) {}

	private source(clip: RenderAudioClip): { media: MixSource; stream: AudioStream } | null {
		const media = this.o.media(clip.mediaId);
		const stream =
			media?.streams.find((s) => s.index === clip.channels.streamIndex) ??
			media?.streams.find((s) => s.type === 'audio');
		return media && stream ? { media, stream } : null;
	}

	private span(clip: RenderAudioClip, at: At): PcmSpan | null {
		const s = this.source(clip);
		return s && pcmSpan(clip, s.media, s.stream, this.o.snapshot.settings.fps, at, this.o.soxr);
	}

	/** A reader of the clip's shared source, or null when the clip needs a decoder of its own (or is offline). */
	shared(clip: RenderAudioClip, at: At): ClipReader | null {
		this.lookAhead(clip, at.sampleRate);
		const span = this.span(clip, at);
		return span && new PcmSpanReader(this.o.ff, span, this.o.signal);
	}

	/** An ffmpeg that decodes only this clip; null = offline. */
	own(clip: RenderAudioClip, at: At): ClipReader | null {
		const s = this.source(clip);
		if (!s) return null;
		const { args, channels } = clipDecodeArgs({
			clip,
			path: s.media.path,
			stream: s.stream,
			fps: this.o.snapshot.settings.fps,
			sampleRate: at.sampleRate,
			offset: at.offset,
			length: at.length,
			soxr: this.o.soxr,
			sampleExact: needsSampleExactDecode(s.media, s.stream),
		});
		const child = this.o.ff.spawnRaw(args, {
			...(this.o.signal ? { signal: this.o.signal } : {}),
			...(this.o.onSpawn ? { onSpawn: this.o.onSpawn } : {}),
		});
		this.started++;
		return new PcmStreamReader(channels, child);
	}

	open(clip: RenderAudioClip, at: At): ClipReader | null {
		return this.shared(clip, at) ?? this.own(clip, at);
	}

	/** Starts decoding the sources of the clips that start soon after `clip`. */
	private lookAhead(clip: RenderAudioClip, sampleRate: number): void {
		const clips = this.o.snapshot.audioClips;
		const fps = this.o.snapshot.settings.fps;
		const until = clip.start + (AHEAD_SECONDS * FLICKS_PER_SECOND) / flicksPerFrame(fps);
		const signal = this.o.signal ? AbortSignal.any([this.o.signal, this.stop.signal]) : this.stop.signal;
		for (; this.next < clips.length && clips[this.next]!.start <= until; this.next++) {
			const c = clips[this.next]!;
			if (c.start <= clip.start || c.generator || this.o.plays?.(c) === false) continue;
			const head = c.headHandle ?? 0;
			const length = frameToSample(head + c.duration, fps, sampleRate);
			const span = this.span(c, { offset: 0, length, sampleRate });
			if (span) prefetchSpan(this.o.ff, span, signal);
		}
	}

	/** Stops the decoders started ahead of clips that were not opened. */
	close(): void {
		this.stop.abort();
	}
}
