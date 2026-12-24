// The idle scheduler (docs/wp-notes/idle-work.md) on the engine's real job queue.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectDocument } from '@jasper/project';
import { afterEach, expect, it } from 'vitest';
import { Broadcaster } from '../src/events/broadcaster.ts';
import { type IdleTask, IdleWork } from '../src/idle/service.ts';
import { JobQueue } from '../src/jobs/queue.ts';
import { tempAppdir } from './temp.ts';

const queues: JobQueue[] = [];
afterEach(async () => {
	for (const q of queues.splice(0)) await q.shutdown(1000);
});

type Run = { key: string; finish(): void; fail(): void; ended: Promise<void> };

/** Idle work and a queue whose jobs end when the test says so. `run()` = the next job that starts. */
function setup(tasks: () => IdleTask[]) {
	const dir = tempAppdir('jasper-idle-');
	const broadcaster = new Broadcaster();
	const queue = new JobQueue({
		journalPath: join(dir, 'jobs.jsonl'),
		tmpDir: join(dir, 'tmp'),
		totalSlots: 4,
		broadcaster,
	});
	queues.push(queue);
	const started: Run[] = [];
	const waiting: ((r: Run) => void)[] = [];
	for (const kind of ['mg-prerender', 'still'] as const)
		queue.registerRunner(kind, (ctx) => {
			let settle!: { finish(): void; fail(): void };
			const work = new Promise<void>((resolve, reject) => {
				settle = { finish: resolve, fail: () => reject(new Error('broken')) };
				ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
			});
			const run = { key: String(ctx.input), ...settle, ended: work.catch(() => undefined) };
			const next = waiting.shift();
			if (next) next(run);
			else started.push(run);
			return work;
		});
	queue.start();
	const idle = new IdleWork({
		load: async () => ({ document: {} as ProjectDocument, revision: 1 }),
		enabled: async () => true,
		submit: (job) => {
			const { id } = queue.submit(job);
			return { id, ended: queue.wait(id) };
		},
		cancel: (id) => void queue.cancel(id),
		foreground: () => queue.foreground,
		quietMs: 0,
	});
	broadcaster.subscribe((e) => {
		if ((e.payload as { priority?: string }).priority !== 'background') idle.check();
	});
	idle.register({ name: 'test', plan: async () => tasks() });
	const run = () => {
		const had = started.shift();
		return had ? Promise.resolve(had) : new Promise<Run>((resolve) => waiting.push(resolve));
	};
	const still = () =>
		queue.submit({ kind: 'still', title: 'Still', priority: 'interactive', cpuSlots: 1, input: 'user' });
	return { queue, idle, run, still, started, journal: () => readFileSync(join(dir, 'jobs.jsonl'), 'utf8') };
}

const task = (key: string, order: number): IdleTask => ({
	key,
	order,
	job: { kind: 'mg-prerender', title: key, cpuSlots: 2, input: key },
});

it('makes one thing at a time, gives way to a job of the user and comes back to what it left', async () => {
	const s = setup(() => [task('b', 100), task('a', 1)]);
	s.idle.opened('p');
	const a = await s.run();
	expect(a.key).toBe('a');
	expect(s.queue.list({ active: true })).toHaveLength(1);
	s.still();
	await a.ended;
	const user = await s.run();
	expect(user.key).toBe('user');
	user.finish();
	const again = await s.run();
	expect(again.key).toBe('a');
	// What was taken back is no job the user sees, nor one a restart brings back.
	expect(s.queue.list().filter((j) => j.kind === 'mg-prerender')).toHaveLength(1);
	expect(s.journal()).not.toContain('mg-prerender');
	again.finish();
	expect((await s.run()).key).toBe('b');
});

it('waits while it is held or the playhead moves, and drops work the document no longer needs', async () => {
	let tasks = [task('old', 1)];
	const s = setup(() => tasks);
	const release = s.idle.pause('playback');
	s.idle.opened('p');
	release();
	const old = await s.run();
	s.idle.playhead('p', { frame: 10 });
	await old.ended;
	const back = await s.run();
	expect(back.key).toBe('old');
	tasks = [task('new', 1)];
	s.idle.opened('p');
	await back.ended;
	expect((await s.run()).key).toBe('new');
	expect(s.started).toHaveLength(0);
});

it('does not repeat what failed until its source says that something changed', async () => {
	const s = setup(() => [task('bad', 1), task('good', 2)]);
	s.idle.opened('p');
	(await s.run()).fail();
	const good = await s.run();
	expect(good.key).toBe('good');
	good.finish();
	s.idle.changed('p');
	expect((await s.run()).key).toBe('bad');
});
