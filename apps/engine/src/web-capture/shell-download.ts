// The capture's own browser, fetched when a capture first misses it (as Remotion fetches the browser of its renders):
// one pinned chrome-headless-shell of Chrome for Testing, verified against the hash below, into `<appdir>/browsers`.
// Until it is there, and where there is none (macOS builds refuse `beginFrame`; Linux on ARM has no build), captures use
// the installed Chrome.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { EngineCapabilities } from '@jasper/api';
import type { JobQueue } from '../jobs/queue.ts';
import { type JobContext, JobError } from '../jobs/types.ts';
import { extractZip } from '../mg-bundles/zip.ts';
import { DownloadError, type DownloadSpec, downloadVerified } from '../tools/download.ts';
import { atomicWriteFile } from '../tools/fs.ts';

export type ShellBuild = DownloadSpec & { version: string };

/**
 * The version Remotion's renders are tested with (`TESTED_VERSION` of @remotion/renderer): later ones changed
 * HTML-in-Canvas, which effects on text and graphics draw through (159 fails there).
 */
const VERSION = '149.0.7790.0';
const build = (platform: string, sha256: string, sizeBytes: number): ShellBuild => ({
	version: VERSION,
	url: `https://storage.googleapis.com/chrome-for-testing-public/${VERSION}/${platform}/chrome-headless-shell-${platform}.zip`,
	sha256,
	sizeBytes,
});
const BUILDS: Record<string, ShellBuild> = {
	'linux-x64': build(
		'linux64',
		'a3b011ab4c726e215cdeb623907a09cfb48f07054a7271fdda555ee2ae4f804d',
		119_987_220,
	),
	'win32-x64': build(
		'win64',
		'8a112c0e768907ff382ff994dcde35cdbd0e1f5a3a475da93d3a83e3260e78c2',
		118_785_025,
	),
};

/** After a failed download the next captures wait this long before they ask again. */
const RETRY_MS = 30 * 60_000;

export type ShellState = NonNullable<EngineCapabilities['render']['webCapture']>;

export class ShellDownload {
	private readonly build: ShellBuild | null;
	private failure: { message: string; at: number; final: boolean } | null = null;
	private jobId: string | null = null;

	constructor(
		private readonly o: {
			/** `<appdir>/browsers` */
			dir: string;
			tmpDir: string;
			queue: JobQueue;
			/** The user lets the engine download what it needs (Privacy & Network). */
			allowed(): Promise<boolean>;
			/** The state changed. */
			onChange(): void;
			build?: ShellBuild;
		},
	) {
		this.build = o.build ?? BUILDS[`${process.platform}-${process.arch}`] ?? null;
		o.queue.registerRunner('browser-download', (ctx) => this.install(ctx));
	}

	/** `browser`: what a capture would use now (null = none). */
	state(browser: { controlled: boolean } | null): ShellState {
		if (browser?.controlled) return { state: 'ready' };
		if (!this.build) return { state: browser ? 'slow' : 'unavailable' };
		if (this.jobId) return { state: 'downloading' };
		return {
			state: 'needs-browser-download',
			...(this.failure ? { message: this.failure.message } : {}),
		};
	}

	/** A capture had to do without: the browser is downloaded in the background, once. */
	async want(): Promise<void> {
		const { build, failure } = this;
		if (!build || this.jobId || (failure && (failure.final || Date.now() - failure.at < RETRY_MS))) return;
		if (!(await this.o.allowed()) || this.jobId) return;
		const refused = await readFile(this.refusal(build), 'utf8').catch(() => null);
		if (this.jobId) return;
		if (refused !== null) {
			this.failure = { message: refused.slice(0, 500), at: Date.now(), final: true };
			this.o.onChange();
			return;
		}
		const { id } = this.o.queue.submit({
			kind: 'browser-download',
			title: 'Download the browser for web content',
			priority: 'background',
			cpuSlots: 0,
			origin: { type: 'system' },
			dedupeKey: 'browser:capture',
			input: {},
		});
		this.jobId = id;
		this.o.onChange();
		void this.o.queue.wait(id).then((job) => {
			this.jobId = null;
			this.failure =
				job.state === 'succeeded'
					? null
					: {
							message: job.error?.message ?? 'The download was cancelled',
							at: Date.now(),
							// (cancelled by the user: not again before the next start)
							final: job.state === 'cancelled',
						};
			this.o.onChange();
		});
	}

	/** Written when this computer cannot run the build: it is not downloaded again. */
	private refusal(build: ShellBuild): string {
		return join(this.o.dir, `${build.version}.unusable`);
	}

	private async install(ctx: JobContext): Promise<{ version: string }> {
		const { build } = this;
		const { dir, tmpDir } = this.o;
		if (!build) throw new JobError('WEB_CAPTURE_UNAVAILABLE', 'There is no build for this computer', false);
		const { version } = build;
		const target = join(dir, version);
		if (existsSync(target)) return { version };
		const zip = join(dir, `${version}.zip`);
		await mkdir(tmpDir, { recursive: true });
		const work = await mkdtemp(join(tmpDir, 'browser-'));
		try {
			await downloadVerified(build, zip, {
				signal: ctx.signal,
				onProgress: (n) => ctx.progress((n / build.sizeBytes) * 0.9, { stage: 'Downloading' }),
			});
			ctx.progress(0.9, { stage: 'Unpacking' });
			await extractZip(zip, work);
			ctx.signal.throwIfAborted();
			const [folder] = await readdir(work);
			const executable = join(
				work,
				folder ?? '',
				process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell',
			);
			await chmod(executable, 0o755);
			const problem = await starts(executable);
			if (problem) {
				await rm(zip, { force: true });
				const message = `This computer cannot run the downloaded browser: ${problem}`;
				await atomicWriteFile(this.refusal(build), message);
				throw new JobError('WEB_CAPTURE_UNAVAILABLE', message, false);
			}
			await rename(work, target);
			await rm(zip, { force: true });
			// (the versions before it)
			for (const name of await readdir(dir))
				if (name !== version && /^\d+(\.\d+)+(\.zip(\.partial)?|\.unusable)?$/.test(name))
					await rm(join(dir, name), { recursive: true, force: true }).catch(() => undefined);
			return { version };
		} catch (e) {
			if (ctx.signal.aborted) throw new JobError('JOB_CANCELLED', 'Cancelled');
			if (e instanceof JobError) throw e;
			throw new JobError(
				e instanceof DownloadError ? e.code : 'E_IO',
				(e as Error).message,
				!(e instanceof DownloadError) || e.transient,
			);
		} finally {
			await rm(work, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

/** Why `executable` does not start (a system library is missing…); null when it does. */
function starts(executable: string): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(executable, ['--version'], { timeout: 20_000 }, (error, _out, stderr) =>
			resolve(error ? (stderr.trim() || error.message).slice(0, 300) : null),
		);
	});
}
