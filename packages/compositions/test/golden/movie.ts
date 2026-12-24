import { ffmpeg } from '@jasper/testkit/oracle';
import { GH, GW } from './scenes.ts';

/** The generated movie of the golden scenes: 2 s, 30 fps, every picture a key frame. */
export function goldenMovie(path: string): void {
	ffmpeg([
		...['-f', 'lavfi', '-i', `testsrc2=s=${GW}x${GH}:r=30:d=2`, '-pix_fmt', 'yuv420p'],
		...['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '20', '-g', '1', path],
	]);
}
