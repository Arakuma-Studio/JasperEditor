// A number that changes when the engine has captured more web compositions (made in advance, or for an export).
import { useState } from 'react';
import { useEngineEvents } from '../state/engine.tsx';

export function useCapturedPages(): number {
	const [n, set] = useState(0);
	useEngineEvents(
		(e) => {
			if (e.type === 'job.finished' && e.payload.kind === 'mg-prerender') set((x) => x + 1);
		},
		['job.finished'],
	);
	return n;
}
