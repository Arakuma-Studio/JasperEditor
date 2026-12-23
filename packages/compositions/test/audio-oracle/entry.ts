// Browser side of audio-preview-oracle.test.ts: renders the preview mix graph (MixGraph with the real AudioWorklet
// effect slots, meters and limiter) in an OfflineAudioContext, with each clip's source scheduled the way AudioLayer
// schedules it (early by `graph.clipLead(clip)`), and returns the Mix samples.
import type { Rational, RenderAudioClip, RenderAudioMix } from '@jasper/project';
import { installAudioFxPreview } from '../../src/audio/fx-inserts.ts';
import {
	clipLevelAt,
	graphAppliesLevels,
	MixGraph,
	mixWorkletReady,
	setMixWorkletUrl,
} from '../../src/audio/graph.ts';

type Spec = {
	workletUrl: string;
	mix: RenderAudioMix;
	/** A mix the graph is built with first (an edit then arrives as a new mix of the same topology). */
	before?: RenderAudioMix;
	/** `volume`: what Remotion's per-clip gain applies (AudioLayer's volume callback; static clips here). */
	clips: { clip: RenderAudioClip; data: number[][]; s0: number; volume: number }[];
	fps: Rational;
	length: number;
};

async function render(spec: Spec): Promise<{ channels: number[][]; latency: number }> {
	setMixWorkletUrl(spec.workletUrl);
	installAudioFxPreview();
	const sr = spec.mix.sampleRate;
	const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: spec.length, sampleRate: sr });
	const graph = new MixGraph(ctx as unknown as AudioContext, ctx.destination);
	if (!(await mixWorkletReady(ctx))) throw new Error('the mix worklet did not load');
	const clips = spec.clips.map((c) => c.clip);
	const first = spec.before ?? spec.mix;
	graph.update(first, clips, 0, spec.fps);
	const inputs = spec.clips.map((c) => graph.clipInput(c.clip));
	graph.update(first, clips, 0, spec.fps);
	// Slots register node-construction callbacks on this Promise before this await resumes.
	await mixWorkletReady(ctx);
	graph.update(spec.mix, clips, 0, spec.fps);
	// slots added by this update create their worklet nodes a microtask later
	await mixWorkletReady(ctx);
	spec.clips.forEach((c, i) => {
		const buf = ctx.createBuffer(c.data.length, c.data[0]!.length, sr);
		for (const [k, ch] of c.data.entries()) buf.copyToChannel(Float32Array.from(ch), k);
		const src = ctx.createBufferSource();
		src.buffer = buf;
		const remotionGain = ctx.createGain();
		remotionGain.gain.value = c.volume;
		src.connect(remotionGain).connect(inputs[i]!);
		// AudioLayer: the source starts `clipLead` early (past start times trim the offset, as `compensate` does)
		const lead = graph.clipLead(c.clip);
		const when = c.s0 / sr - lead;
		if (when >= 0) src.start(when);
		else src.start(0, -when);
	});
	const out = await ctx.startRendering();
	const latency = Math.round(graph.latency * sr);
	graph.dispose();
	return {
		channels: [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))],
		latency,
	};
}

(window as unknown as { __mix: unknown }).__mix = { render };

type TransportSpec = Omit<Spec, 'before'> & {
	/** Sample (a multiple of 128) where the transport event happens. */
	at: number;
	/** `flush`: the sources stop there and the graph flushes (a seek); `none`: they only stop; `live`: playing, the
	 * graph gets `next` there (an edit during playback). */
	action: 'flush' | 'none' | 'live';
	next?: RenderAudioMix;
};

/**
 * Sound design Phase 0 close-out: the graph at a transport event, rendered offline with the context suspended at
 * `at` (the event happens on a render-quantum boundary, like a main-thread change between two quanta).
 */
async function transport(spec: TransportSpec): Promise<{
	channels: number[][];
	readAhead: { before: number; after: number; paused: number };
}> {
	setMixWorkletUrl(spec.workletUrl);
	installAudioFxPreview();
	const sr = spec.mix.sampleRate;
	const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: spec.length, sampleRate: sr });
	const graph = new MixGraph(ctx as unknown as AudioContext, ctx.destination);
	if (!(await mixWorkletReady(ctx))) throw new Error('the mix worklet did not load');
	const clips = spec.clips.map((c) => c.clip);
	graph.update(spec.mix, clips, 0, spec.fps);
	const inputs = spec.clips.map((c) => graph.clipInput(c.clip));
	graph.update(spec.mix, clips, 0, spec.fps);
	await mixWorkletReady(ctx);
	if (spec.action === 'live') graph.setPlaying(true);
	const before = graph.latency * sr;
	spec.clips.forEach((c, i) => {
		const buf = ctx.createBuffer(c.data.length, c.data[0]!.length, sr);
		for (const [k, ch] of c.data.entries()) buf.copyToChannel(Float32Array.from(ch), k);
		const src = ctx.createBufferSource();
		src.buffer = buf;
		const remotionGain = ctx.createGain();
		remotionGain.gain.value = c.volume;
		src.connect(remotionGain).connect(inputs[i]!);
		const when = c.s0 / sr - graph.clipLead(c.clip);
		if (when >= 0) src.start(when);
		else src.start(0, -when);
		if (spec.action !== 'live') src.stop(spec.at / sr);
	});
	let after = 0;
	void ctx.suspend(spec.at / sr).then(async () => {
		if (spec.action === 'flush') graph.flush();
		if (spec.action === 'live' && spec.next) {
			const t = (spec.at / sr) * 705_600_000;
			graph.update(spec.next, clips, t, spec.fps);
			// slots added by the update create their worklet nodes a microtask later
			await mixWorkletReady(ctx);
		}
		after = graph.latency * sr;
		await ctx.resume();
	});
	const out = await ctx.startRendering();
	graph.setPlaying(false);
	const paused = graph.latency * sr;
	graph.dispose();
	return {
		channels: [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))],
		readAhead: { before, after, paused },
	};
}

