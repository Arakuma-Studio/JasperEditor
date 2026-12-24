// Several recognitions side by side on one model: each runs its own code and, where it needs the model, waits; when
// every one waits, the calls of one kind that may share a pass run as one batch. So the windows of independent chunks
// share decoder passes without the recognition code knowing about batches.

type Kind<Req, Res> = {
	run(group: readonly Req[]): Promise<Res[]>;
	/** Calls share a pass only with the same key (default: all of them). */
	key?(req: Req): unknown;
};

type Waiting = {
	kind: Kind<never, unknown>;
	req: never;
	resolve(v: unknown): void;
	reject(e: unknown): void;
};

export class Together {
	private waiting: Waiting[] = [];
	private live = 0;
	private busy = false;
	private failed = false;

	/** Runs `task` `width` times at once; rejects with the first failure, after which no pass starts. */
	async run(width: number, task: () => Promise<void>): Promise<void> {
		this.live = width;
		await Promise.all(
			Array.from({ length: width }, async () => {
				try {
					await task();
				} catch (e) {
					this.failed = true;
					throw e;
				}
				this.live--;
				void this.turn();
			}),
		);
	}

	/** A model call of one task: resolves when a pass has served it. */
	ask<Req, Res>(kind: Kind<Req, Res>, req: Req): Promise<Res> {
		return new Promise<Res>((resolve, reject) => {
			this.waiting.push({ kind, req, resolve, reject } as unknown as Waiting);
			void this.turn();
		});
	}

	private async turn(): Promise<void> {
		if (this.busy || this.failed || !this.waiting.length || this.waiting.length < this.live) return;
		// the largest group that may share a pass; the oldest when equal
		const groups = new Map<unknown, Map<unknown, Waiting[]>>();
		let best: Waiting[] = [];
		for (const w of this.waiting) {
			const keys = groups.get(w.kind) ?? new Map<unknown, Waiting[]>();
			groups.set(w.kind, keys);
			const key = w.kind.key?.(w.req);
			const group = keys.get(key) ?? [];
			keys.set(key, group);
			group.push(w);
		}
		for (const keys of groups.values())
			for (const group of keys.values()) if (group.length > best.length) best = group;
		this.waiting = this.waiting.filter((w) => !best.includes(w));
		this.busy = true;
		let settle: () => void;
		try {
			const got = await best[0]!.kind.run(best.map((w) => w.req));
			settle = () => {
				for (const [i, w] of best.entries()) w.resolve(got[i]);
			};
		} catch (e) {
			this.failed = true;
			settle = () => {
				for (const w of best) w.reject(e);
			};
		}
		this.busy = false;
		settle();
	}
}
