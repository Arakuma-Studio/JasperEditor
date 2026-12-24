// Shows a drag as it happens: the frame under the playhead goes to the preview engine from the session itself, and the
// monitor keeps the document from before, for a document of thousands of clips takes longer than a frame of the screen.
import { type RenderDoc, stabilizeRenderDoc } from '@jasper/compositions';
import type { PreviewEngine } from '@jasper/preview';
import type { ProjectDocument } from '@jasper/project';
import type { EditorSession } from '@jasper/session';
import { useSessionState } from '@jasper/session/react';
import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { useStore } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';

/** `held`: the engine draws the gesture under way, from `doc`: the frame on screen and nothing else. */
export type GesturePicture = StoreApi<{ held: boolean; doc: RenderDoc | null }>;

const NONE = { held: false, doc: null };
export const createGesturePicture = (): GesturePicture => createStore(() => NONE);

/** Draws `children` with the document of the picture on screen: the gesture's, else `doc`. */
export function WithGestureDoc(props: {
	of: GesturePicture;
	doc: RenderDoc;
	children(doc: RenderDoc): ReactNode;
}) {
	return props.children(useStore(props.of, (s) => s.doc) ?? props.doc);
}

/** `build`: the snapshot of one frame of a document; null = the monitor shows something else. */
export function useGesturePictures(
	session: EditorSession,
	engine: PreviewEngine | null,
	shown: GesturePicture,
	build: ((doc: ProjectDocument, frame: number) => RenderDoc) | null,
): void {
	const live = useRef(build);
	live.current = build;
	const active = useSessionState((s) => !!s.gesture);
	useEffect(() => {
		if (!active || !engine) return;
		let last: RenderDoc | null = null;
		let due = 0;
		let refused = false;
		const send = () => {
			due = 0;
			const { transient } = session.store.getState();
			const { frame, playing } = session.transport.getState();
			if (refused || playing || !live.current || engine.refusedAt(frame)) {
				shown.setState(NONE);
				return;
			}
			if (transient) {
				last = stabilizeRenderDoc(last, live.current(transient, frame));
				engine.setGesture(frame, last);
			}
			shown.setState({ held: true, doc: last });
		};
		const wake = () => {
			due ||= requestAnimationFrame(send);
		};
		engine.gestureRefused = () => {
			refused = true;
			wake();
		};
		send();
		const offs = [session.store.subscribe(wake), session.transport.subscribe(wake)];
		return () => {
			engine.gestureRefused = null;
			cancelAnimationFrame(due);
			for (const off of offs) off();
		};
	}, [active, engine, session, shown]);
	// (after the effect that sends the document it ended in)
	useLayoutEffect(() => {
		if (active) return;
		engine?.setGesture(0, null);
		shown.setState(NONE);
	}, [active, engine, shown]);
}
