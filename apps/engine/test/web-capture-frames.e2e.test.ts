// Frames of ProRes files for captured pages (web-capture/intra-frames.ts) against Remotion's extractor. Needs the
// Remotion compositor and FFmpeg: REMOTION_E2E=1.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Ffmpeg, resolveBinaries } from '../src/tools/ffmpeg.ts';
import { runTool } from '../src/tools/process.ts';
import { IntraFrames } from '../src/web-capture/intra-frames.ts';

const { RenderInternals } = createRequire(import.meta.url)(
	'@remotion/renderer',
) as typeof import('@remotion/renderer');

describe.runIf(process.env.REMOTION_E2E === '1')('frames of ProRes files', () => {
	const ff = new Ffmpeg(resolveBinaries({}));
	let dir = '';
	let server: Awaited<ReturnType<typeof RenderInternals.prepareServer>>;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'intra-frames-'));
		await writeFile(join(dir, 'index.html'), '<html></html>');
		await writeFile(join(dir, 'bundle.js'), '');
		await writeFile(join(dir, 'bundle.js.map'), '{"version":3,"sources":[],"mappings":""}');
		server = await RenderInternals.prepareServer({
			webpackConfigOrServeUrl: dir,
			port: null,
			remotionRoot: tmpdir(),
			offthreadVideoThreads: 1,
			logLevel: 'error',
			indent: false,
			offthreadVideoCacheSizeInBytes: 256 * 1024 ** 2,
			binariesDirectory: null,
			forceIPv4: true,
			sampleRate: 48_000,
		});
	});
	afterAll(async () => {
		await server.closeServer(true);
		await rm(dir, { recursive: true, force: true });
	});

	const pixels = async (picture: Uint8Array): Promise<string> => {
		const file = join(dir, 'picture');
		await writeFile(file, picture);
		const demuxer = picture[0] === 0x89 ? 'png_pipe' : 'bmp_pipe';
		const args = ['-v', 'error', '-f', demuxer, '-i', file, '-pix_fmt', 'rgba', '-f', 'md5', '-'];
		return (await runTool(ff.bins.ffmpeg!, args)).stdout;
	};

	it.each([
		{ name: 'with alpha', rate: '30000/1001', profile: '4444', format: 'yuva444p10le' },
		{ name: 'without alpha', rate: '25', profile: '3', format: 'yuv422p10le' },
	])('are those of the extractor, $name', async ({ rate, profile, format }) => {
		const src = join(dir, `${format}.mov`);
		const [num, den = 1] = rate.split('/').map(Number) as [number, number?];
		await ff.run([
			...['-f', 'lavfi', '-i', `testsrc2=s=321x181:r=${rate}:d=2,format=rgba,colorchannelmixer=aa=0.6`],
			...['-c:v', 'prores_ks', '-profile:v', profile, '-pix_fmt', format],
			...['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', src],
		]);
		const frames = new IntraFrames(ff);
		for (const at of [0, 1, 15.7, 16, 33.0001, 44.3, 49, 80])
			for (const transparent of [true, false]) {
				const time = (at * den) / num;
				const own = await frames.picture(src, time, transparent);
				const theirs = await server.compositor.executeCommand('ExtractFrame', {
					src,
					original_src: src,
					time,
					transparent,
					tone_mapped: true,
				});
				expect(own?.[0], `frame ${at}`).toBe(theirs[0]);
				// (a browser converts the colours of a tagged PNG)
				expect(own!.toString('latin1')).not.toMatch(/gAMA|cHRM|sRGB|cICP|iCCP/);
				expect(await pixels(own!), `frame ${at}`).toBe(await pixels(theirs));
			}
		frames.stop();
	});
});
