// One page driven frame by frame (docs/wp-notes/web-capture.md).
//
// Clock. The page lives in virtual time: `Emulation.setVirtualTimePolicy` moves timers, `Date` and `performance.now()`,
// and `beginFrame` gives the compositor (CSS animations, `requestAnimationFrame` stamps, GIFs) the same instant. Frame
// N is always drawn at N / fps (+ `LEAD`) after the page became ready, however long the capture takes. The page's tasks
// only run while it is given time: one step of the clock runs all that is due at an instant (`idle`). The clock keeps to
// multiples of 0.1 ms: Chrome rounds the times a page and its CSS animations see to that, up or down by a threshold that
// is random for each document, except on the multiples themselves.
//
// Changes. `beginFrame` answers `hasDamage`: whether Chrome's compositor had anything to redraw. It is the signal Chrome
// itself uses to decide if the screen is presented again, below every way a page can change (DOM, CSSOM, canvas, WebGL,
// video, animations, scrolling). The answer belongs to ONE frame: the damage of every frame drawn since the last
// picture counts, including the ones drawn while the page was still seeking. The frame after a picture always has damage
// (Chrome's own, from the copy it made), so one more is drawn a microsecond later and its answer ignored, unless the page
// has anything that lives on frames (`BUSY`) and could have changed in that very one: then the next frame is captured.
//
// Order. A picture never depends on the frames drawn before it: `--disable-partial-raster` redraws changed tiles whole,
// and before a picture the page's layers are thrown away (`resetLayers`), since an animated layer otherwise keeps the
// resolution it was first drawn at.
import { BrowserGoneError, type CdpObject } from './cdp.ts';
import type { CaptureBrowser } from './shell.ts';

/** What the driver needs to know about a kind of page (sources.ts). */
export type PageProgram = {
	url: string;
	width: number;
	height: number;
	/** Frames per second of the seeks. */
	fps: number;
	/** Runs before the page's own scripts. */
	init?: string;
	/** Brings the loaded page to the state where `seek` works. */
	prepare(page: PageDriver): Promise<void>;
	seek(page: PageDriver, frame: number): Promise<void>;
};

/** The page itself failed (its own error, a crash, a timeout): `code` as in `HTML_*` / `MG_RENDER_FAILED`. */
export class PageError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly detail?: unknown,
	) {
		super(message);
		this.name = 'PageError';
	}
}

/** Frames drawn at one instant until nothing changes any more; a page that never settles is captured as it is. */
const SETTLE_FRAMES = 8;
/** A page that is not done after this many frames waits for its own timers: it gets time, once its requests are done. */
const STUCK_ROUNDS = 20;
const STUCK_STEPS = 100;
/** Steps of the clock in a millisecond. */
const STEPS_PER_MS = 10;
/** Chrome cuts times to whole microseconds; this much more keeps a step from ending one below. */
const NUDGE_MS = 0.0002;
/** Tasks a page may run at one instant before the clock moves anyway. */
const TASKS_AT_ONCE = 1000;
/** Where in frame N its picture is drawn (steps): the steps of the seek before it, more or fewer, do not move it. */
const LEAD = 20;
/** Steps from there to the picture itself (`capture` draws two frames). */
const SHOT = 2;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Before the page's scripts. `IntersectionObserver`s see the layer reset as the page going away: a page that uses them is
 * captured without it. `__jasperBusy`: whether drawing one more frame may change the page by itself.
 */
const WATCH = `(() => {
	const Native = window.IntersectionObserver;
	if (Native) window.IntersectionObserver = class IntersectionObserver extends Native {
		constructor(...args) {
			super(...args);
			Object.defineProperty(window, '__jasperObserved', { value: true, configurable: true });
		}
	};
	const request = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
	const pending = new Set();
	window.requestAnimationFrame = (callback) => {
		const id = request((t) => { pending.delete(id); callback(t); });
		pending.add(id);
		return id;
	};
	window.cancelAnimationFrame = (id) => { pending.delete(id); cancel(id); };
	let offscreen = false;
	const transfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
	if (transfer) HTMLCanvasElement.prototype.transferControlToOffscreen = function () { offscreen = true; return transfer.call(this); };
	Object.defineProperty(window, '__jasperBusy', { value: () => offscreen || pending.size > 0 || window.length > 0
		|| document.getAnimations().some((a) => a.playState === 'running')
		|| [...document.querySelectorAll('video')].some((v) => !v.paused && !v.ended)
		|| document.querySelector('animate, animateTransform, animateMotion, set') !== null });
})();`;
const BUSY = 'window.__jasperBusy()';

