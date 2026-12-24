// What the planner asks of its host. Everything is answered at once: a host loads and measures before it plans.
import type { FxPixels, HdrImage, Lut, OcioConfig, ParsedModel, Rational } from '@jasper/project';
import type { BakeRequest } from '../contract.ts';
import type { BakePlanner } from './bakes.ts';
import type { Emitter } from './emit.ts';
import type { VideoFacts } from './media.ts';

export type PlanAssets = {
	/** A `.cube` (or other LUT) media, parsed; null = missing or unreadable. */
	lut?(mediaId: string): Lut | null;
	/** An OCIO configuration media. */
	colorConfig?(mediaId: string): OcioConfig | null;
	/** An image media whose pixels a simulation reads while planning. */
	pixels?(mediaId: string): FxPixels | null;
	/**
	 * RGBA of one picture of a request (`index` as in `SourceUse`): solid text is traced from its letters. Asked for the
	 * frames that need it only; a host that has not drawn it yet throws and plans again.
	 */
	baked?(request: BakeRequest, index: number): FxPixels | null;
	/** A 3D model and the straight RGBA8 base colour picture of each of its primitives. */
	model?(mediaId: string): { model: ParsedModel; textures: readonly (FxPixels | null)[] } | null;
	/** A Radiance panorama. */
	panorama?(mediaId: string): HdrImage | null;
};

export type PlanOptions = {
	/** Output pixels per sequence pixel, 0…1 (default 1). */
	scale?: number;
	/**
	 * Bits per channel between passes: 8 (default), or 16 for outputs with more than 8 (half floats; videos with more
	 * than 8 bits keep them).
	 */
	depth?: 8 | 16;
	/** Sequence frames [start, end) (default: the snapshot's range). */
	start?: number;
	end?: number;
	/** What the probe of a video media says; null = unknown (the clip's or the sequence's rate is assumed). */
	facts?(mediaId: string): VideoFacts | null;
	/** The same of a derived file (a composition's master). */
	fileFacts?(url: string): VideoFacts | null;
	bakes: BakePlanner;
	assets?: PlanAssets;
	/** A preview: Draft 3D of the sequence counts (no lights, shadows or depth of field). */
	preview?: boolean;
	/** Nothing behind the picture: the output has the layers' own alpha (the background colour is left out). */
	transparent?: boolean;
};

/** What every planner of a range shares. */
export type PlanEnv = {
	emit: Emitter;
	scale: number;
	preview: boolean;
	bakes: BakePlanner;
	assets: PlanAssets;
	facts(mediaId: string, fallback: Rational, height: number): VideoFacts;
	fileFacts(url: string, fallback: Rational, height: number): VideoFacts;
};
