// Fast capture of web content against plain screenshots (docs/wp-notes/web-capture.md): the frames of a store equal,
// byte for byte, a screenshot of the same page opened on its own and put at that frame.
// Needs FFmpeg and chrome-headless-shell (`JASPER_CAPTURE_BROWSER`, or the one of Playwright): MG_E2E=1.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Browser, chromium } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serveHtmlPage } from '../src/mg-bundles/html.ts';
import { bakeFrames } from '../src/web-capture/baked.ts';
import { PageDriver } from '../src/web-capture/driver.ts';
import { PicturePacker } from '../src/web-capture/pack.ts';
import { type CaptureRequest, WebCaptureService } from '../src/web-capture/service.ts';
import { findHeadlessShell } from '../src/web-capture/shell.ts';
import { FrameStore } from '../src/web-capture/store.ts';
import { tempAppdir } from './helpers.ts';

const SHELL =
	process.env.JASPER_CAPTURE_BROWSER || findHeadlessShell([join(homedir(), '.cache', 'ms-playwright')]);
/** Software, or `JASPER_CAPTURE_GL=angle-egl` on a computer with a GPU: some faults are only there. */
const GL = process.env.JASPER_CAPTURE_GL || 'swangle';
const [W, H] = [320, 180];
const FPS = 30;
const FRAMES = 24;

const page = (body: string, script: string, css = '') =>
	`<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent}${css}</style><body>${body}<script>
	window.__duration = ${FRAMES / FPS}; window.__ready = Promise.resolve();
	${script}</script>`;
/** Holds between frames 6 and 12: frames without a change. */
const HOLD = `const at = (t) => { const f = Math.round(t * ${FPS}); return (f < 6 ? f : f < 12 ? 6 : f - 6) / ${FPS}; };`;
const WEBGL = `
	const c = document.querySelector('canvas'), g = c.getContext('webgl', { premultipliedAlpha: true, antialias: false });
	const sh = (t, s) => { const x = g.createShader(t); g.shaderSource(x, s); g.compileShader(x); return x; };
	const p = g.createProgram();
	g.attachShader(p, sh(g.VERTEX_SHADER, 'attribute vec2 a; varying vec2 v; void main(){ v = a; gl_Position = vec4(a, 0., 1.); }'));
	g.attachShader(p, sh(g.FRAGMENT_SHADER, 'precision highp float; varying vec2 v; uniform float t; void main(){ float a = smoothstep(.9, .2, length(v - vec2(t - .4, 0.))); gl_FragColor = vec4(v.x * .5 + .5, t, 1. - t, 1.) * a; }'));
	g.linkProgram(p); g.useProgram(p);
	g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
	g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1,-1,3,-1,-1,3]), g.STATIC_DRAW);
	g.enableVertexAttribArray(0); g.vertexAttribPointer(0, 2, g.FLOAT, false, 0, 0);`;

/** Large letters that grow: a GPU rasteriser keeps what it made for them, also from page to page. */
const letters = (text: string) =>
	page(
		`<div id=a>${text}</div>`,
		"window.__seek = (t) => { a.style.transform = 'translate(-50%,-50%) scale(' + (.55 + t * .5) + ')'; };",
		'#a{position:absolute;left:50%;top:50%;font:900 250px sans-serif;white-space:nowrap;color:#f42}',
	);