const HIDE = `(() => {
	const b = document.body;
	if (!b || window.__jasperObserved || window.scrollX || window.scrollY) return false;
	const s = b.style, c = getComputedStyle(b);
	const keep = ['content-visibility', 'contain-intrinsic-size'].map((k) => [k, s.getPropertyValue(k), s.getPropertyPriority(k)]);
	const had = b.hasAttribute('style');
	s.setProperty('contain-intrinsic-size', c.width + ' ' + c.height, 'important');
	s.setProperty('content-visibility', 'hidden', 'important');
	window.__jasperShow = () => {
		for (const [k, v, p] of keep) v ? s.setProperty(k, v, p) : s.removeProperty(k);
		if (!had && !b.getAttribute('style')) b.removeAttribute('style');
	};
	return true;
})()`;
/** (animations that ran while their page was skipped stand still after it until they are touched) */
const SHOW = `(() => {
	window.__jasperShow();
	if (document.getAnimations)
		for (const a of document.getAnimations()) if (a.playState === 'running') a.effect = a.effect;
})()`;
/**
 * CSS animations the page started while it loaded start at the instant it is ready: loading takes a little more or less
 * virtual time each time.
 */
const ANCHOR = `(() => {
	if (!document.getAnimations) return;
	for (const a of document.getAnimations())
		if (a.constructor.name === 'CSSAnimation' && a.playState === 'running' && a.startTime !== null) a.currentTime = 0;
})()`;
/** Resolves when the page has nothing left to run (React's scheduled commits), in a browser with its own clock. */
const IDLE = `new Promise((r) => { window.scheduler && scheduler.postTask ? scheduler.postTask(() => r(true), { priority: 'background' }) : setTimeout(() => r(true)) })`;

export class PageDriver {
	private readonly offs: (() => void)[] = [];
	private failure: Error | null = null;
	/** Rejects when the page is gone: what was asked of it is never answered. */
	private readonly broken: Promise<never>;
	private expired: (() => void) | null = null;
	/** `frameTimeTicks` (ms) of the clock's zero. */
	private base = 0;
	/** The clock, the last frame drawn and frame 0, in steps. */
	private clock = 0;
	private drawn = 0;
	private origin = 0;
	private damaged = true;
	private last = -1;
	/** Uncaught errors of the page (the first ones), for messages. */
	readonly pageErrors: string[] = [];
	readonly stats = { frames: 0, pictures: 0 };

	private constructor(
		private readonly browser: CaptureBrowser,
		private readonly targetId: string,
		private readonly sessionId: string,
		readonly program: PageProgram,
		private readonly timeoutMs: number,
	) {
		let breakPage!: (e: Error) => void;
		this.broken = new Promise<never>((_, reject) => {
			breakPage = reject;
		});
		this.broken.catch(() => undefined);
		this.offs.push(
			browser.cdp.on(sessionId, (method, params) => {
				if (method === 'Emulation.virtualTimeBudgetExpired') this.expired?.();
				else if (method === 'Inspector.targetCrashed' || method === 'Inspector.detached') {
					this.failure ??= new BrowserGoneError('The page crashed');
					breakPage(this.failure);
				} else if (method === 'Runtime.exceptionThrown' && this.pageErrors.length < 5) {
					const d = params.exceptionDetails as CdpObject | undefined;
					const text = (d?.exception as CdpObject | undefined)?.description ?? d?.text;
					this.pageErrors.push(String(text).split('\n')[0]!.slice(0, 300));
				}
			}),
		);
	}

	/** Loads `program` in a new page of `browser`. */
	static async open(
		browser: CaptureBrowser,
		program: PageProgram,
		o: { timeoutMs: number },
	): Promise<PageDriver> {
		const { cdp, options } = browser;
		const { targetId } = await cdp.send('Target.createTarget', {
			url: 'about:blank',
			width: program.width,
			height: program.height,
			...(options.controlled ? { enableBeginFrameControl: true } : { newWindow: true }),
		});
		const { sessionId } = await cdp.send('Target.attachToTarget', {
			targetId: targetId as string,
			flatten: true,
		});
		const page = new PageDriver(browser, targetId as string, sessionId as string, program, o.timeoutMs);
		try {
			await page.load();
			return page;
		} catch (e) {
			await page.close();
			throw e;
		}
	}

