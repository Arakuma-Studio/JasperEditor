// Where the vector files and animations of a snapshot are, whoever resolved its media.
import { isAbsolute } from 'node:path';
import type { MediaHandle } from '@jasper/project';
import { normalizedLottieFile } from '../imports/lottie.ts';
import type { FileHashCache } from '../layer-bake/key.ts';

type Deps = {
	/** Folder of normalised animations (`normalizedLottieFile`). */
	cacheDir: string;
	hashes: FileHashCache;
	/** The file of a registered media. */
	resolvePath(mediaKey: string): Promise<string | null>;
};

/** The file to draw: an export's snapshot has paths, a preview's `/media/<key>`. */
export async function drawnDocument(deps: Deps, media: MediaHandle): Promise<string | null> {
	const key = /^\/media\/([^/?]+)$/.exec(media.url.split('?')[0]!)?.[1];
	const path = key
		? await deps.resolvePath(decodeURIComponent(key))
		: isAbsolute(media.url)
			? media.url
			: null;
	const hash = path && (await deps.hashes.hash(path));
	if (!path || !hash) return null;
	return media.lottie ? normalizedLottieFile(path, deps.cacheDir, hash) : path;
}
