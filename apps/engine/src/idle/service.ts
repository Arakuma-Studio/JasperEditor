// The engine's idle work (docs/wp-notes/idle-work.md): renders an export or the preview will want, made while nobody
// waits for anything. Sources say what an open project still needs; one job at a time runs in the queue's background
// lane and gives way (it is cancelled, and comes back) when the user plays, scrubs or starts a job.
import type { ProjectDocument } from '@jasper/project';
import type { JobSubmit } from '../jobs/types.ts';

/** A piece of work whose result stays on disk: a cancelled job keeps what it finished, so the next one goes on. */
export type IdleTask = {
	/** Identity of the result: tasks with the same key are the same work. */
	key: string;
	/** Smaller first: 0-99 what other work reads (captured compositions), 100 and up the rest; near the playhead first. */
	order: number;
	job: Omit<JobSubmit, 'priority' | 'dedupeKey' | 'transient'>;
};

export type IdleProject = {
	projectId: string;
	/** Validated and shared: never changed in place. */
	document: ProjectDocument;
	revision: number;
	/** The sequence and frame the editor shows, when it said so. */
	sequenceId?: string;
	frame?: number;
};

export type IdleSource = {
	name: string;
	/** What `project` still needs (nothing that is on disk already). */
	plan(project: IdleProject, signal: AbortSignal): Promise<readonly IdleTask[]>;
};

type JobEnd = { state: string };

export type IdleWorkOptions = {
	/** The document on disk of a project an editor has open; null = not open (any more), or not usable. */
	load(projectId: string): Promise<{ document: ProjectDocument; revision: number } | null>;
	/** The user's switch. */
	enabled(): Promise<boolean>;
	submit(job: JobSubmit): { id: string; ended: Promise<JobEnd> };
	cancel(jobId: string): void;
	/** A job somebody waits for is queued or running. */
	foreground(): boolean;
	log?(line: string): void;
	/** Nothing must have happened for this long before work starts. */
	quietMs?: number;
};

const QUIET_MS = 3000;

type Open = {
	projectId: string;
	sequenceId?: string;
	frame?: number;
	/** The tasks are of an older document, playhead or set of sources. */
	stale: boolean;
	tasks: IdleTask[];
};

export class IdleWork {
	private readonly sources = new Set<IdleSource>();
	private readonly projects = new Map<string, Open>();
	private readonly holds = new Set<symbol>();
	/** Finished or failed keys of a project: not offered again until a source says that something changed. */
	private readonly settled = new Map<string, Set<string>>();
	private current: { key: string; id: string; withdrawn: boolean } | null = null;
	private timer: NodeJS.Timeout | null = null;
	private planning: AbortController | null = null;
	private stopped = false;

	constructor(private readonly o: IdleWorkOptions) {}

	register(source: IdleSource): () => void {
		this.sources.add(source);
		this.replan();
		return () => {
			this.sources.delete(source);
			this.replan();
		};
	}

	/** Holds all idle work back until the returned function is called; holds add up. */
	pause(reason: string): () => void {
		const hold = Symbol(reason);
		this.holds.add(hold);
		this.giveWay();
		return () => {
			if (this.holds.delete(hold)) this.disturb();
		};
	}

	/** An editor has the project open and its document on disk is new. */
	opened(projectId: string): void {
		const had = this.projects.get(projectId);
		if (had) had.stale = true;
		else this.projects.set(projectId, { projectId, stale: true, tasks: [] });
		this.disturb();
	}

	closed(projectId: string): void {
		if (!this.projects.delete(projectId)) return;
		this.settled.delete(projectId);
		this.dropUnwanted();
	}

	/** What a source needs changed outside the document (settings, a removed file): it is asked again. */
	changed(projectId: string): void {
		this.settled.delete(projectId);
		const p = this.projects.get(projectId);
		if (p) p.stale = true;
		this.disturb();
	}

	/** The user plays or moves the playhead. */
	playhead(projectId: string, at: { sequenceId?: string; frame?: number }): void {
		const p = this.projects.get(projectId);
		if (p && (p.frame !== at.frame || p.sequenceId !== at.sequenceId))
			Object.assign(p, { ...at, stale: true });
		this.giveWay();
		this.disturb();
	}

