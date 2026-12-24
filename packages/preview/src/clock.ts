// When which frame is due. The transport (the Player and its audio) reports the frame it is at, always a little late and
// late by a different amount each time; the picture needs the moment a frame begins. The earliest report of the last
// moments is the best estimate: nothing is ever reported before its time.
const WINDOW = 30;
/** A report this many frames away from the estimate is a jump (a seek, a new audio anchor), not a late one. */
const JUMP = 3;
/** Frames the estimate may be off before the picture skips or repeats one. */
const SLACK = 0.3;

export class PictureClock {
	private starts: number[] = [];

	constructor(readonly fps: number) {}

	/** At `now` (ms) the transport was at frame `n`. */
	report(n: number, now: number): void {
		const start = now - (n * 1000) / this.fps;
		const jump = (JUMP * 1000) / this.fps;
		if (this.starts.length && start < this.start - jump) this.starts = [];
		// Later than ever for a while: the transport moved back or stood still.
		else if (this.starts.length >= 2 && this.starts.slice(-2).every((s) => s > this.start + jump))
			this.starts = [];
		this.starts.push(start);
		if (this.starts.length > WINDOW) this.starts.shift();
	}

	get running(): boolean {
		return this.starts.length > 0;
	}

	/** When frame 0 began, in the time of `now`. */
	private get start(): number {
		return Math.min(...this.starts);
	}

	/** The frame to show at `now` after `last`: one step at a time while that is not visibly wrong. */
	frameAt(now: number, last: number | null): number {
		const at = ((now - this.start) * this.fps) / 1000;
		if (last !== null && at > last - SLACK) {
			if (at < last + 1 - SLACK) return last;
			if (at < last + 2 + SLACK) return last + 1;
		}
		return Math.max(0, Math.floor(at + 1e-6));
	}
}