(window as unknown as { __mix: Record<string, unknown> }).__mix.transport = transport;

/**
 * Worklet processors run per quantum before and after `times` flushes of the graph (a seek or a stall each).
 * `workletUrl` is the mix worklet with a `processor-count` node, whose output is that number.
 */
async function flushes(
	spec: Pick<Spec, 'workletUrl' | 'mix' | 'fps' | 'length'> & { at: number; times: number },
): Promise<{ before: number; after: number }> {
	setMixWorkletUrl(spec.workletUrl);
	const sr = spec.mix.sampleRate;
	const ctx = new OfflineAudioContext({ numberOfChannels: 1, length: spec.length, sampleRate: sr });
	const mute = ctx.createGain();
	mute.gain.value = 0;
	mute.connect(ctx.destination);
	const graph = new MixGraph(ctx as unknown as AudioContext, mute);
	if (!(await mixWorkletReady(ctx))) throw new Error('the mix worklet did not load');
	new AudioWorkletNode(ctx, 'processor-count').connect(ctx.destination);
	graph.update(spec.mix, [], 0, spec.fps);
	void ctx.suspend(spec.at / sr).then(async () => {
		for (let i = 0; i < spec.times; i++) graph.flush();
		await ctx.resume();
	});
	// an offline context takes in the nodes' messages while it is suspended
	void ctx.suspend((spec.at + 1280) / sr).then(() => ctx.resume());
	const out = (await ctx.startRendering()).getChannelData(0);
	graph.dispose();
	return { before: out[spec.at - 1]!, after: out[spec.length - 1]! };
}

(window as unknown as { __mix: Record<string, unknown> }).__mix.flushes = flushes;

type PlayedSpec = Spec & {
	/** Sequence frames per second as a number (frame boundaries of the simulated picture clock). */
	fpsValue: number;
};

/**
 * Sound design Phase 4 verification: the graph as it runs while PLAYING — the picture clock advances one frame at a
 * time and every frame does what the player does: `graph.update(mix, clips, frameTime)` (SequenceComposition's effect)
 * and Remotion's per-clip gain set to the clip's volume callback for that frame (AudioLayer: `gain.value = volume(f)`,
 * a step per frame, read `graphLatency` ahead). Rendered offline with the context suspended at each frame boundary
 * (rounded to the 128-sample render quantum, like a main-thread change between two quanta).
 */
async function played(spec: PlayedSpec): Promise<{ channels: number[][]; latency: number }> {
	setMixWorkletUrl(spec.workletUrl);
	installAudioFxPreview();
	const sr = spec.mix.sampleRate;
	const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: spec.length, sampleRate: sr });
	const graph = new MixGraph(ctx as unknown as AudioContext, ctx.destination);
	if (!(await mixWorkletReady(ctx))) throw new Error('the mix worklet did not load');
	const clips = spec.clips.map((c) => c.clip);
	graph.update(spec.mix, clips, 0, spec.fps);
	const inputs = spec.clips.map((c) => graph.clipInput(c.clip));
	graph.update(spec.mix, clips, 0, spec.fps);
	await mixWorkletReady(ctx);
	// Remotion's anchor (context time 0 = sequence time 0). Attached while the context is suspended, the graph primes a
	// start (moves the anchor later by its wait); this harness plays from its own clock, as an unprimed run, so the anchor
	// is put back (the wait's silence at the output ends long before the first clip, at 0.1 s).
	const sync = { anchor: { value: 0 }, subscribe: () => () => {} };
	graph.attachSync(sync);
	sync.anchor.value = 0;
	graph.setPlaying(true);
	graph.update(spec.mix, clips, 0, spec.fps);
	await mixWorkletReady(ctx);
	const F = 705_600_000 / spec.fpsValue;
	const gains: GainNode[] = [];
	const levelAt = (i: number, frame: number) => {
		// Remotion's callback for picture frame `frame`: the clip's level `graphLatency` ahead (AudioLayer's leadFrames)
		const c = spec.clips[i]!.clip;
		if (graphAppliesLevels(c)) return 1;
		return clipLevelAt(c, frame - c.start + graph.latency * spec.fpsValue, spec.fps);
	};
	spec.clips.forEach((c, i) => {
		const buf = ctx.createBuffer(c.data.length, c.data[0]!.length, sr);
		for (const [k, ch] of c.data.entries()) buf.copyToChannel(Float32Array.from(ch), k);
		const src = ctx.createBufferSource();
		src.buffer = buf;
		const remotionGain = ctx.createGain();
		remotionGain.gain.value = levelAt(i, 0);
		gains.push(remotionGain);
		src.connect(remotionGain).connect(inputs[i]!);
		const lead = graph.clipLead(c.clip);
		const when = c.s0 / sr - lead;
		if (when >= 0) src.start(when);
		else src.start(0, -when);
	});
	const frames = Math.floor((spec.length / sr) * spec.fpsValue);
	for (let k = 1; k < frames; k++) {
		const at = Math.round((k * sr) / spec.fpsValue / 128) * 128;
		if (at <= 0 || at >= spec.length) continue;
		void ctx.suspend(at / sr).then(async () => {
			graph.update(spec.mix, clips, k * F, spec.fps, { compositionFlicks: k * F, rate: 1 });
			for (const [i, g] of gains.entries()) g.gain.value = levelAt(i, k);
			await ctx.resume();
		});
	}
	const out = await ctx.startRendering();
	graph.setPlaying(false);
	const latency = Math.round(graph.latency * sr);
	graph.dispose();
	return {
		channels: [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))],
		latency,
	};
}

