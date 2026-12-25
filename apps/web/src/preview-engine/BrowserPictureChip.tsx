// Says when the browser's own layers draw the frame, and why: they are slower than the preview engine.
import type { TransportStore } from '@jasper/session';
import { useCallback, useSyncExternalStore } from 'react';
import type { EnginePicture } from './use-engine.tsx';

export function BrowserPictureChip({
	picture,
	transport,
}: {
	picture: EnginePicture;
	transport: TransportStore;
}) {
	const reason = useSyncExternalStore(
		useCallback((l: () => void) => transport.subscribe(l), [transport]),
		() => picture.engine?.refusedAt(transport.getState().frame)?.reason ?? null,
	);
	if (!reason) return null;
	return (
		<span
			className="absolute right-2 bottom-2 max-w-[60%] truncate rounded-pr-control bg-pr-raised px-1.5 text-pr-small text-pr-muted"
			title={reason}
			data-testid="program-browser-picture"
		>
			Drawn by the browser
		</span>
	);
}
