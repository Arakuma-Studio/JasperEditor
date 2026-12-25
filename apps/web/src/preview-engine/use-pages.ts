// A number that changes when the engine has captured more web compositions (made in advance, or for an export).
import { useEffect, useState } from 'react';
import { useEngineOrNull } from '../state/engine.tsx';

export function useCapturedPages(): number {
	const [n, set] = useState(0);
	const subscribe = useEngineOrNull()?.subscribe;
	useEffect(
		() =>
			subscribe?.((e) => {
				if (e?.type === 'job.finished' && e.payload.kind === 'mg-prerender') set((x) => x + 1);
			}),
		[subscribe],
	);
	return n;
}
