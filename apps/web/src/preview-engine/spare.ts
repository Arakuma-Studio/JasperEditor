// Preview engines of the page. Starting one takes a worker, its code and a graphics context: the Program monitor's is
// started with the route, while the project is still being read.
import { PreviewEngine } from '@jasper/preview';
import { previewEnginePossible, previewEngineSetting } from './settings.ts';

let spare: PreviewEngine | null = null;

/** `cache`: bytes of decoded frames to keep; without it, the one started ahead when there is one. */
export function openEngine(cache?: number): PreviewEngine {
	if (spare && !cache) {
		const e = spare;
		spare = null;
		return e;
	}
	return new PreviewEngine({
		...(cache ? { cache } : {}),
		worker: () => new Worker(new URL('@jasper/preview/worker', import.meta.url), { type: 'module' }),
		origin: window.location.origin,
		log: (m) => console.warn(`[preview] ${m}`),
	});
}

/** Starts the engine a monitor will ask for soon; the result closes it when none did. */
export function startSpare(): () => void {
	if (!spare && previewEnginePossible() && previewEngineSetting.getState().enabled) spare = openEngine();
	return () => {
		spare?.dispose();
		spare = null;
	};
}
