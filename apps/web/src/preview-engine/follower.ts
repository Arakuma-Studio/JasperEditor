// Tells the preview engine where the playhead is, from what the playback driver sees.
import type { PreviewEngine } from '@jasper/preview';
import type { PictureFollower } from '../panels/program/playback-driver.ts';

/** Two seeks closer than this are one movement; it is over after as long without another. */
const MOVING_MS = 120;

export class EngineFollower implements PictureFollower {
	engine: PreviewEngine | null = null;
	private at = Number.NEGATIVE_INFINITY;
	private frame = 0;
	private play: number | null = null;
	private rest: ReturnType<typeof setTimeout> | null = null;

	constructor(private readonly fps: () => number) {}

	/** A new engine learns where things stand. */
	connect(engine: PreviewEngine | null): void {
		this.engine = engine;
		if (this.play !== null) this.playing(this.frame, this.play);
		else engine?.seek(this.frame);
	}

	draws(frame: number): boolean {
		return !!this.engine && !this.engine.refusedAt(frame);
	}

	private still(): void {
		if (this.rest) clearTimeout(this.rest);
		this.rest = null;
	}

	playing(frame: number, rate: number): void {
		this.still();
		this.frame = frame;
		this.play = rate;
		this.engine?.play(frame, this.fps() * rate);
	}

	holding(frame: number): void {
		this.still();
		this.frame = frame;
		this.play = null;
		this.engine?.pause(frame);
	}

	seeking(frame: number): void {
		this.still();
		const now = performance.now();
		const moving = now - this.at < MOVING_MS;
		this.at = now;
		this.frame = frame;
		this.play = null;
		this.engine?.seek(frame, moving);
		if (moving) this.rest = setTimeout(() => this.engine?.seek(this.frame), MOVING_MS);
	}
}
