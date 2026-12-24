// three-d: loading 3D model media for Advanced 3D (the shared parser of @jasper/project; base colour images decoded
// with createImageBitmap). Models are cached by URL; the format is sniffed from the bytes (media URLs carry no name).
import { type ModelFormat, type ParsedModel, parseModel } from '@jasper/project';

export type LoadedModel = {
	model: ParsedModel;
	/** Decoded base colour image of each primitive (null: none). */
	textures: (ImageBitmap | null)[];
};

type Entry =
	| { state: 'loading'; promise: Promise<void> }
	| { state: 'ready'; value: LoadedModel }
	| { state: 'error'; error: string };
const cache = new Map<string, Entry>();

export function sniffModelFormat(bytes: Uint8Array): ModelFormat {
	if (bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) return 'glb';
	for (let i = 0; i < Math.min(bytes.length, 64); i++) {
		const c = bytes[i]!;
		if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0xef || c === 0xbb || c === 0xbf)
			continue;
		return c === 0x7b ? 'gltf' : 'obj';
	}
	return 'obj';
}

/** The loaded model of a URL, or its state. Starts loading on first call; `onChange` runs when it settles. */
export function modelAt(url: string, onChange: () => void): Entry {
	const hit = cache.get(url);
	if (hit) {
		if (hit.state === 'loading') hit.promise.then(onChange, onChange);
		return hit;
	}
	const promise = (async () => {
		try {
			const res = await fetch(url);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const bytes = new Uint8Array(await res.arrayBuffer());
			const model = parseModel(bytes, sniffModelFormat(bytes));
			const textures = await Promise.all(
				model.primitives.map(async (p) => {
					if (!p.material.texture) return null;
					try {
						return await createImageBitmap(
							new Blob([p.material.texture.bytes as BlobPart], { type: p.material.texture.mime }),
						);
					} catch {
						return null;
					}
				}),
			);
			cache.set(url, { state: 'ready', value: { model, textures } });
		} catch (e) {
			cache.set(url, { state: 'error', error: (e as Error).message ?? String(e) });
		}
	})();
	const entry: Entry = { state: 'loading', promise };
	cache.set(url, entry);
	promise.then(onChange, onChange);
	return entry;
}
