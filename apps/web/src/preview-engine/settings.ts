// Whether the monitors draw with the preview engine: on this device, not in the document.
import { createStore } from 'zustand/vanilla';

const KEY = 'jasper.preview-engine.v1';

function load(): boolean {
	try {
		return globalThis.localStorage?.getItem(KEY) !== 'off';
	} catch {
		return true;
	}
}

export const previewEngineSetting = createStore<{ enabled: boolean }>(() => ({ enabled: load() }));
previewEngineSetting.subscribe((s) => {
	try {
		globalThis.localStorage?.setItem(KEY, s.enabled ? 'on' : 'off');
	} catch {
		// storage unavailable: the choice lasts until the page is closed
	}
});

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
