// Has the engine make scrubbing copies of the project's videos while the user does nothing: one after another, those of
// the open sequence first.
import type { EditorSession } from '@jasper/session';
import { useStoreSelector } from '@jasper/session/react';
import { useEffect } from 'react';
import { mediaKeyOf } from '../import/assets.ts';
import { useEngine } from '../state/engine.tsx';
import { previewEngineSetting, scrubCopiesSetting } from './settings.ts';

const LOOK_MS = 4000;
/** Time without a key, a click or the wheel after which the user counts as away. */
const REST_MS = 5000;

function videoKeys(session: EditorSession): string[] {
	const doc = session.getCommitted();
	const id = session.getState().activeSequenceId;
	const first = new Set<string>();
	for (const c of Object.values((id && doc.sequences[id]?.clips) || {}))
		if ('mediaId' in c && typeof c.mediaId === 'string') first.add(c.mediaId);
	const all = Object.values(doc.media).filter((m) => m.kind === 'video');
	all.sort((a, b) => Number(first.has(b.id)) - Number(first.has(a.id)));
	return [...new Set(all.map((m) => mediaKeyOf(m)).filter((k): k is string => !!k))];
}

export function useScrubCopies(session: EditorSession): void {
	const engine = useEngine();
	const connected = engine.status === 'connected';
	const { client } = engine;
	const wanted = useStoreSelector(scrubCopiesSetting, (s) => s.enabled);
	const drawn = useStoreSelector(previewEngineSetting, (s) => s.enabled);
	useEffect(() => {
		if (!connected || !wanted || !drawn) return;
		let input = performance.now();
		let asking = false;
		/** The media there was nothing left to do for. */
		let settled: unknown = null;
		const touched = () => {
			input = performance.now();
		};
		const events = ['pointerdown', 'keydown', 'wheel'] as const;
		for (const e of events) window.addEventListener(e, touched, { capture: true, passive: true });
		const timer = setInterval(() => {
			const { media } = session.getCommitted();
			if (asking || settled === media || session.transport.getState().playing) return;
			if (performance.now() - input < REST_MS) return;
			const keys = videoKeys(session);
			if (!keys.length) return;
			asking = true;
			client
				.scrubNext(keys)
				.then((r) => {
					if (r.state !== 'working') settled = media;
				})
				// An engine that cannot is asked again when the media change.
				.catch(() => {
					settled = media;
				})
				.finally(() => {
					asking = false;
				});
		}, LOOK_MS);
		return () => {
			clearInterval(timer);
			for (const e of events) window.removeEventListener(e, touched, { capture: true });
		};
	}, [session, client, connected, wanted, drawn]);
}
