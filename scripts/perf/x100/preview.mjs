#!/usr/bin/env node
// Preview benchmark on an existing project: opens it in a hidden Chrome on the machine's GPU and measures, for the
// frames given, what the preview engine says it put on screen (its `shown` events, exact frames only unless said):
//   open     page → editor shell, monitor, first exact picture, media ready
//   play     different frames shown per second, the longest wait between two, frames skipped
//   seek     paused seeks: ms from `transport.seek` to the frame on screen (first picture / exact picture)
//   scrub    the playhead moved every animation frame at 4× speed: different frames shown per second, exact or stand-in
//   stills   the exact paused picture of each frame as <out>/f000123.png, for compare.ts
//
//   BASE_URL=… E2E_TOKEN=… E2E_EDITOR_KEY=… node scripts/perf/x100/preview.mjs --project prj_… --sequence seq_…
//     --ranges calm=6300,busy=36900 [--seconds 10] [--seeks 25] [--only open,play,seek,scrub,stills] [--stills 1,2]
//     [--scale full|1/2] [--proxies] [--shot prefix] [--out dir]
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { encodePng } from '../../../packages/testkit/src/png.ts';

const argv = process.argv.slice(2);
const flag = (n, d) => {
	const i = argv.indexOf(`--${n}`);
	if (i < 0) return d;
	const v = argv[i + 1];
	return v === undefined || v.startsWith('--') ? true : v;
};
const base = process.env.BASE_URL;
const project = flag('project');
const sequence = flag('sequence', null);
if (!base || !project) throw new Error('BASE_URL and --project are required');
const ranges = String(flag('ranges', 'start=0'))
	.split(',')
	.map((r) => ({ name: r.split('=')[0], from: Number(r.split('=')[1]) }));
const seconds = Number(flag('seconds', 10));
const seeks = Number(flag('seeks', 25));
const only = String(flag('only', 'open,play,seek,scrub')).split(',');
const out = flag('out', null);
if (out) mkdirSync(out, { recursive: true });

const browser = await chromium.launch({
	headless: true,
	executablePath: process.env.CHROME ?? '/usr/bin/google-chrome',
	args: [
		'--enable-features=CanvasDrawElement',
		'--autoplay-policy=no-user-gesture-required',
		'--use-gl=angle',
		`--use-angle=${flag('angle', 'gl-egl')}`,
		'--ignore-gpu-blocklist',
		'--enable-gpu-rasterization',
		'--mute-audio',
	],
});
const report = { at: new Date().toISOString(), load: loadavg(), results: [] };
const say = (kind, r) => {
	report.results.push({ kind, ...r });
	console.log(kind, JSON.stringify(r));
};

async function openPage() {
	const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
	const cookies = { jasper_session: process.env.E2E_TOKEN, jasper_editor: process.env.E2E_EDITOR_KEY };
	await ctx.addCookies(
		Object.entries(cookies).map(([name, value]) => ({
			name,
			value,
			url: base,
			httpOnly: true,
			sameSite: 'Strict',
		})),
	);
	const page = await ctx.newPage();
	page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 300)));
	page.on('console', (m) => {
		if (/\[preview\]/.test(m.text())) console.log(m.text().slice(0, 600));
	});
	await page.addInitScript(
		([r, proxies]) => {
			localStorage.setItem('jasper:agent-bridge', '1');
			localStorage.setItem(
				'jasper.monitor.program.v1',
				JSON.stringify({ zoom: 'fit', playbackResolution: r, ...(proxies ? { useProxies: true } : {}) }),
			);
			// Every picture the engine puts on screen, whichever worker does it.
			window.__shown = [];
			const seen = new WeakSet();
			const watch = () => {
				const e = window.__jasperMonitor?.picture.engine;
				if (e && !seen.has(e)) {
					seen.add(e);
					if (e.shown) window.__shown.push({ at: performance.now(), ...e.shown });
					e.onShown((frame, exact) => window.__shown.push({ at: performance.now(), frame, exact }));
				}
			};
			setInterval(watch, 5);
		},
		[String(flag('scale', 'full')), !!flag('proxies', false)],
	);
	const t0 = Date.now();
	await page.goto(`${base}/project/${project}`, { waitUntil: 'commit' });
	const since = async (fn) => {
		await page.waitForFunction(fn, null, { timeout: 120_000, polling: 10 });
		return Date.now() - t0;
	};
	const shell = await since(() => !!document.querySelector('[data-testid="timeline-track-area"]'));
	const monitor = await since(() => !!window.__jasperMonitor);
	const picture = await since(() => window.__shown.some((s) => s.exact));
	const media = await since(() => {
		const s = window.__jasperMonitor.session;
		const have = Object.values(s.getState().media);
		return (
			have.length >= Object.keys(s.getCommitted().media).length &&
			have.every((m) => m.availability !== 'resolving')
		);
	});
	return { page, open: { shell, monitor, picture, media } };
}

