// The kinds of pages the capture drives. A program is the same for every frame range and every parallel page.
import { htmlHostPageUrl } from '@jasper/compositions/mg-host';
import { type PageDriver, PageError, type PageProgram } from './driver.ts';

type Size = { width: number; height: number };

/**
 * A composition of a Remotion bundle (a motion-graphics bundle, or the engine's own compositions bundle), through the
 * page protocol of Remotion's renderer. `width`, `height`, `fps` and `durationInFrames` replace the composition's own,
 * as in a render.
 */
export function remotionProgram(
	p: Size & {
		/** The bundle's page on a loopback server. */
		url: string;
		compositionId: string;
		inputProps: Record<string, unknown>;
		fps: number;
		/** Where the page asks for the frames of videos (offthread.ts); 0 = nowhere. */
		proxyPort: number;
		/** Length at `fps`; the composition must give the same one for these props. */
		durationInFrames: number;
	},
): PageProgram {
	const props = JSON.stringify(p.inputProps);
	const init = `
		Object.assign(window, {
			remotion_puppeteerTimeout: 60000, remotion_isMainTab: true, remotion_mediaCacheSizeInBytes: null,
			remotion_initialMemoryAvailable: 4e9, remotion_sampleRate: 48000, remotion_inputProps: ${JSON.stringify(props)},
			remotion_initialFrame: 0, remotion_attempt: 1, remotion_proxyPort: ${p.proxyPort}, remotion_audioEnabled: false,
			remotion_videoEnabled: true, remotion_logLevel: 'error', remotion_envVariables: '{}',
			remotion_broadcastChannel: new BroadcastChannel('remotion-video-frame-extraction'),
		});
		window.process = Object.assign(window.process ?? {}, { env: { ...window.process?.env, NODE_ENV: 'production' } });
		window.alert = window.confirm = (m) => { window.remotion_cancelledError = new Error('alert() or confirm() was called: ' + m).stack; };`;
	const ready = async (page: PageDriver, what: string) => {
		await page.until(
			`window.remotion_renderReady === true || window.remotion_cancelledError !== undefined`,
			what,
		);
		const error = await page.run('window.remotion_cancelledError');
		if (error !== undefined && error !== null)
			throw new PageError('MG_RENDER_FAILED', String(error).split('\n').slice(0, 3).join(' ').slice(0, 600));
	};
	const id = JSON.stringify(p.compositionId);
	return {
		url: p.url,
		width: p.width,
		height: p.height,
		fps: p.fps,
		init,
		async prepare(page) {
			await page.until(
				'!!window.remotion_setBundleMode && !!window.getStaticCompositions',
				'define its Remotion compositions',
			);
			await page.run(`window.remotion_setBundleMode({ type: 'evaluation' })`);
			await ready(page, 'evaluate its compositions');
			await page.evaluate(`window.remotion_calculateComposition(${id}).then((c) => {
				const frames = Math.abs(c.fps - ${p.fps}) > 1e-3 ? Math.max(1, Math.round((c.durationInFrames * ${p.fps}) / c.fps)) : c.durationInFrames;
				if (frames !== ${p.durationInFrames}) throw new Error('The composition has ' + frames + ' frames with these props, not ${p.durationInFrames}');
				window.remotion_setBundleMode({
					type: 'composition', compositionName: ${id},
					serializedResolvedPropsWithSchema: c.serializedResolvedPropsWithCustomSchema,
					compositionDurationInFrames: ${p.durationInFrames},
					compositionFps: ${p.fps}, compositionHeight: ${p.height}, compositionWidth: ${p.width},
					compositionDefaultCodec: c.defaultCodec, compositionDefaultOutName: c.defaultOutName,
					compositionDefaultVideoImageFormat: c.defaultVideoImageFormat,
					compositionDefaultPixelFormat: c.defaultPixelFormat,
					compositionDefaultProResProfile: c.defaultProResProfile,
					compositionDefaultSampleRate: c.defaultSampleRate,
				});
				document.body.style.background = 'transparent';
			})`);
			await page.idle();
			await ready(page, 'show the composition');
		},
		async seek(page, frame) {
			await ready(page, `be ready before frame ${frame}`);
			// Remotion calls the frame ready at the next animation frame, whether or not React has committed it: React's work
			// is let through (`idle`) before a frame is drawn.
			await page.run(`window.remotion_setFrame(${frame}, ${id}, 1)`);
			await page.idle();
			await ready(page, `render frame ${frame}`);
			await page.evaluate('document.fonts.ready.then(() => true)');
		},
	};
}

/** An HTML composition (docs/wp-notes/html-compositions.md): `base` serves it with the host agent injected. */
export function htmlProgram(
	p: Size & {
		base: string;
		entry: string;
		query: string;
		fps: number;
		durationInFrames: number;
		timeoutMs: number;
	},
): PageProgram {
	const host = async (page: PageDriver, call: string) => {
		const r = (await page.evaluate(
			`window.__jasperHtmlHost ? window.__jasperHtmlHost.${call} : { ok: false, code: 'MG_HOST_PROTOCOL', message: 'The HTML host agent is not in the page' }`,
		)) as { ok?: unknown; code?: unknown; message?: unknown; detail?: unknown } | null | undefined;
		if (r?.ok !== true)
			throw new PageError(
				typeof r?.code === 'string' ? r.code.slice(0, 64) : 'MG_HOST_PROTOCOL',
				String(r?.message ?? 'The page broke the HTML host agent').slice(0, 2000),
				r?.detail,
			);
	};
	const config = JSON.stringify({
		override: { width: p.width, height: p.height, fps: p.fps, durationInFrames: p.durationInFrames },
	});
	return {
		url: htmlHostPageUrl(p.base, p),
		width: p.width,
		height: p.height,
		fps: p.fps,
		prepare: (page) => host(page, `configure(${config}, ${p.timeoutMs})`),
		seek: (page, frame) => host(page, `seek(${frame}, ${p.timeoutMs})`),
	};
}
