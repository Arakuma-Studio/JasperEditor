// The files scenes name (fonts, vector files, animations), and what is in them: a replaced file makes new pictures.
import type { FontFiles } from './process.ts';

type Catalog = {
	filePath(rest: string): string | null;
	resolve(family: string, weight: number, italic: boolean): { url: string } | null;
};
type Hashes = { hash(path: string | null): Promise<string | null> };

/** The app's own text font: draws what the chosen font lacks. */
const FALLBACK_FAMILY = 'Source Sans 3';

export class RasterFonts {
	/** Counts the files that changed since they were first looked up. */
	changes = 0;
	private readonly drawn = new Map<string, string>();
	private readonly known = new Map<string, { path: string; hash: string }>();

	constructor(
		private readonly catalog: Catalog,
		private readonly hashes: Hashes,
	) {}

	/** The name of a media file in scenes: what is in it, so the same picture in two projects is drawn once. */
	async media(path: string): Promise<string | null> {
		const hash = await this.hashes.hash(path);
		if (!hash) return null;
		const name = `media:${hash.slice(0, 32)}`;
		this.drawn.set(name, path);
		return name;
	}

	private path(name: string): string | null {
		if (name.startsWith('media:')) return this.drawn.get(name) ?? null;
		const m = /^fallback:(\d{1,4}):(normal|italic)$/.exec(name);
		if (!m) return this.catalog.filePath(name);
		const face = this.catalog.resolve(FALLBACK_FAMILY, Number(m[1]), m[2] === 'italic');
		return face ? this.catalog.filePath(face.url.replace(/^\/fonts\//, '')) : null;
	}

	/** Looks the files up again: the user may have replaced one since. Names without a file are left out. */
	async load(names: Iterable<string>): Promise<FontFiles> {
		const out: FontFiles = {};
		await Promise.all(
			[...new Set(names)].map(async (name) => {
				const path = this.path(name);
				const hash = path && (await this.hashes.hash(path));
				if (!path || !hash) {
					this.known.delete(name);
					return;
				}
				out[name] = path;
				const old = this.known.get(name);
				if (old && old.hash !== hash) this.changes++;
				this.known.set(name, { path, hash });
			}),
		);
		return out;
	}

	/** Files of names that `load` has seen. */
	files(names: Iterable<string>): FontFiles {
		const out: FontFiles = {};
		for (const n of names) {
			const f = this.known.get(n);
			if (f) out[n] = f.path;
		}
		return out;
	}

	readonly id = (name: string): string | null => this.known.get(name)?.hash ?? null;
}
