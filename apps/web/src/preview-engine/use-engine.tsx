// The preview engine of a monitor: its life, the document it draws and what it leaves to the browser's layers.
import { displayLutOf, type RenderDoc } from '@jasper/compositions';
import { PreviewEngine, type PreviewState, type Refused, videoFactsOf } from '@jasper/preview';
import type { MediaAsset } from '@jasper/project';
import type { MediaRuntime } from '@jasper/session';
import { useStoreSelector } from '@jasper/session/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { showsProgram } from './current.ts';
import type { EngineFollower } from './follower.ts';
import { previewEnginePossible, previewEngineSetting } from './settings.ts';
import { useCapturedPages } from './use-pages.ts';

const open = (cache?: number) =>
	new PreviewEngine({
		...(cache ? { cache } : {}),
		worker: () => new Worker(new URL('@jasper/preview/worker', import.meta.url), { type: 'module' }),
		origin: window.location.origin,
		log: (m) => console.warn(`[preview] ${m}`),
	});

const NOTHING: readonly Refused[] = [];
const none = () => () => undefined;

export type EnginePicture = {
	engine: PreviewEngine | null;
	state: PreviewState | null;
	/** Frames the engine draws: the browser's layers there are not needed. */
	drawn: readonly { start: number; end: number }[];
};

type Input = {
	doc: RenderDoc | null;
	media: Readonly<Record<string, MediaAsset>>;
	runtime: Readonly<Record<string, MediaRuntime>>;
	scale: number;
	proxies: boolean;
	/** Clips the browser has to draw, with the reason. */
	held?: Record<string, string>;
	left?: Refused[];
	/** The font catalogue: another object = files may have changed. */
	fonts: unknown;
	follower: EngineFollower;
	/** Not the Program monitor's: bytes of decoded frames to keep. */
	aside?: number;
};

export function usePreviewEngine(input: Input): EnginePicture {
	const { doc, media, runtime, scale, proxies, held, left, fonts, follower, aside } = input;
	const enabled = useStoreSelector(previewEngineSetting, (s) => s.enabled) && previewEnginePossible();
	const [engine, setEngine] = useState<PreviewEngine | null>(null);
	const wanted = enabled && !!doc;
	useEffect(() => {
		if (!wanted) return;
		const e = open(aside);
		setEngine(e);
		follower.connect(e);
		const leave = aside ? null : showsProgram(e);
		return () => {
			leave?.();
			follower.connect(null);
			setEngine(null);
			e.dispose();
		};
	}, [wanted, follower, aside]);
	const facts = useMemo(
		() =>
			Object.fromEntries(
				Object.values(media).flatMap((a) => {
					const f = videoFactsOf(a);
					return f ? [[a.id, f]] : [];
				}),
			),
		[media],
	);
	const kept = useRef<Record<string, string>>({});
	const copies = useMemo(() => {
		const next: Record<string, string> = {};
		for (const [id, m] of Object.entries(runtime)) if (m.scrubUrl) next[id] = m.scrubUrl;
		const same = Object.keys(next).length === Object.keys(kept.current).length;
		// The runtime of media changes often, the copies rarely: the same object then.
		if (!same || Object.entries(next).some(([id, url]) => kept.current[id] !== url)) kept.current = next;
		return kept.current;
	}, [runtime]);
	const pages = useCapturedPages();
	const working = doc?.settings.color;
	const display = useMemo(() => displayLutOf(working), [working]);
	useLayoutEffect(() => {
		if (engine && doc)
			engine.setDoc({ doc, facts, copies, pages, held, left, view: { scale, proxies, display } });
	}, [engine, doc, facts, copies, pages, held, left, scale, proxies, display]);
	const state = useSyncExternalStore(engine?.subscribe ?? none, () => engine?.getState() ?? null);
	const known = useRef(fonts);
	useEffect(() => {
		if (known.current !== fonts) engine?.fontsChanged();
		known.current = fonts;
	}, [engine, fonts]);
	const failed = !wanted || state?.status === 'failed';
	const refused = state?.refused ?? NOTHING;
	const drawn = useMemo(() => {
		if (failed) return [];
		// Everything but the refused stretches.
		const out: { start: number; end: number }[] = [];
		let at = Number.MIN_SAFE_INTEGER / 2;
		for (const r of refused) {
			if (r.start > at) out.push({ start: at, end: r.start });
			at = Math.max(at, r.end);
		}
		out.push({ start: at, end: Number.MAX_SAFE_INTEGER / 2 });
		return out;
	}, [failed, refused]);
	return { engine, state: failed ? null : state, drawn };
}

/** The engine's canvas, over the browser's layers and as large as the frame. */
export function EngineCanvas({
	state,
	width,
	height,
	testId = 'program-engine',
}: {
	state: PreviewState;
	width: number;
	height: number;
	testId?: string;
}) {
	const host = useRef<HTMLDivElement>(null);
	const { canvas } = state;
	useLayoutEffect(() => {
		canvas.style.cssText = 'display:block;width:100%;height:100%';
		canvas.dataset.previewEngine = '';
		host.current?.replaceChildren(canvas);
	}, [canvas]);
	return (
		<div
			ref={host}
			className="pointer-events-none absolute top-0 left-0"
			style={{ width, height }}
			data-testid={testId}
		/>
	);
}
