// jasper-track (native/track): the trackers and picture analyses as one process per job. It runs FFmpeg itself, prints
// its results as NDJSON and is killed with the job. Without the binary (`JASPER_TRACK=off`, no cargo build) the
// callers run their JavaScript / OpenCV.js versions, which give the same results within the tolerances of
// docs/wp-notes/tracking.md.
import { ENV } from '@jasper/config';
import { type JobContext, JobError } from '../jobs/types.ts';
import { type NativeResolution, resolveNativeBinary } from '../tools/native-binary.ts';
import { runTool, spawnTool, ToolError } from '../tools/process.ts';

/** The job format this engine speaks (`PROTOCOL` in native/track/src/main.rs). */
const PROTOCOL = 1;

const checked = new Map<string, Promise<string | null>>();

const resolveTrackBinary = (): NativeResolution =>
	resolveNativeBinary({ name: 'jasper-track', crate: 'track', env: ENV.TRACK, build: 'pnpm track:build' });

/** The binary to use, or null when there is none or it is of another version than the engine. */
export function nativeTracker(): Promise<string | null> {
	const bin = resolveTrackBinary().path;
	if (!bin) return Promise.resolve(null);
	let ok = checked.get(bin);
	if (!ok) {
		ok = runTool(bin, ['--version'], { signal: AbortSignal.timeout(10_000) }).then(
			(r) => ((JSON.parse(r.stdout) as { protocol?: number }).protocol === PROTOCOL ? bin : null),
			() => null,
		);
		checked.set(bin, ok);
	}
	return ok;
}

/** Runs one job; `onLine` gets every result line in order. Rejects with the job's error, killing the process. */
export async function runNativeTracker<T>(
	bin: string,
	job: object,
	ctx: Pick<JobContext, 'signal' | 'trackChild'>,
	onLine: (line: T) => void,
): Promise<void> {
	const child = spawnTool(bin, ['run'], {
		stdin: 'pipe',
		signal: ctx.signal,
		onSpawn: (c) => ctx.trackChild(c),
	});
	const closed = new Promise<number | null>((resolve, reject) => {
		child.once('error', (e) => reject(new ToolError('BINARY_MISSING', `Cannot start ${bin}: ${e.message}`)));
		child.once('close', resolve);
	});
	closed.catch(() => undefined);
	let stderr = '';
	child.stderr!.setEncoding('utf8').on('data', (c: string) => {
		stderr = (stderr + c).slice(-4000);
	});
	// A process that dies before it read its job reports through `closed`.
	child.stdin!.on('error', () => undefined);
	child.stdin!.end(JSON.stringify(job));
	let failure: { code: string; message: string } | null = null;
	let rest = '';
	try {
		for await (const chunk of child.stdout!.setEncoding('utf8') as AsyncIterable<string>) {
			const lines = (rest + chunk).split('\n');
			rest = lines.pop()!;
			for (const l of lines) {
				const o = JSON.parse(l) as T & { error?: { code: string; message: string } };
				if (o.error) failure = o.error;
				else onLine(o);
			}
		}
	} catch (e) {
		child.kill('SIGKILL');
		if (!ctx.signal.aborted) throw e;
	}
	const code = await closed;
	if (ctx.signal.aborted) throw new JobError('JOB_CANCELLED', 'Cancelled');
	if (failure) throw new ToolError(failure.code, failure.message, { stderr });
	if (code !== 0)
		throw new ToolError('TOOL_FAILED', `jasper-track exited with ${code}: ${stderr.trim().slice(-1500)}`, {
			stderr,
		});
}