if (only.includes('open'))
	for (let i = 0; i < Number(flag('opens', 3)); i++) {
		const { page, open } = await openPage();
		say('open', open);
		await page.context().close();
	}

const { page } = await openPage();
if (sequence)
	await page.evaluate((id) => {
		const s = window.__jasperMonitor.session;
		if (s.getState().activeSequenceId !== id) (s.openSequence ?? s.setActiveSequence).call(s, id);
	}, sequence);
await page.waitForTimeout(3000);
const state = () =>
	page.evaluate(() => {
		const e = window.__jasperMonitor.picture.engine;
		const s = e?.getState();
		return { status: s?.status, reason: s?.reason, refused: s?.refused, stats: e?.stats };
	});

for (const range of ranges) {
	if (only.includes('play')) {
		const r = await page.evaluate(
			async ({ from, secs }) => {
				const { session, driver } = window.__jasperMonitor;
				const t = session.transport;
				t.pause();
				t.seek(from);
				await new Promise((r) => setTimeout(r, 2500));
				const s0 = driver.stats.framesShown;
				const p0 = performance.now();
				t.play(1);
				await new Promise((r) => {
					const w = () => (driver.stats.framesShown > s0 + 1 ? r() : setTimeout(w, 1));
					w();
				});
				const startMs = Math.round(performance.now() - p0);
				const a = performance.now();
				const n = window.__shown.length;
				let rafs = 0;
				let on = true;
				const tick = () => {
					rafs++;
					if (on) requestAnimationFrame(tick);
				};
				requestAnimationFrame(tick);
				await new Promise((r) => setTimeout(r, secs * 1000));
				on = false;
				const dt = (performance.now() - a) / 1000;
				t.pause();
				const list = window.__shown.slice(n).filter((s) => s.at - a < dt * 1000);
				const gaps = list
					.slice(1)
					.map((s, i) => s.at - list[i].at)
					.sort((x, y) => x - y);
				const d = driver.stats;
				return {
					startMs,
					fps: Math.round((new Set(list.map((s) => s.frame)).size / dt) * 10) / 10,
					frames: list.length ? list.at(-1).frame - list[0].frame + 1 : 0,
					gapP95: Math.round(gaps[Math.floor(gaps.length * 0.95)] ?? 0),
					gapMax: Math.round(gaps.at(-1) ?? 0),
					uiFps: Math.round(rafs / dt),
					playerDropped: d.framesDropped,
				};
			},
			{ from: range.from, secs: seconds },
		);
		say('play', { range: range.name, ...r });
	}
	if (only.includes('seek')) {
		const r = await page.evaluate(
			async ({ from, n, secs }) => {
				const { session } = window.__jasperMonitor;
				let seed = 7;
				const rnd = () => {
					seed = (seed * 48271) % 2147483647;
					return seed / 2147483647;
				};
				const measure = async (frames, rest) => {
					const first = [];
					const exact = [];
					let none = 0;
					for (const f of frames) {
						await new Promise((r) => setTimeout(r, rest));
						const at = window.__shown.length;
						const t0 = performance.now();
						session.transport.seek(f);
						let a;
						let b;
						while (!b && performance.now() - t0 < 4000) {
							await new Promise((r) => setTimeout(r, 1));
							const l = window.__shown.slice(at);
							a ??= l.find((s) => s.frame === f);
							b = l.find((s) => s.frame === f && s.exact);
						}
						if (a) first.push(a.at - t0);
						if (b) exact.push(b.at - t0);
						else none++;
					}
					const q = (l, p) =>
						Math.round(l.sort((x, y) => x - y)[Math.min(l.length - 1, Math.floor(p * l.length))] ?? -1);
					return {
						first: [q(first, 0.5), q(first, 0.95)],
						exact: [q(exact, 0.5), q(exact, 0.95), q(exact, 1)],
						none,
					};
				};
				const end = session.getCommitted().sequences[session.getState().activeSequenceId];
				void end;
				return {
					near: await measure(
						Array.from({ length: n }, () => from + Math.floor(rnd() * secs * 60)),
						200,
					),
					far: await measure(
						Array.from({ length: n }, () => Math.floor(rnd() * 42000)),
						200,
					),
					step: await measure(
						Array.from({ length: n }, (_, i) => from + 100 + i),
						60,
					),
				};
			},
			{ from: range.from, n: seeks, secs: seconds },
		);
		say('seek p50,p95[,max]', { range: range.name, ...r });
	}
	if (only.includes('scrub')) {
		const r = await page.evaluate(
			async ({ from }) => {
				const { session } = window.__jasperMonitor;
				session.transport.seek(from);
				await new Promise((r) => setTimeout(r, 1500));
				const at = window.__shown.length;
				const a = performance.now();
				let sent = 0;
				await new Promise((res) => {
					const tick = () => {
						const t = (performance.now() - a) / 1000;
						if (t >= 5) return res();
						session.transport.seek(from + Math.round((t < 2.5 ? t : 5 - t) * 240));
						sent++;
						requestAnimationFrame(tick);
					};
					requestAnimationFrame(tick);
				});
				const list = window.__shown.slice(at);
				let worst = 0;
				list.forEach((s, i) => {
					worst = Math.max(worst, s.at - (list[i - 1]?.at ?? a));
				});
				const changes = list.filter((s, i) => s.frame !== list[i - 1]?.frame);
				return {
					uiFps: Math.round(sent / 5),
					pictures: Math.round(changes.length / 5),
					exact: Math.round(changes.filter((s) => s.exact).length / 5),
					longestMs: Math.round(worst),
				};
			},
			{ from: range.from },
		);
		say('scrub', { range: range.name, ...r });
	}
	if (flag('shot', false)) {
		await page.evaluate((f) => window.__jasperMonitor.session.transport.seek(f), range.from + 60);
		await page.waitForTimeout(1500);
		await page.screenshot({ path: `${flag('shot')}-${range.name}.png` });
	}
}
if (only.includes('stills'))
	for (const f of String(flag('stills', '')).split(',').filter(Boolean).map(Number)) {
		const px = await page.evaluate(async (frame) => {
			const m = window.__jasperMonitor;
			const at = window.__shown.length;
			m.session.transport.seek(frame);
			for (let i = 0; i < 500; i++) {
				await new Promise((r) => setTimeout(r, 10));
				if (window.__shown.slice(at).some((s) => s.frame === frame && s.exact)) break;
			}
			const refused = m.picture.engine.refusedAt(frame);
			if (refused) return { refused: refused.reason };
			const r = await m.picture.engine.read({ kind: 'frame', max: 4096 });
			if (!r) return null;
			let s = '';
			for (let i = 0; i < r.data.length; i += 32768)
				s += String.fromCharCode(...r.data.subarray(i, i + 32768));
			return { width: r.width, height: r.height, data: btoa(s) };
		}, f);
		if (px?.data)
			writeFileSync(
				join(out, `f${String(f).padStart(6, '0')}.png`),
				encodePng({ ...px, data: Buffer.from(px.data, 'base64') }),
			);
		else console.log('still', f, JSON.stringify(px));
	}
console.log('state', JSON.stringify(await state()).slice(0, 4000));
report.loadAfter = loadavg();
console.log('load', report.load, report.loadAfter);
if (out) writeFileSync(join(out, 'preview.json'), JSON.stringify(report, null, 1));
await browser.close();
