// Messages between the page and the preview worker.
import type { VideoFacts } from '@jasper/frame-program';
import type { Lut } from '@jasper/project';
import type { SnapshotDelta } from './delta.ts';

/** Frames [start, end) the engine leaves to the browser's own layers, and why. */
export type Refused = { start: number; end: number; reason: string };

export type PreviewStats = {
	/** Different frames shown and frames that were due but not shown while playing, since playback began. */
	shown: number;
	late: number;
	decoded: number;
	restarts: number;
	decoders: number;
	cachedFrames: number;
	cachedBytes: number;
	/** Milliseconds of the last frames: planning and drawing on this thread. */
	workMs: number;
	drawnPasses: number;
};

export type ViewOptions = {
	/** Output pixels per sequence pixel. */
	scale: number;
	/** Play proxies where there are some. */
	proxies: boolean;
	/** The monitor's transform of the working space; null = shown as it is. */
	display: { key: string; lut: Lut } | null;
};

export type ToWorker =
	| {
			type: 'open';
			canvas: OffscreenCanvas;
			/** Origin of the engine's routes. */
			origin: string;
			/** Bytes of decoded frames to keep. */
			cache: number;
	  }
	| {
			type: 'doc';
			delta: SnapshotDelta;
			/** By media id; given again when the project's media change. */
			facts: Record<string, VideoFacts> | null;
			/** Scrubbing copies by media id, shown until the original's picture is decoded; given again when they change. */
			copies: Record<string, string> | null;
			/** More web compositions may have been captured. */
			pages: boolean;
			/** Clip ids the page keeps for itself (a text being edited in place), with the reason. */
			held: Record<string, string>;
			/** Stretches it draws for reasons of its own (a rendered preview file). */
			left: Refused[];
			view: ViewOptions;
	  }
	/**
	 * The document as a gesture has it now, this one frame of it: drawn instead of the last `doc` while the playhead
	 * stands there. `first`: the delta builds on nothing. Null = the gesture is over.
	 */
	| { type: 'gesture'; frame: number; doc: { delta: SnapshotDelta; first: boolean } | null }
	/** Show this frame. `moving`: more follow at once (a scrub), a near picture will do meanwhile. */
	| { type: 'seek'; frame: number; moving: boolean }
	/** The transport is at `frame` and plays; `at` = milliseconds of the shared clock (time origin + now). */
	| { type: 'play'; frame: number; at: number; fps: number }
	| { type: 'pause'; frame: number }
	| { type: 'fonts' }
	| { type: 'read'; id: number; what: ReadRequest }
	/** Another picture of the document, kept up to date while the playhead stands still; null = no longer. */
	| { type: 'view'; id: number; view: ViewRequest | null }
	| { type: 'ping'; id: number };

export type ReadRequest =
	/** The finished frame on screen (working signal), at most `max` wide. */
	| { kind: 'frame'; max: number }
	/** The graded picture of a clip at the frame on screen, before it is placed; whole. */
	| { kind: 'layer'; clipId: string; max: number }
	/** `size` × `size` pixels of the graded picture on screen around a point of the frame: this clip's, else the uppermost. */
	| { kind: 'sample'; clipId: string | null; x: number; y: number; size: number };

/** A frame, at most `max` wide: the whole picture, or one clip of it alone. */
export type ViewRequest = { frame: number; clipId: string | null; max: number };
/** `exact`: in full quality; else a stand-in, another reply follows. `refused`: the page has to draw it. */
export type ViewReply = { picture: NonNullable<ReadReply>; exact: boolean } | { refused: string };

/** Straight RGBA, rows from the top. */
export type ReadReply = { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> } | null;

export type FromWorker =
	| { type: 'opened' }
	/** This browser or machine cannot run the engine. */
	| { type: 'unavailable'; reason: string }
	/** A frame is on screen. `exact`: with every picture in full quality; else a stand-in while they come. */
	| { type: 'shown'; frame: number; exact: boolean }
	| { type: 'refused'; spans: Refused[] }
	/** The frame of the gesture under way cannot be drawn: the page needs its document. */
	| { type: 'gesture-refused' }
	| { type: 'waiting'; waiting: boolean }
	| { type: 'stats'; stats: PreviewStats }
	| { type: 'read'; id: number; reply: ReadReply }
	| { type: 'view'; id: number; reply: ViewReply }
	| { type: 'problem'; message: string }
	| { type: 'pong'; id: number };
