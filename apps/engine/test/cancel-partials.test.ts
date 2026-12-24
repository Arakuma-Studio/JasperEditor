// The export destination is the only output outside the appdir: its name is claimed exclusively,
// registered as a partial before any byte is written, and copying stops on cancellation.
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copyNoOverwrite, copyReplacing } from '../src/export/service.ts';
import { JobQueue } from '../src/jobs/queue.ts';
import { tempAppdir } from './temp.ts';

const queues: JobQueue[] = [];
afterEach(async () => {
	for (const q of queues.splice(0)) await q.shutdown(1000);
});

function makeQueue() {
	const dir = tempAppdir('jasper-cancel-');
	const q = new JobQueue({ journalPath: null, tmpDir: join(dir, 'tmp'), logDir: null, totalSlots: 2 });
	queues.push(q);
	return { q, dir };
}

describe('copyNoOverwrite', () => {
	it('never overwrites: picks "name (2)", "name (3)" and claims the name exclusively', async () => {
		const dir = tempAppdir('jasper-copy-');
		const src = join(dir, 'src.mp4');
		writeFileSync(src, 'video');
		const out = join(dir, 'out', 'cut.mp4');
		const a = await copyNoOverwrite(src, out);
		const [b, c] = await Promise.all([copyNoOverwrite(src, out), copyNoOverwrite(src, out)]);
		expect(a).toBe(out);
		expect(new Set([b, c])).toEqual(
			new Set([join(dir, 'out', 'cut (2).mp4'), join(dir, 'out', 'cut (3).mp4')]),
		);
		expect(readFileSync(c!, 'utf8')).toBe('video');
	});

	it('reports the claimed path and removes it when the copy is aborted', async () => {
		const dir = tempAppdir('jasper-copy-');
		const src = join(dir, 'render.mp4');
		writeFileSync(src, 'video');
		const ac = new AbortController();
		const claimed: string[] = [];
		const dest = join(dir, 'final.mp4');
		await expect(
			copyNoOverwrite(src, dest, {
				signal: ac.signal,
				claimed: (p) => {
					claimed.push(p);
					ac.abort();
				},
			}),
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(claimed).toEqual([dest]);
		expect(existsSync(dest)).toBe(false);
	});
});

describe('copyReplacing (start_export overwrite)', () => {
	it('replaces the file through a claimed temporary file; an aborted copy leaves the old file untouched', async () => {
		const dir = tempAppdir('jasper-copy-');
		const src = join(dir, 'render.mp4');
		writeFileSync(src, 'new video');
		const dest = join(dir, 'out', 'cut.mp4');
		const ac = new AbortController();
		const claimed: string[] = [];
		mkdirSync(join(dir, 'out'));
		writeFileSync(dest, 'old video');
		await expect(
			copyReplacing(src, dest, {
				signal: ac.signal,
				claimed: (p) => {
					claimed.push(p);
					ac.abort();
				},
			}),
		).rejects.toMatchObject({ name: 'AbortError' });
		expect(claimed).toHaveLength(1);
		expect(claimed[0]).not.toBe(dest);
		expect(readFileSync(dest, 'utf8')).toBe('old video');
		expect(readdirSync(join(dir, 'out'))).toEqual(['cut.mp4']);
		expect(await copyReplacing(src, dest)).toEqual({ path: dest, replaced: true });
		expect(readFileSync(dest, 'utf8')).toBe('new video');
		expect(readdirSync(join(dir, 'out'))).toEqual(['cut.mp4']);
	});
});

describe('files of repeated exports', () => {
	it('never share their bytes, and one over itself leaves nothing behind', async () => {
		const dir = tempAppdir('jasper-copy-');
		const user = join(dir, 'user');
		const [first, again] = [join(dir, 'job1.mp4'), join(dir, 'job2.mp4')];
		writeFileSync(first, 'the video');
		const a = await copyNoOverwrite(first, join(user, 'A.mp4'));
		linkSync(first, again); // (an unchanged project: the export is the earlier file)
		const b = await copyNoOverwrite(again, join(user, 'B.mp4'));
		const c = await copyReplacing(again, join(user, 'C.mp4'));
		expect(await copyReplacing(again, a)).toEqual({ path: a, replaced: true });
		expect(readdirSync(user).sort()).toEqual(['A.mp4', 'B.mp4', 'C.mp4']);
		writeFileSync(a, 'edited');
		expect(readFileSync(b, 'utf8')).toBe('the video');
		expect(readFileSync(c.path, 'utf8')).toBe('the video');
	});
});

describe('cancelled export copy (job queue)', () => {
	it('a cancel after the copy finished (before the job ends) removes the copied file too', async () => {
		const { q, dir } = makeQueue();
		const src = join(dir, 'src.mp4');
		writeFileSync(src, 'video');
		const dest = join(dir, 'done.mp4');
		let jobId = '';
		q.registerRunner('export', async (ctx) => {
			const path = await copyNoOverwrite(src, dest, {
				signal: ctx.signal,
				claimed: (p) => ctx.addPartial(p),
			});
			q.cancel(jobId);
			return { path };
		});
		q.start();
		jobId = q.submit({ kind: 'export', title: 'Export', priority: 'user', cpuSlots: 1 }).id;
		expect((await q.wait(jobId)).state).toBe('cancelled');
		expect(existsSync(dest)).toBe(false);
	});
});