/** Pages of every kind; `distinct`: pictures their 24 frames have. */
const PAGES: Record<string, { html: string; distinct: number }> = {
	dom: {
		html: page(
			'<div id=a>Aé 12</div><svg width=90 height=90><circle id=c cx=45 cy=45 r=30 fill=none stroke=teal stroke-width=5 stroke-dasharray=188 /></svg>',
			`${HOLD} window.__seek = (t) => { const u = at(t); a.style.transform = 'translateX(' + u * 210.7 + 'px) rotate(' + u * 40 + 'deg)'; a.style.opacity = 1 - u; c.setAttribute('stroke-dashoffset', 188 * (1 - u)); };`,
			'#a{font:700 40px sans-serif;color:#d40;width:130px;text-shadow:0 4px 9px #0008;will-change:transform}',
		),
		distinct: 18,
	},
	canvas: {
		html: page(
			`<canvas width=${W} height=${H}></canvas>`,
			`${HOLD} const x = document.querySelector('canvas').getContext('2d');
			window.__seek = (t) => { const u = at(t); x.clearRect(0, 0, ${W}, ${H}); x.fillStyle = 'rgba(200,40,90,.6)'; x.beginPath(); x.arc(40 + u * 200, 90, 33.3, 0, 7); x.fill(); };`,
		),
		distinct: 18,
	},
	webgl: {
		html: page(
			`<canvas width=${W} height=${H}></canvas>`,
			`${HOLD} ${WEBGL} window.__seek = (t) => { g.clear(g.COLOR_BUFFER_BIT); g.uniform1f(g.getUniformLocation(p, 't'), at(t)); g.drawArrays(g.TRIANGLES, 0, 3); };`,
		),
		distinct: 18,
	},
	// No seek at all: the page's own animation runs, on the clock of the capture. It rests in its last third.
	css: {
		html: page(
			'<div id=a></div><div id=b></div>',
			'window.__seek = () => {};',
			'@keyframes m{from{left:0}to{left:200px}}@keyframes s{to{background:#0a7}}#a,#b{position:absolute;width:40px;height:40px;background:#07a}#a{animation:m .5333333s linear both}#b{top:90px;animation:s .4s steps(4) both}',
		),
		distinct: 17,
	},
	letters: { html: letters('47'), distinct: FRAMES },
	video: {
		html: page(
			`<video src="v.webm" muted preload=auto width=${W} height=${H}></video>`,
			`const v = document.querySelector('video');
			window.__ready = new Promise((r) => { if (v.readyState >= 3) r(); else v.oncanplay = () => r(); });
			window.__seek = (t) => new Promise((r) => { v.onseeked = () => r(); v.currentTime = Math.floor(t * ${FPS} / 4) * 4 / ${FPS} + .001; });`,
		),
		distinct: 6,
	},
};

