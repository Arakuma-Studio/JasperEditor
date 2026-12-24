// Which frames and ranges of a sequence are worth comparing or timing (scripts/perf/x100). Reads a plain project
// document, so a user's project needs no hand-written list: every layer kind, effect and transition the sequence uses is
// a feature, seen at several phases of its clip (first frame, early, middle, late, last), and `pickFrames` covers all of
// them with a bounded number of frames. Deterministic: the same document gives the same frames.

type Anim = { keyframes?: unknown[] };
type DocEffect = { effectId: string; enabled?: boolean; params?: Record<string, Anim> };
export type DocClip = {
	id: string;
	trackId: string;
	kind: string;
	start: number;
	duration: number;
	enabled?: boolean;
	speed?: { rate?: number; reverse?: boolean };
	blendMode?: string;
	opacity?: Anim;
	transform?: Record<string, Anim>;
	frameHold?: unknown;
	effects?: DocEffect[];
};
type DocTransition = {
	trackId: string;
	effectId: string;
	outgoingClipId?: string | null;
	incomingClipId?: string | null;
	duration: number;
	alignment?: string;
};
export type DocSequence = {
	id: string;
	settings: { width: number; height: number; frameRate: { num: number; den: number } };
	videoTracks: { id: string; output?: boolean }[];
	clips: Record<string, DocClip>;
	transitions?: Record<string, DocTransition>;
};
export type Doc = { projectId: string; sequences: Record<string, DocSequence> };

/** One feature on the timeline over `[start, end)`. */
export type Span = { key: string; start: number; end: number };
export type PickedFrame = { frame: number; features: string[] };

const PHASES = ['first', 'early', 'middle', 'late', 'last'] as const;

/** Frame of `span` at each phase (a one-frame span has one). */
function phaseFrames(s: Span): { phase: string; frame: number }[] {
	const n = s.end - s.start;
	if (n <= 1) return [{ phase: 'first', frame: s.start }];
	const at = [0, Math.floor(n * 0.15), Math.floor(n / 2), Math.floor(n * 0.85), n - 1];
	return PHASES.map((phase, i) => ({ phase, frame: s.start + at[i]! }));
}

const animated = (o: Record<string, Anim> | undefined) =>
	Object.values(o ?? {}).some((p) => (p?.keyframes?.length ?? 0) > 0);

/** Picture length: the end of the last clip on a video track. */
export function sequenceFrames(seq: DocSequence): number {
	const video = new Set(seq.videoTracks.map((t) => t.id));
	let end = 0;
	for (const c of Object.values(seq.clips))
		if (video.has(c.trackId)) end = Math.max(end, c.start + c.duration);
	return end;
}

/** Picture features of a sequence. */
export function featureSpans(seq: DocSequence): Span[] {
	const shown = new Set(seq.videoTracks.filter((t) => t.output !== false).map((t) => t.id));
	const out: Span[] = [];
	const visible = Object.values(seq.clips).filter((c) => shown.has(c.trackId) && c.enabled !== false);
	for (const c of visible) {
		const add = (key: string) => out.push({ key, start: c.start, end: c.start + c.duration });
		add(`layer:${c.kind}`);
		if (animated(c.transform)) add(`motion@${c.kind}`);
		if ((c.opacity?.keyframes?.length ?? 0) > 0) add(`fade@${c.kind}`);
		if (c.speed && (c.speed.rate !== 1 || c.speed.reverse) && c.speed.rate !== undefined)
			add(`speed@${c.kind}`);
		if (c.frameHold) add(`hold@${c.kind}`);
		if (c.blendMode && c.blendMode !== 'normal') add(`blend:${c.blendMode}`);
		const on = (c.effects ?? []).filter((e) => e.enabled !== false);
		for (const id of new Set(on.map((e) => e.effectId))) add(`effect:${id}@${c.kind}`);
		if (on.length > 1) add(`stack:${[...new Set(on.map((e) => e.effectId))].join('+')}@${c.kind}`);
	}
	for (const t of Object.values(seq.transitions ?? {})) {
		if (!shown.has(t.trackId)) continue;
		const inc = t.incomingClipId ? seq.clips[t.incomingClipId] : undefined;
		const outg = t.outgoingClipId ? seq.clips[t.outgoingClipId] : undefined;
		const cut = inc ? inc.start : outg ? outg.start + outg.duration : null;
		if (cut === null) continue;
		const before =
			t.alignment === 'start-at-cut'
				? 0
				: t.alignment === 'end-at-cut'
					? t.duration
					: Math.floor(t.duration / 2);
		out.push({
			key: `transition:${t.effectId}:${t.alignment}`,
			start: cut - before,
			end: cut - before + t.duration,
		});
	}
	return out;
}

/**
 * At most `max` frames covering as many (feature, phase) pairs of the sequence as fit, then further instances of each; ties go to the frame farthest from those already picked, so the picks spread over the sequence.
 */
