// The measures behind Scene Edit Detection of a run of frames: how much each frame differs from the one before
// (`sceneDissimilarity`) and, for the frames above the threshold, the flash test. jasper-track measures them outside
// the engine process with every core; without it they are measured here, frame by frame, with the same results.
import {
	SCENE_DECODE,
	type SceneSignature,
	sceneDissimilarity,
	sceneFlashTest,
	sceneSignature,
} from '@jasper/project';
import type { JobContext } from '../jobs/types.ts';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { readFrames } from '../tracking/decode.ts';
import { nativeTracker, runNativeTracker } from '../tracking/native.ts';

export type SceneFrames = { scores: number[]; flash: (i: number) => boolean };

/** Measures at most `count` frames of the input `input` (FFmpeg arguments up to and including `-i <file>`). */
export async function measureSceneFrames(
	ff: Ffmpeg,
	o: { input: readonly string[]; size: { width: number; height: number }; count: number; threshold: number },
	ctx: Pick<JobContext, 'signal' | 'trackChild'>,
	onFrame: (frames: number) => void,
): Promise<SceneFrames> {
	const s = Math.min(1, SCENE_DECODE / Math.max(o.size.width, o.size.height));
	const width = Math.max(8, Math.round((o.size.width * s) / 2) * 2);
	const height = Math.max(8, Math.round((o.size.height * s) / 2) * 2);
	const args = [
		...o.input,
		...['-map', '0:v:0', '-an', '-sn', '-dn'],
		...['-vf', `scale=${width}:${height}:flags=area,format=rgba`, '-fps_mode', 'passthrough'],
		...['-frames:v', String(o.count), '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
	];
	const scores: number[] = [];
	const flash: boolean[] = [];
	const out: SceneFrames = { scores, flash: (i) => flash[i] === true };
	const native = await nativeTracker();
	if (native) {
		const { bin: ffmpeg, args: full } = ff.rawCommand(args);
		const span = { first: 0, count: o.count, args: full };
		await runNativeTracker<{ score: number; flash: boolean }>(
			native,
			{ job: 'scenes', ffmpeg, span, width, height, threshold: o.threshold },
			ctx,
			(f) => {
				scores.push(f.score);
				flash.push(f.flash);
				onFrame(scores.length);
			},
		);
		return out;
	}
	const child = ff.spawnRaw(args, { signal: ctx.signal, onSpawn: (c) => ctx.trackChild(c) });
	// Frame j's flash test needs frames j − 3 … j + 2: it is decided when frame j + 2 arrives, or at the end.
	const ring: SceneSignature[] = [];
	const decide = (j: number) => {
		if (j < 1) return;
		flash[j] =
			scores[j]! >= o.threshold &&
			sceneFlashTest((k) => (j + k < scores.length ? ring[(j + k) % 6] : undefined), o.threshold);
	};
	for await (const data of readFrames(child, width * height * 4, ctx.signal)) {
		const n = scores.length;
		const sig = sceneSignature({ width, height, data });
		scores.push(n ? sceneDissimilarity(ring[(n - 1) % 6]!, sig) : 0);
		ring[n % 6] = sig;
		decide(n - 2);
		onFrame(n + 1);
	}
	decide(scores.length - 2);
	decide(scores.length - 1);
	return out;
}
