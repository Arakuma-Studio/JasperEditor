// Whether the monitors draw with the preview engine: on this device, not in the document.
import { createStore } from 'zustand/vanilla';

const KEY = 'jasper.preview-engine.v1';
const SCRUB_KEY = 'jasper.scrub-copies.v1';

function load(key: string): boolean {
	try {
		return globalThis.localStorage?.getItem(key) !== 'off';
	} catch {
		return true;
	}
}

function setting(key: string) {
	const store = createStore<{ enabled: boolean }>(() => ({ enabled: load(key) }));
	store.subscribe((s) => {
		try {
			globalThis.localStorage?.setItem(key, s.enabled ? 'on' : 'off');
		} catch {
			// storage unavailable: the choice lasts until the page is closed
		}
	});
	return store;
}

export const previewEngineSetting = setting(KEY);
/** Have scrubbing copies made of the project's videos while nothing else goes on. */
export const scrubCopiesSetting = setting(SCRUB_KEY);

/** WebGL2 in a worker and WebCodecs: without them the browser's own layers draw everything. */
export function previewEnginePossible(): boolean {
	return (
		typeof Worker !== 'undefined' &&
		typeof VideoDecoder !== 'undefined' &&
		typeof OffscreenCanvas !== 'undefined' &&
		typeof HTMLCanvasElement !== 'undefined' &&
		'transferControlToOffscreen' in HTMLCanvasElement.prototype
	);
}