/** Kills the capture browsers this process started (Linux: their profile directory is in the command line). */
function killBrowsers(): void {
	for (const pid of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
		try {
			const parent = /^PPid:\t(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
			if (
				Number(parent) === process.pid &&
				/jasper-web-capture-/.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8'))
			)
				process.kill(Number(pid), 'SIGKILL');
		} catch {
			// (it ended meanwhile)
		}
	}
}

describe.skipIf(process.env.MG_E2E !== '1')('captured frames of real pages', () => {
	const dir = join(tempAppdir(), 'pages');
	let service: WebCaptureService;
	let oracle: Browser;
	const packer = new PicturePacker(1);
	const log: string[] = [];
	const request = (name: string, spans = [{ start: 0, end: FRAMES }]): CaptureRequest => ({
		source: { kind: 'html', dir, contentHash: 'pages', entry: `${name}.html`, query: '' },
		width: W,
		height: H,
		fps: { num: FPS, den: 1 },
		frameCount: FRAMES,
		spans,
	});
	const make = (store: string, maxLanes = 2) =>
		new WebCaptureService({
			dir: join(dir, store),
			browser: async () => ({ executable: SHELL!, controlled: true, gl: GL }),
			maxLanes,
			log: (l) => log.push(l),
		});
	/** Every captured frame: its box and pixels. */
	const frames = async (storeDir: string) => {
		const s = (await FrameStore.load(storeDir))!;
		const pixels = await Promise.all(s.index.pictures.map((_, i) => s.pixels(i)));
		return [...s.index.frames].map((n) => {
			const p = s.index.pictures[n];
			return p ? { box: [p.x, p.y, p.w, p.h], pixels: pixels[n]! } : null;
		});
	};
	const expectSame = (a: Awaited<ReturnType<typeof frames>>, b: typeof a) => {
		expect(a.length).toBe(b.length);
		for (const [i, f] of a.entries()) {
			expect(f?.box, `frame ${i}`).toEqual(b[i]?.box);
			expect(f?.pixels.equals(b[i]!.pixels), `pixels of frame ${i}`).toBe(true);
		}
	};

	beforeAll(async () => {
		if (!SHELL) throw new Error('chrome-headless-shell is missing (JASPER_CAPTURE_BROWSER)');
		mkdirSync(dir, { recursive: true });
		for (const [name, p] of Object.entries(PAGES)) writeFileSync(join(dir, `${name}.html`), p.html);
		const ff = spawnSync(process.env.JASPER_FFMPEG || 'ffmpeg', [
			...['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=${FPS}:d=1`],
			...['-c:v', 'libvpx-vp9', '-g', '5', '-pix_fmt', 'yuv420p', join(dir, 'v.webm')],
		]);
		expect(String(ff.stderr)).toBe('');
		service = make('store');
		oracle = await chromium.launch({
			executablePath: SHELL,
			args: [
				'--use-gl=angle',
				`--use-angle=${GL === 'swangle' ? 'swiftshader' : 'gl-egl'}`,
				'--force-color-profile=srgb',
				'--font-render-hinting=slight',
				'--disable-partial-raster',
				'--disable-gpu-rasterization',
				'--disable-accelerated-2d-canvas',
			],
		});
	}, 120_000);
	afterAll(async () => {
		await Promise.all([service?.stop(), oracle?.close(), packer.close()]);
	});

	it.each(Object.keys(PAGES))(
		'%s: equals a screenshot of the page opened on its own, and only changed frames are captured',
		async (name) => {
			const r = await service.capture(request(name));
			expect(r).toMatchObject({ mode: 'controlled', captured: FRAMES, distinct: PAGES[name]!.distinct });
			// (a page that draws its canvas again has changed, whatever it drew)
			if (name === 'dom') expect(r.pictures).toBeLessThan(FRAMES);
			const got = await frames(r.dir);
			const served = await serveHtmlPage(dir, `${name}.html`);
			try {
				for (const f of [0, 1, 7, 11, 12, 20, 23]) {
					const p = await oracle.newPage({ viewport: { width: W, height: H } });
					await p.goto(`${served.base}/${name}.html`);
					await p.evaluate(
						async ({ t, css }) => {
							const w = window as unknown as { __ready: Promise<void>; __seek(t: number): unknown };
							await w.__ready;
							await w.__seek(t);
							if (css)
								for (const a of document.getAnimations()) {
									a.pause();
									a.currentTime = Math.round(t * 10_000) / 10 + 2.2;
								}
							await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
						},
						{ t: f / FPS, css: name === 'css' },
					);
					const shot = await packer.pack(await p.screenshot({ omitBackground: true }), W, H);
					await p.close();
					const alone = await FrameStore.open(join(dir, 'oracle', name, String(f)), {
						...request(name),
						frameCount: 1,
					});
					alone.setFrame(0, await alone.add('0'.repeat(32), shot));
					await alone.flush();
					await alone.close();
					expectSame([got[f]!], await frames(alone.dir));
				}
			} finally {
				await served.close();
			}
		},
		120_000,
	);

	it('gives the same frames in any order, range by range, and captures only what is missing', async () => {
		const whole = await service.capture(request('css'));
		const other = make('other');
		const told: number[] = [];
		try {
			const steps: [spans: { start: number; end: number }[], captured: number][] = [
				[[{ start: 20, end: 23 }], 3],
				[[{ start: 5, end: 6 }], 1],
				[[{ start: 4, end: 21 }], 15],
				[[{ start: 0, end: FRAMES }], 5],
				[[{ start: 0, end: FRAMES }], 0],
			];
			for (const [spans, captured] of steps)
				expect(await other.capture(request('css', spans), { onFrame: (f) => told.push(f) })).toMatchObject({
					captured,
				});
			expect(told.length).toBe(3 + 1 + 17 + 24 + 24);
			const r = (await other.stored(request('css')))!;
			expectSame(await frames(r.dir), await frames(whole.dir));
		} finally {
			await other.stop();
		}
	}, 120_000);

	it('gives a page the same pixels whatever its browser drew before', async () => {
		writeFileSync(join(dir, 'letters-before.html'), letters('308'));
		const [fresh, used] = [make('fresh', 1), make('used', 1)];
		try {
			const alone = await fresh.capture(request('letters'));
			await used.capture(request('letters-before'));
			expectSame(await frames((await used.capture(request('letters'))).dir), await frames(alone.dir));
		} finally {
			await Promise.all([fresh.stop(), used.stop()]);
		}
	}, 120_000);

	it('captures every frame, with the same pixels, in a browser that tells no changes', async () => {
		const plain = new WebCaptureService({
			dir: join(dir, 'plain'),
			browser: async () => ({ executable: SHELL!, controlled: false, gl: GL }),
			maxLanes: 1,
		});
		try {
			for (const name of ['dom', 'webgl']) {
				const r = await plain.capture(request(name));
				expect(r).toMatchObject({ mode: 'every-frame', pictures: FRAMES, distinct: PAGES[name]!.distinct });
				expectSame(await frames(r.dir), await frames((await service.capture(request(name))).dir));
			}
		} finally {
			await plain.stop();
		}
	}, 120_000);

	it('announces no frame before it is certain when a page changes without telling', async () => {
		const other = make('silent', 1);
		const { seek } = PageDriver.prototype;
		const silent = vi.spyOn(PageDriver.prototype, 'seek').mockImplementation(async function (
			this: PageDriver,
			frame,
		) {
			await seek.call(this, frame);
			return false;
		});
		const told: [frame: number, picture: string][] = [];
		try {
			const r = await other.capture(request('css'), { onFrame: (f, p) => told.push([f, p.digest]) });
			expect(r.mode).toBe('every-frame');
			const { frames: numbers, pictures } = (await FrameStore.load(r.dir))!.index;
			expect(told.sort((a, b) => a[0] - b[0])).toEqual([...numbers].map((n, f) => [f, pictures[n]!.digest]));
			expect(pictures.length).toBe(PAGES.css!.distinct);
		} finally {
			silent.mockRestore();
			await other.stop();
		}
	}, 120_000);

	it('goes on in another browser when one dies, and gives up when they keep dying', async () => {
		const other = make('crash', 1);
		try {
			let kills = 1;
			const kill = (done: number) => {
				if (done >= 5 && kills > 0) {
					kills--;
					killBrowsers();
				}
			};
			const r = await other.capture(request('dom'), { onProgress: kill });
			expect(kills).toBe(0);
			expectSame(await frames(r.dir), await frames((await service.capture(request('dom'))).dir));
			kills = 100;
			const failed = other.capture(request('canvas'), { onProgress: () => kill(5) });
			await expect(failed).rejects.toMatchObject({ code: 'MG_RENDER_FAILED', retryable: true });
			// What the dead browsers had finished is kept and the next capture completes it.
			kills = 0;
			const again = await other.capture(request('canvas'));
			expect(again.captured).toBeLessThan(FRAMES);
			expectSame(await frames(again.dir), await frames((await service.capture(request('canvas'))).dir));
		} finally {
			await other.stop();
		}
	}, 120_000);

	it('stops at once when it is cancelled, keeps its frames and frees the lane', async () => {
		const other = make('cancel', 1);
		try {
			const stop = new AbortController();
			const run = other.capture(request('webgl'), {
				signal: stop.signal,
				onProgress: (done) => done === 10 && stop.abort(),
			});
			await expect(run).rejects.toMatchObject({ code: 'JOB_CANCELLED' });
			const r = await other.capture(request('webgl'));
			expect(r.captured).toBeGreaterThan(0);
			expect(r.captured).toBeLessThan(FRAMES);
			expectSame(await frames(r.dir), await frames((await service.capture(request('webgl'))).dir));
		} finally {
			await other.stop();
		}
	}, 120_000);

	it('announces to the native renderer each picture it can read, and the failure of the others', async () => {
		const other = make('baked');
		const { spans: _, ...pageOf } = request('dom');
		const content = (f: number) => Math.round((f * 705_600_000) / FPS);
		const frames24 = await frames((await service.capture(request('dom'))).dir);
		try {
			// Twice: from the page, then from the store. Frame 9 twice (a held picture), 7 and 9 look the same.
			for (let round = 0; round < 2; round++) {
				const got = new Map<number, Promise<void>>();
				const wanted = [3, 7, 9, 9];
				await bakeFrames(
					other,
					{ key: 'k', width: W, height: H, frames: wanted.map((f) => ({ content: content(f) })) },
					pageOf,
					(m) => {
						if ('error' in m) throw new Error(m.error.message);
						const bytes = readFileSync(m.path);
						for (const p of m.pictures) {
							const data = bytes.subarray(p.offset, p.offset + p.size);
							expect(p.codec).toBe(1);
							expect(p.offset % 8).toBe(0);
							got.set(
								p.index,
								packer
									.straight({ x: 0, y: 0, w: p.width, h: p.height, codec: p.codec, data }, p.width, p.height)
									.then((px) => {
										const f = frames24[wanted[p.index]!]!;
										expect([p.x, p.y, p.width, p.height]).toEqual(f.box);
										expect(px.length).toBe(f.pixels.length);
									}),
							);
						}
					},
				);
				expect([...got.keys()].sort()).toEqual([0, 1, 2, 3]);
				await Promise.all(got.values());
			}
			const errors: unknown[] = [];
			await bakeFrames(other, { key: 'k2', width: W / 2, height: H / 2, frames: null }, pageOf, (m) =>
				errors.push(m),
			);
			expect(errors).toEqual([{ key: 'k2', error: expect.objectContaining({ code: 'INVALID_SPEC' }) }]);
		} finally {
			await other.stop();
		}
	}, 120_000);

	it("tells the page's own error", async () => {
		writeFileSync(
			join(dir, 'broken.html'),
			page('', "window.__seek = (t) => { if (t > .2) throw new Error('no such scene'); };"),
		);
		await expect(service.capture(request('broken'))).rejects.toMatchObject({
			code: 'HTML_SEEK_FAILED',
			message: expect.stringContaining('no such scene'),
		});
	}, 60_000);
});