	/** Whether `frame` can be shown by this page: its clock only runs forwards. */
	reaches(frame: number): boolean {
		return !this.failure && !this.browser.cdp.closed && frame >= this.last;
	}

	/** Puts the page at `frame`; true when its picture may differ from the last one taken. */
	async seek(frame: number): Promise<boolean> {
		if (!this.reaches(frame)) throw new PageError('MG_RENDER_FAILED', `Frame ${frame} is in the page's past`);
		this.last = frame;
		const at = this.origin + Math.round((frame * 1000 * STEPS_PER_MS) / this.program.fps);
		await this.advanceTo(at);
		await this.program.seek(this, frame);
		if (!this.controlled) return true;
		await this.settle();
		await this.advanceTo(at + LEAD);
		await this.drawFrame();
		if (!this.damaged) {
			// The instant a picture would be from: a change just before it counts here as it would there.
			await this.advanceTo(at + LEAD + SHOT);
			await this.drawFrame();
		}
		return this.damaged;
	}

	/** The page's picture as a PNG with alpha. */
	async capture(): Promise<Buffer> {
		this.stats.pictures++;
		if (!this.controlled) {
			await this.evaluate(
				'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
			);
			const { width, height } = this.program;
			const r = await this.send('Page.captureScreenshot', {
				format: 'png',
				clip: { x: 0, y: 0, width, height, scale: 1 },
				captureBeyondViewport: true,
				optimizeForSpeed: true,
				fromSurface: true,
			});
			return pictureOf(r.data);
		}
		if (await this.run(HIDE)) {
			await this.drawFrame();
			await this.run(SHOW);
		}
		for (let i = 0; ; i++) {
			const r = await this.drawFrame({ format: 'png', optimizeForSpeed: true });
			if (r.screenshotData) {
				const busy = (await this.run(BUSY)) !== false;
				await this.drawFrame(undefined, 0.001);
				this.damaged = busy;
				return pictureOf(r.screenshotData);
			}
			if (i === SETTLE_FRAMES) throw new PageError('MG_RENDER_FAILED', 'Chrome returned no picture');
		}
	}

	/** The value of `expression` (a promise is awaited), drawing frames meanwhile: the page may wait for them. */
	async evaluate(expression: string): Promise<unknown> {
		if (!this.controlled) return this.run(expression);
		let done = false;
		const result = this.run(expression).finally(() => {
			done = true;
		});
		result.catch(() => undefined);
		const start = performance.now();
		for (let i = 0; !done; i++) {
			await this.idle();
			if (done) break;
			await this.drawFrame();
			if (performance.now() - start > this.timeoutMs) throw this.timeout('answer');
			await this.patience(i);
		}
		return result;
	}

	/** Waits until `expression` is true. */
	async until(expression: string, what: string): Promise<void> {
		const start = performance.now();
		for (let i = 0; ; i++) {
			if ((await this.evaluate(expression)) === true) return;
			if (performance.now() - start > this.timeoutMs) throw this.timeout(what);
			// (what it waits for may come with a frame)
			if (this.controlled) await this.drawFrame();
			await this.patience(i);
		}
	}

	/** Between two looks at a page that is not done: most are after two frames, the others wait for a file or a timer. */
	private async patience(round: number): Promise<void> {
		if (round > 8) await sleep(Math.min(8, round / 8));
		if (this.controlled && round >= STUCK_ROUNDS)
			await this.advance(STUCK_STEPS, 'pauseIfNetworkFetchesPending');
	}

	/** Lets everything the page has scheduled for this instant run. */
	async idle(): Promise<void> {
		if (this.controlled) await this.advance(1, 'advance');
		else await this.run(IDLE);
	}

	/** Draws the page at one instant until nothing changes any more. */
	private async settle(): Promise<void> {
		for (let i = 0; i < SETTLE_FRAMES; i++) {
			await this.idle();
			if (!(await this.drawFrame()).hasDamage) break;
		}
	}

	/** `expression`'s value, without drawing. */
	async run(expression: string): Promise<unknown> {
		const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
		const thrown = r.exceptionDetails as CdpObject | undefined;
		if (thrown) {
			const text = String((thrown.exception as CdpObject | undefined)?.description ?? thrown.text);
			throw new PageError('MG_RENDER_FAILED', text.split('\n').slice(0, 3).join(' ').slice(0, 600));
		}
		return (r.result as CdpObject | undefined)?.value;
	}

	async close(): Promise<void> {
		for (const off of this.offs.splice(0)) off();
		if (!this.browser.cdp.closed)
			await this.browser.cdp.send('Target.closeTarget', { targetId: this.targetId }).catch(() => undefined);
	}