export function pickFrames(seq: DocSequence, max = 60): PickedFrame[] {
	const total = sequenceFrames(seq);
	const spans = featureSpans(seq).sort((a, b) => a.start - b.start);
	const candidates = new Map<number, Set<string>>();
	for (const s of spans)
		for (const { phase, frame } of phaseFrames(s))
			if (frame >= 0 && frame < total) {
				const set = candidates.get(frame) ?? new Set<string>();
				set.add(`${s.key}|${phase}`);
				candidates.set(frame, set);
			}
	const covered = new Map<string, number>();
	const picked = new Set<number>();
	const frames = [...candidates.keys()].sort((a, b) => a - b);
	while (picked.size < Math.min(max, frames.length)) {
		let best = -1;
		let bestScore = 0;
		let bestGap = -1;
		for (const f of frames) {
			if (picked.has(f)) continue;
			let score = 0;
			// Every (feature, phase) counts once, then fast less; a combination of effects less than the effects themselves.
			for (const k of candidates.get(f)!)
				score += (k.startsWith('stack:') ? 0.25 : 1) / (1 + (covered.get(k) ?? 0)) ** 4;
			if (score < bestScore - 1e-9) continue;
			let gap = Number.POSITIVE_INFINITY;
			for (const p of picked) gap = Math.min(gap, Math.abs(p - f));
			if (score > bestScore + 1e-9 || gap > bestGap) {
				best = f;
				bestScore = score;
				bestGap = gap;
			}
		}
		if (best < 0) break;
		picked.add(best);
		for (const k of candidates.get(best)!) covered.set(k, (covered.get(k) ?? 0) + 1);
	}
	return [...picked]
		.sort((a, b) => a - b)
		.map((frame) => ({
			frame,
			features: [...new Set(spans.filter((s) => s.start <= frame && frame < s.end).map((s) => s.key))].sort(),
		}));
}

export type PickedRange = { name: string; start: number; end: number; why: string };

/**
 * What each benchmark range looks for: how much of the range (0…1 each) shows spans matching `want` — or, with `count`,
 * how many of them it has — less `avoid`.
 */
const RANGE_KINDS: { name: string; want: RegExp[]; avoid: RegExp[]; count?: true }[] = [
	{
		name: 'cuts-subtitles',
		want: [/^layer:video$/, /^layer:text$/],
		avoid: [/^layer:(?!video|text)/, /^transition:/, /ultra-key|damage|blur/],
	},
	{
		name: 'busy-adjustments',
		count: true,
		want: [/^layer:adjustment$/, /^transition:/],
		avoid: [/^layer:composition$/, /ultra-key|damage/],
	},
	{ name: 'composition-card', want: [/^layer:composition$/], avoid: [/ultra-key|damage/] },
	{ name: 'stills', want: [/^layer:still$/, /@still$/], avoid: [/^layer:composition$/] },
	{ name: 'ultra-key', want: [/ultra-key/], avoid: [/^layer:composition$/, /damage/] },
	{ name: 'damage', want: [/damage/], avoid: [/^layer:composition$/, /ultra-key/] },
];

/** One range of `frames` frames per kind the sequence has: the start where the wanted spans cover the most. */
export function pickRanges(seq: DocSequence, frames: number): PickedRange[] {
	const total = sequenceFrames(seq);
	const len = Math.min(frames, total);
	const spans = featureSpans(seq);
	const starts = [...new Set([0, ...spans.map((s) => s.start)])]
		.map((s) => Math.max(0, Math.min(total - len, s)))
		.sort((a, b) => a - b);
	const out: PickedRange[] = [];
	for (const kind of RANGE_KINDS) {
		const want = kind.want.map((re) => spans.filter((s) => re.test(s.key)));
		if (want.every((w) => w.length === 0)) continue;
		const avoid = spans.filter((s) => kind.avoid.some((re) => re.test(s.key)));
		const covered = (list: Span[], a: number) => {
			let n = 0;
			for (const s of list) n += Math.max(0, Math.min(s.end, a + len) - Math.max(s.start, a));
			return n / len;
		};
		const within = (list: Span[], a: number) => list.filter((s) => s.start >= a && s.end <= a + len).length;
		let best = { start: 0, score: Number.NEGATIVE_INFINITY };
		for (const start of new Set(starts)) {
			const score =
				want.reduce((sum, w) => sum + (kind.count ? within(w, start) : covered(w, start)), 0) -
				4 * covered(avoid, start);
			if (score > best.score + 1e-9) best = { start, score };
		}
		const end = best.start + len;
		const counts = new Map<string, number>();
		for (const s of spans)
			if (s.start < end && s.end > best.start && !s.key.startsWith('stack:'))
				counts.set(s.key, (counts.get(s.key) ?? 0) + 1);
		out.push({
			name: kind.name,
			start: best.start,
			end,
			why: [...counts]
				.map(([k, n]) => `${n}× ${k}`)
				.sort()
				.join(', '),
		});
	}
	return out;
}