(window as unknown as { __mix: Record<string, unknown> }).__mix.played = played;

type GuardSpec = {
	workletUrl: string;
	mix: RenderAudioMix;
	fps: Rational;
	fpsValue: number;
	length: number;
	/** Remotion's re-anchor requests: at picture frame `frame`, an anchor `delta` seconds from the original one. */
	asks: { frame: number; delta: number }[];
	/** Picture frames with no update (a busy main thread: frames committed late). */
	skip?: number[];
};

/**
 * Sound design Phase 6: the anchor guard of `MixGraph.attachSync` while playing, driven as Remotion drives it — one
 * graph update per picture frame, and at some frames a re-anchor (Remotion's `setGlobalTimeAnchor`: the anchor written,
 * then `changed` dispatched). The context reports `running` (an offline context reads `suspended` at its suspend
 * points). Returns what the media players (the subscribers) were told and the picture advances asked for.
 */
async function guard(spec: GuardSpec): Promise<{
	anchors: number[];
	changed: number[];
	advanced: { frame: number; frames: number }[];
}> {
	setMixWorkletUrl(spec.workletUrl);
	const sr = spec.mix.sampleRate;
	const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: spec.length, sampleRate: sr });
	Object.defineProperty(ctx, 'state', { configurable: true, get: () => 'running' });
	const graph = new MixGraph(ctx as unknown as AudioContext, ctx.destination);
	if (!(await mixWorkletReady(ctx))) throw new Error('the mix worklet did not load');
	const listeners: ((e: string) => void)[] = [];
	const anchor = { value: 0 };
	const changed: number[] = [];
	const advanced: { frame: number; frames: number }[] = [];
	let frame = 0;
	const emitter = {
		dispatch(e: string) {
			for (const l of listeners) l(e);
		},
	};
	listeners.push((e) => {
		if (e === 'changed') changed.push(frame);
	});
	graph.update(spec.mix, [], 0, spec.fps);
	graph.attachSync({
		anchor,
		subscribe: (cb) => {
			listeners.push(cb);
			return () => listeners.splice(listeners.indexOf(cb), 1);
		},
		emitter,
	});
	// the picture moved ahead by the advances so far (Remotion then asks for less, or nothing under its tolerance)
	let moved = 0;
	graph.setPictureAdvance((n) => {
		advanced.push({ frame, frames: n });
		moved += n / spec.fpsValue;
		return true;
	}, spec.fpsValue);
	graph.setPlaying(true);
	const F = 705_600_000 / spec.fpsValue;
	const anchors: number[] = [];
	const frames = Math.floor((spec.length / sr) * spec.fpsValue);
	for (let k = 1; k < frames; k++) {
		const at = Math.round((k * sr) / spec.fpsValue / 128) * 128;
		if (at <= 0 || at >= spec.length) continue;
		void ctx.suspend(at / sr).then(async () => {
			frame = k;
			if (!spec.skip?.includes(k))
				graph.update(spec.mix, [], k * F, spec.fps, { compositionFlicks: k * F, rate: 1 });
			const ask = spec.asks.find((a) => a.frame === k);
			if (ask && Math.abs(ask.delta - moved) >= 0.1) {
				anchor.value = ask.delta - moved;
				emitter.dispatch('changed');
			}
			anchors.push(anchor.value);
			await ctx.resume();
		});
	}
	await ctx.startRendering();
	graph.setPlaying(false);
	graph.dispose();
	return { anchors, changed, advanced };
}

(window as unknown as { __mix: Record<string, unknown> }).__mix.guard = guard;
