// A GPU that fails under a native export (docs/wp-notes/export-performance.md §5 "When the GPU fails"). Reported with
// the video memory full: exports ended with `CUDA_ERROR_OUT_OF_MEMORY`, one stayed at 0 % until it was cancelled, and
// one delivered a frame of broken blocks as a success. The engine runs an ffmpeg stand-in with a CUDA device that fails
// as asked: every process that decodes on it misbehaves, the ones that decode on the CPU are the real ffmpeg.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineJob, ExportResult } from '@jasper/api';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { coreServices } from '../src/tools/services.ts';
import {
	closeApps,
	DocBuilder,
	ensureFixtures,
	fixture,
	JSON_H,
	makeApp,
	register,
	TEST_FFMPEG,
	TEST_FFPROBE,
	type TestApp,
} from './helpers.ts';

/** `dead` / `damaged`: the composites on the CPU hang / report a source they cannot decode as well. */
type Gpu = 'full' | 'broken-frame' | 'hung' | 'dead' | 'damaged';

let app: TestApp;
let work: string;

beforeAll(async () => {
	ensureFixtures();
	work = mkdtempSync(join(tmpdir(), 'jasper-gpu-'));
	const ffmpeg = join(work, 'ffmpeg');
	writeFileSync(
		ffmpeg,
		`#!/bin/bash
real='${TEST_FFMPEG}'
case " $* " in
*hwupload_cuda*) exit 0 ;;
*' -hwaccel cuda '*) echo run >> '${work}/gpu-runs' ;;
*' -filter_complex '*)
	case "$(cat '${work}/gpu')" in
	dead) exec sleep 1000 ;;
	damaged) echo '[h264 @ 0x1] error while decoding MB 53 20, bytestream -7' >&2 ;;
	esac
	exec "$real" "$@" ;;
*) exec "$real" "$@" ;;
esac
case "$(cat '${work}/gpu')" in
full)
	echo '[AVHWDeviceContext @ 0x1] cu->cuCtxCreate(&hwctx->cuda_ctx, desired_flags, hwctx->internal->cuda_device) failed -> CUDA_ERROR_OUT_OF_MEMORY: out of memory' >&2
	echo "Failed to set value 'cuda=jcu' for option 'init_hw_device': Generic error in an external library" >&2
	exit 187 ;;
hung | dead) exec sleep 1000 ;;
esac
args=()
while [ $# -gt 0 ]; do
	case "$1" in
	-init_hw_device | -hwaccel | -hwaccel_device) shift 2 ;;
	*) args+=("$1"); shift ;;
	esac
done
echo '[h264 @ 0x1] ctx->cvdl->cuvidDecodePicture(ctx->cuvid_decoder, &ctx->pic_params) failed -> CUDA_ERROR_OUT_OF_MEMORY: out of memory' >&2
exec "$real" "\${args[@]}"
`,
	);
	chmodSync(ffmpeg, 0o755);
	app = await makeApp({
		env: { JASPER_FFMPEG: ffmpeg, JASPER_FFPROBE: TEST_FFPROBE, JASPER_HW_ENCODERS: '0' },
	});
}, 180_000);
afterEach(() => {
	delete process.env.JASPER_EXPORT_STALL_SEC;
});
afterAll(async () => {
	await closeApps();
	rmSync(work, { recursive: true, force: true });
});

async function exportWith(gpu: Gpu, blendMode?: string) {
	writeFileSync(join(work, 'gpu'), gpu);
	writeFileSync(join(work, 'gpu-runs'), '');
	const d = new DocBuilder();
	const media = d.addMedia(await register(app, fixture('clip-a.mp4')));
	const place = (track: string, from: number) => ({
		type: 'clip.place',
		source: { mediaId: media },
		at: 0,
		tracks: { video: track },
		sourceRange: { in: { sourceFrames: from }, out: { sourceFrames: from + 20 } },
	});
	d.tx([place('V1', 0)]);
	if (blendMode) {
		const top = d.tx([{ ...place('V2', 40), ref: '$top' }]).refs.$top!;
		d.tx([{ type: 'clip.update', clipIds: [top], patch: { blendMode } }]);
	}
	const r = await app.inject({
		method: 'POST',
		url: '/api/exports',
		headers: JSON_H,
		payload: {
			envelope: d.envelope(),
			sequenceId: d.seqId,
			settings: {
				sequenceId: d.seqId,
				range: { type: 'entire' },
				container: 'mp4',
				engine: 'native',
				video: {
					codec: 'h264',
					width: 640,
					height: 360,
					frameRate: { num: 30, den: 1 },
					scaling: 'fit',
					quality: { mode: 'crf', value: 23 },
					encoderSpeed: 'fast',
				},
				audio: { codec: 'aac', sampleRate: 48000, channels: 2 },
			},
		},
	});
	expect(r.statusCode, r.body).toBe(202);
	const job = (await coreServices(app).queue.wait((r.json() as EngineJob).id)) as EngineJob & {
		result: ExportResult;
	};
	return { job, gpuRuns: readFileSync(join(work, 'gpu-runs'), 'utf8').split('\n').length - 1 };
}

describe.skipIf(process.platform === 'win32')('a GPU that fails under an export', () => {
	it.each([
		['full', /CUDA_ERROR_OUT_OF_MEMORY/],
		['broken-frame', /cuvidDecodePicture/],
		['hung', /no progress/],
	] as const)('%s: rendered again on the CPU, and the result says so', async (gpu, why) => {
		if (gpu === 'hung') process.env.JASPER_EXPORT_STALL_SEC = '4';
		const { job, gpuRuns } = await exportWith(gpu);
		expect(job.error).toBeUndefined();
		expect(gpuRuns).toBe(1);
		expect(job.result.pipeline?.decode).toBe('cpu');
		expect(job.result.warnings).toContainEqual({
			code: 'GPU_FALLBACK',
			message: expect.stringMatching(why),
		});
	});

	it('a blend layer process without video memory is rendered again too', async () => {
		const { job } = await exportWith('full', 'multiply');
		expect(job.error).toBeUndefined();
		expect(job.result.pipeline?.decode).toBe('cpu');
		expect(job.result.warnings?.map((w) => w.code)).toEqual(['GPU_FALLBACK']);
	});

	it('a composite that hangs on the CPU too fails the export with its reason', async () => {
		process.env.JASPER_EXPORT_STALL_SEC = '1';
		const { job } = await exportWith('dead');
		expect(job).toMatchObject({
			state: 'failed',
			error: { code: 'EXPORT_STALLED', message: expect.stringMatching(/no progress/), retryable: true },
		});
	});

	it('a source that the CPU cannot decode either is delivered with a warning', async () => {
		const { job } = await exportWith('damaged');
		expect(job.error).toBeUndefined();
		expect(job.result.warnings).toContainEqual({
			code: 'SOURCE_DECODE_ERRORS',
			message: expect.stringMatching(/error while decoding/),
		});
	});
});
