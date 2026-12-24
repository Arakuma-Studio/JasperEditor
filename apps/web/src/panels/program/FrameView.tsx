// one frame of a sequence rendered with the Program monitor's pipeline: by its preview engine, or where that cannot
// draw it by the browser (buildProgramDoc → SequenceComposition in a Remotion <Thumbnail>): the Trim Monitor's outgoing/incoming frames and the comparison
// view's reference frame. `onlyClipIds` renders just those clips (a Trim Monitor side shows its own clip, as in
// Premiere); `options` lets callers bypass features (e.g. colour grading for a before/after reference).
import {
	DEFAULT_RENDER_OPTIONS,
	type RenderDoc,
	type RenderOptions,
	SequenceComposition,
} from '@jasper/compositions';
import type { ProjectDocument } from '@jasper/project';
import { useSessionState } from '@jasper/session/react';
import { cx } from '@jasper/ui';
import { Thumbnail } from '@remotion/player';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useProgramEngine } from '../../preview-engine/current.ts';
import { buildProgramDoc, playerDurationFrames } from './render-doc.ts';

type FrameViewProps = {
	doc: ProjectDocument;
	sequenceId: string;
	frame: number;
	onlyClipIds?: readonly string[];
	options?: Partial<RenderOptions>;
	label: string;
	testId: string;
};

/** The document with sequence `sequenceId` reduced to `clipIds` (no transitions between them). */
function isolateClips(doc: ProjectDocument, sequenceId: string, clipIds: readonly string[]): ProjectDocument {
	const seq = doc.sequences[sequenceId];
	if (!seq) return doc;
	const keep = new Set(clipIds);
	const clips = Object.fromEntries(Object.entries(seq.clips).filter(([id]) => keep.has(id)));
	return {
		...doc,
		sequences: { ...doc.sequences, [sequenceId]: { ...seq, clips, transitions: {}, links: {}, groups: {} } },
	};
}

/** Widest picture asked of the preview engine: more than a monitor's half on any screen. */
const MAX_WIDTH = 1920;

/** The frame drawn by the Program monitor's engine, which holds the same document. */
function useEngineFrame(props: FrameViewProps) {
	const engine = useProgramEngine();
	const ref = useRef<HTMLCanvasElement>(null);
	const [refused, setRefused] = useState(false);
	const clips = props.onlyClipIds;
	const able = !!engine && !props.options && (!clips || clips.length === 1);
	const same = able && engine.sequenceId === props.sequenceId;
	const clipId = clips?.[0] ?? null;
	const frame = Math.max(0, Math.round(props.frame));
	useEffect(() => {
		if (!same || !engine) return;
		setRefused(false);
		const max = Math.min(MAX_WIDTH, Math.ceil((ref.current?.clientWidth || 640) * devicePixelRatio));
		return engine.view({ frame, clipId, max }, (r) => {
			setRefused('refused' in r);
			const c = ref.current;
			if ('refused' in r || !c) return;
			const { width, height, data } = r.picture;
			c.width = width;
			c.height = height;
			c.getContext('2d')?.putImageData(new ImageData(data, width, height), 0, 0);
		});
	}, [engine, same, frame, clipId]);
	return { ref, drawn: same && !refused };
}

export function FrameView(props: FrameViewProps) {
	const { ref, drawn } = useEngineFrame(props);
	const seq = props.doc.sequences[props.sequenceId];
	if (!seq) return null;
	return (
		<div
			className="relative h-full w-full"
			role="img"
			aria-label={props.label}
			data-testid={props.testId}
			data-frame={props.frame}
			data-drawn={drawn ? 'engine' : 'browser'}
		>
			<canvas ref={ref} className={cx('absolute inset-0 size-full object-contain', !drawn && 'invisible')} />
			{drawn ? null : <BrowserFrame {...props} />}
		</div>
	);
}

function BrowserFrame(props: FrameViewProps) {
	const media = useSessionState((s) => s.media);
	const prev = useRef<RenderDoc | null>(null);
	const source = useMemo(
		() => (props.onlyClipIds ? isolateClips(props.doc, props.sequenceId, props.onlyClipIds) : props.doc),
		[props.doc, props.sequenceId, props.onlyClipIds],
	);
	const seq = source.sequences[props.sequenceId];
	const renderDoc = useMemo(() => {
		if (!seq) return null;
		const d = buildProgramDoc({ doc: source, sequenceId: props.sequenceId, media }, prev.current);
		prev.current = d;
		return d;
	}, [source, seq, props.sequenceId, media]);
	const options = useMemo<RenderOptions>(
		() => ({ ...DEFAULT_RENDER_OPTIONS, isPreview: true, ...(props.options ?? {}) }),
		[props.options],
	);
	if (!seq || !renderDoc) return null;
	const duration = Math.max(1, playerDurationFrames(props.doc, props.sequenceId));
	const fps = seq.settings.frameRate.num / seq.settings.frameRate.den;
	return (
		<Thumbnail
			component={SequenceComposition}
			inputProps={{ doc: renderDoc, options }}
			durationInFrames={duration}
			fps={fps}
			compositionWidth={seq.settings.width}
			compositionHeight={seq.settings.height}
			frameToDisplay={Math.max(0, Math.min(duration - 1, Math.round(props.frame)))}
			style={{ width: '100%', height: '100%' }}
		/>
	);
}