	/** A job was queued or ended, or the switch was used. */
	check(): void {
		if (this.o.foreground()) this.giveWay();
		else if (!this.current) this.disturb(false);
	}

	/** The switch was turned off, or on. */
	async switched(): Promise<void> {
		if (await this.o.enabled()) this.disturb();
		else this.giveWay();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.giveWay();
	}

	private replan(): void {
		for (const p of this.projects.values()) p.stale = true;
		this.disturb();
	}

	/** Work starts (again) when nothing more has happened for a while; `restart` false: a wait under way goes on. */
	private disturb(restart = true): void {
		if (this.stopped || (this.timer && !restart)) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (this.projects.size === 0 || this.sources.size === 0) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.next().catch((e) => this.o.log?.(`[idle] ${(e as Error).message}`));
		}, this.o.quietMs ?? QUIET_MS);
		this.timer.unref?.();
	}

	private giveWay(): void {
		this.planning?.abort();
		if (!this.current || this.current.withdrawn) return;
		this.current.withdrawn = true;
		this.o.cancel(this.current.id);
	}

	private wanted(): IdleTask[] {
		const best = new Map<string, IdleTask>();
		for (const p of this.projects.values())
			for (const t of p.tasks) {
				if (this.settled.get(p.projectId)?.has(t.key)) continue;
				const had = best.get(t.key);
				if (!had || t.order < had.order) best.set(t.key, t);
			}
		return [...best.values()].sort((a, b) => a.order - b.order);
	}

	/** The running task goes on through edits that still need it. */
	private dropUnwanted(): void {
		if (this.current && !this.wanted().some((t) => t.key === this.current!.key)) this.giveWay();
	}

	private get held(): boolean {
		return this.stopped || this.holds.size > 0 || this.timer !== null || this.o.foreground();
	}

	private async next(): Promise<void> {
		if (this.planning || this.held || !(await this.o.enabled())) return;
		const planning = new AbortController();
		this.planning = planning;
		try {
			for (const p of [...this.projects.values()])
				if (p.stale && !planning.signal.aborted) await this.plan(p, planning.signal);
		} finally {
			this.planning = null;
		}
		this.dropUnwanted();
		// (a wait that ended during the planning found it busy)
		if ([...this.projects.values()].some((p) => p.stale)) this.disturb(false);
		if (this.held || this.current) return;
		const task = this.wanted()[0];
		if (task) this.start(task);
	}

	private async plan(p: Open, signal: AbortSignal): Promise<void> {
		p.stale = false;
		const loaded = await this.o.load(p.projectId);
		if (!loaded) {
			this.closed(p.projectId);
			return;
		}
		const { projectId, sequenceId, frame } = p;
		const project: IdleProject = {
			...{ projectId, ...loaded },
			...(sequenceId === undefined ? {} : { sequenceId }),
			...(frame === undefined ? {} : { frame }),
		};
		const tasks: IdleTask[] = [];
		for (const s of this.sources) {
			if (signal.aborted) break;
			try {
				tasks.push(...(await s.plan(project, signal)));
			} catch (e) {
				if (!signal.aborted) this.o.log?.(`[idle] ${s.name}: ${(e as Error).message}`);
			}
		}
		if (signal.aborted) p.stale = true;
		else p.tasks = tasks;
	}

	private start(task: IdleTask): void {
		const { id, ended } = this.o.submit({
			origin: { type: 'system' },
			...task.job,
			priority: 'background',
			dedupeKey: `idle:${task.key}`,
			transient: true,
		});
		const current = { key: task.key, id, withdrawn: false };
		this.current = current;
		const done = async () => {
			const { state } = await ended;
			this.current = null;
			if (state === 'cancelled' && current.withdrawn) {
				this.disturb(false);
				return;
			}
			// Done, failed, or cancelled by the user: it is not started again by itself.
			for (const p of this.projects.values()) {
				if (!p.tasks.some((t) => t.key === task.key)) continue;
				const keys = this.settled.get(p.projectId) ?? new Set();
				this.settled.set(p.projectId, keys.add(task.key));
			}
			await this.next();
		};
		done().catch((e) => this.o.log?.(`[idle] ${(e as Error).message}`));
	}
}
