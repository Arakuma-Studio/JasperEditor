// Shows a drag as it happens: the frame under the playhead goes to the preview engine from the session itself, for the
// whole document reaches the monitor only a few times a second while a gesture lasts.
import { type RenderDoc, stabilizeRenderDoc } from '@jasper/compositions';
import type { PreviewEngine } from '@jasper/preview';
import type { ProjectDocument } from '@jasper/project';
import type { EditorSession } from '@jasper/session';
import { useSessionState } from '@jasper/session/react';
import { useEffect, useLayoutEffect, useRef } from 'react';

/** `build`: the snapshot of one frame of a document; null = the monitor shows something else. */
export function useGesturePictures(
	session: EditorSession,
	engine: PreviewEngine | null,
	build: ((doc: ProjectDocument, frame: number) => RenderDoc) | null,
): void {
	const live = useRef(build);
	live.current = build;
	const active = useSessionState((s) => !!s.gesture);
	useEffect(() => {
		if (!active || !engine) return;
		let last: RenderDoc | null = null;
		let due = 0;
		const send = () => {
			due = 0;
			const { transient } = session.store.getState();
			const { frame, playing } = session.transport.getState();
			if (!transient || playing || !live.current || engine.refusedAt(frame)) return;
			last = stabilizeRenderDoc(last, live.current(transient, frame));
			engine.setGesture(frame, last);
		};
		const wake = () => {
			due ||= requestAnimationFrame(send);
		};
		wake();
		const offs = [session.store.subscribe(wake), session.transport.subscribe(wake)];
		return () => {
			cancelAnimationFrame(due);
			for (const off of offs) off();
		};
	}, [active, engine, session]);
	// (after the effect that sends the document it ended in)
	useLayoutEffect(() => {
		if (!active) engine?.setGesture(0, null);
	}, [active, engine]);
}
