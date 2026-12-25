// The browser of the web capture. `beginFrame` (our clock, "did anything change?") exists only in
// chrome-headless-shell, not in the full Chrome's headless mode; without the shell the capture takes a screenshot of
// every frame in the browser there is.
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ENV } from '@jasper/config';
import { findRemotionHeadlessShell } from '../remotion/service.ts';
import { CdpBrowser, type CdpObject } from './cdp.ts';

export type ShellOptions = {
	executable: string;
	/** `chrome-headless-shell`: frames are drawn on our command (`beginFrame`). */
	controlled: boolean;
	/** The WebGL back end the engine's probe found (`RemotionGl`); null = Chrome's default. */
	gl: string | null;
};

const EXECUTABLE = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';

/**
 * `chrome-headless-shell` in one of `roots` (a folder of versions, or of `<version>/<platform>` folders), newest first by
 * name; null when none has it.
 */
export function findHeadlessShell(roots: readonly string[]): string | null {
	const search = (dir: string, depth: number): string | null => {
		const direct = join(dir, EXECUTABLE);
		if (existsSync(direct)) return direct;
		if (depth === 0) return null;
		let names: string[];
		try {
			names = readdirSync(dir, { withFileTypes: true })
				.filter((e) => e.isDirectory())
				.map((e) => e.name);
		} catch {
			return null;
		}
		names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
		for (const n of names) {
			const hit = search(join(dir, n), depth - 1);
			if (hit) return hit;
		}
		return null;
	};
	for (const root of roots) {
		const hit = search(root, 3);
		if (hit) return hit;
	}
	return null;
}

/**
 * The browser of the engine's captures: `JASPER_CAPTURE_BROWSER`, a chrome-headless-shell in `<appdir>/browsers`, the one
 * Remotion downloaded, or else the browser of the Remotion renders (`fallback`), whose every frame is captured.
 */
export function captureBrowser(
	o: { appdir: string; fallback: string | null; gl: string },
	env: Record<string, string | undefined> = process.env,
): ShellOptions | null {
	const explicit = env[ENV.CAPTURE_BROWSER];
	const executable = explicit
		? existsSync(explicit)
			? explicit
			: null
		: (findHeadlessShell([join(o.appdir, 'browsers')]) ?? findRemotionHeadlessShell() ?? o.fallback);
	if (!executable) return null;
	return {
		executable,
		// (Chrome refuses `beginFrame` on macOS)
		controlled: process.platform !== 'darwin' && /headless-shell/.test(basename(executable)),
		gl: o.gl === 'default' || o.gl === 'none' ? null : o.gl,
	};
}

function glArgs(gl: string | null): string[] {
	if (gl === null) return [];
	if (gl === 'swangle') return ['--use-gl=angle', '--use-angle=swiftshader'];
	if (gl === 'angle-egl') return ['--use-gl=angle', '--use-angle=gl-egl'];
	if (gl === 'vulkan') return ['--use-angle=vulkan', '--use-vulkan=native', '--disable-vulkan-surface'];
	return [`--use-gl=${gl}`];
}

export function shellArgs(o: ShellOptions): string[] {
	return [
		'about:blank',
		o.controlled ? '--headless=old' : '--headless=new',
		'--no-sandbox',
		'--no-zygote',
		'--no-first-run',
		'--no-default-browser-check',
		'--no-pings',
		'--mute-audio',
		'--hide-scrollbars',
		'--password-store=basic',
		'--use-mock-keychain',
		'--disable-breakpad',
		'--disable-dev-shm-usage',
		'--disable-extensions',
		'--disable-sync',
		'--disable-background-networking',
		'--disable-component-update',
		'--disable-domain-reliability',
		'--disable-hang-monitor',
		'--disable-ipc-flooding-protection',
		'--disable-popup-blocking',
		'--disable-background-timer-throttling',
		'--disable-backgrounding-occluded-windows',
		'--disable-renderer-backgrounding',
		'--disable-background-media-suspend',
		'--no-proxy-server',
		'--allow-running-insecure-content',
		// One renderer per page, frames of other origins in it (as the renders' browser).
		'--disable-site-isolation-trials',
		'--disable-features=IsolateOrigins,site-per-process,Translate,BackForwardCache,IntensiveWakeUpThrottling,LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults',
		// HTML-in-Canvas: effects on text and graphics draw through it (as in the renders' browser).
		'--enable-features=CanvasDrawElement',
		'--disk-cache-size=268435456',
		'--force-color-profile=srgb',
		// What the full Chrome does with fontconfig's defaults: with it the pictures are those of the renders and of the
		// preview, byte for byte; without it the edges of small text lie up to a pixel off.
		'--font-render-hinting=slight',
		'--force-gpu-mem-available-mb=1024',
		'--ignore-gpu-blocklist',
		'--enable-unsafe-webgpu',
		// A changed tile is drawn whole: with partial raster its old pixels stay beside the new ones, and a frame's
		// anti-aliased edges depend on the frames drawn before it (compositions/repaint.tsx has the case).
		'--disable-partial-raster',
		// Pictures are decoded before the frame that shows them, not some frames later.
		'--disable-checker-imaging',
		'--disable-image-animation-resync',
		'--disable-new-content-rendering-timeout',
		...(o.controlled ? ['--enable-begin-frame-control', '--run-all-compositor-stages-before-draw'] : []),
		...glArgs(o.gl),
		// WebGL and the compositor use `gl`; what the page paints is drawn by the CPU. On the GPU Skia keeps glyphs and blurred
		// masks between frames and pages: large text then depends on what the browser drew before, and shadows got lost.
		'--disable-gpu-rasterization',
		'--disable-accelerated-2d-canvas',
	];
}

export type CaptureBrowser = { cdp: CdpBrowser; options: ShellOptions; product: string };

export async function launchShell(o: ShellOptions, nice = 0): Promise<CaptureBrowser> {
	const cdp = await CdpBrowser.launch(o.executable, shellArgs(o), nice);
	try {
		const v: CdpObject = await cdp.send('Browser.getVersion');
		return { cdp, options: o, product: String(v.product ?? '') };
	} catch (e) {
		await cdp.close();
		throw e;
	}
}