	private get controlled(): boolean {
		return this.browser.options.controlled;
	}

	private timeout(what: string): PageError {
		const why = this.pageErrors.length ? `; the page threw: ${this.pageErrors.join(' | ')}` : '';
		return new PageError(
			'MG_RENDER_FAILED',
			`The page did not ${what} within ${Math.round(this.timeoutMs / 1000)} s${why}`,
		);
	}

	private async load(): Promise<void> {
		const { program } = this;
		await Promise.all([
			this.send('Page.enable'),
			this.send('Runtime.enable'),
			this.send('Inspector.enable'),
			this.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }),
			this.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH + (program.init ?? '') }),
		]);
		if (this.controlled) {
			const r = await this.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
			const zero = Number(r.virtualTimeTicksBase);
			if (!Number.isFinite(zero)) throw new Error('Chrome gave no virtual time base');
			this.base = Math.ceil(zero * STEPS_PER_MS) / STEPS_PER_MS;
			if (this.base > zero) await this.give(this.base - zero, 'advance');
		} else
			await this.send('Emulation.setDeviceMetricsOverride', {
				width: program.width,
				height: program.height,
				deviceScaleFactor: 1,
				mobile: false,
			});
		const nav = await this.send('Page.navigate', { url: program.url });
		if (nav.errorText) throw new PageError('MG_RENDER_FAILED', `Loading the page failed: ${nav.errorText}`);
		await this.until(`document.readyState === 'complete'`, 'load');
		await program.prepare(this);
		await this.until(`document.fonts.ready.then(() => document.fonts.status === 'loaded')`, 'load its fonts');
		if (this.controlled) {
			await this.settle();
			await this.idle();
			await this.drawFrame();
			// (an animation's time is the one of the last frame drawn)
			this.origin = this.drawn;
			await this.run(ANCHOR);
			await this.settle();
		}
		this.damaged = true;
	}

	/** Draws a frame a step after the last one, or at the clock; with `after`, that many ms after the last one. */
	private async drawFrame(
		screenshot?: { format: string; optimizeForSpeed: boolean },
		after = 0,
	): Promise<CdpObject> {
		if (!after) this.drawn = Math.max(this.drawn + 1, this.clock);
		this.stats.frames++;
		const r = await this.send('HeadlessExperimental.beginFrame', {
			frameTimeTicks: this.base + this.drawn / STEPS_PER_MS + NUDGE_MS + after,
			interval: 1000 / this.program.fps,
			...(screenshot ? { screenshot } : {}),
		});
		if (r.hasDamage) this.damaged = true;
		return r;
	}

	private async advanceTo(clock: number): Promise<void> {
		// (a page that needed timers during a seek is a little ahead: it waits for the frames to catch up)
		if (this.controlled && clock > this.clock) await this.advance(clock - this.clock, 'advance');
	}

	private async advance(steps: number, policy: 'advance' | 'pauseIfNetworkFetchesPending'): Promise<void> {
		await this.give(steps / STEPS_PER_MS, policy);
		this.clock += steps;
	}

	/** Gives the page `ms` of virtual time and waits until it is used; requests in flight hold it with the second policy. */
	private async give(ms: number, policy: 'advance' | 'pauseIfNetworkFetchesPending'): Promise<void> {
		const expired = new Promise<void>((resolve) => {
			this.expired = resolve;
		});
		await this.send('Emulation.setVirtualTimePolicy', {
			policy,
			budget: ms + NUDGE_MS,
			maxVirtualTimeTaskStarvationCount: TASKS_AT_ONCE,
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(this.timeout('finish its work')), this.timeoutMs);
		});
		try {
			await Promise.race([expired, this.broken, late]);
		} finally {
			clearTimeout(timer);
			this.expired = null;
		}
	}

	private async send(method: string, params: CdpObject = {}): Promise<CdpObject> {
		if (this.failure) throw this.failure;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(new BrowserGoneError(`${method} got no answer`)),
				this.timeoutMs + 5000,
			);
		});
		try {
			return await Promise.race([this.browser.cdp.send(method, params, this.sessionId), this.broken, late]);
		} finally {
			clearTimeout(timer);
		}
	}
}

function pictureOf(data: unknown): Buffer {
	if (Buffer.isBuffer(data)) return data;
	if (typeof data === 'string' && data) return Buffer.from(data, 'base64');
	throw new PageError('MG_RENDER_FAILED', 'Chrome returned no picture');
}
