// Stems (mixes of some of a programme's clips) from the native engine, a window at a time: each window is written to one
// file per stem, read back and overwritten by the window after next, so a stem of any length needs little disk and memory.
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Layout } from '@jasper/audio-dsp';
import type { MixdownOptions } from '../mixdown.ts';
import { nativeJob } from './job.ts';
import { type MixClip, renderClips } from './mix.ts';
import { NativeAudioSession } from './session.ts';

/** Seconds per window. */
const WINDOW = 60;

export type NativeStemsOptions = Pick<
	MixdownOptions,
	'ff' | 'snapshot' | 'media' | 'signal' | 'background'
> & {
	soxr: boolean;
	startSample: number;
	samples: number;
	outputLayout: Layout;
	/** The clips of each stem (null: every clip). */
	stems: readonly (ReadonlySet<string> | null)[];
	mixClip: MixClip;
	/** `n` samples of every stem from the absolute sample `at`, interleaved, `block` samples at most. */
	onBlock(stem: number, planar: Float32Array[], n: number, at: number): void | Promise<void>;
	block: number;
	onProgress?: ((fraction: number) => void) | undefined;
};

/** Renders the stems; returns the decoders started. */
export async function renderNativeStems(o: NativeStemsOptions): Promise<number> {
	const audio = o.ff.bins.audio;
	if (!audio?.binary) throw new Error('jasper-audio is not installed');
	const all = o.stems.includes(null);
	const some = new Set(o.stems.flatMap((s) => [...(s ?? [])]));
	const { job, stems, clips, channels } = await nativeJob({
		ff: o.ff,
		cacheDir: audio.cacheDir,
		parts: [{ snapshot: o.snapshot, start: o.startSample, length: o.samples }],
		media: o.media,
		soxr: o.soxr,
		outputLayout: o.outputLayout,
		onlyClips: all ? undefined : some,
	});
	const lists = o.stems.map((s) => clips.flatMap((id, i) => (!s || s.has(id) ? [i] : [])));
	const scratchDir = await mkdtemp(join(tmpdir(), 'jasper-stems-'));
	let session: NativeAudioSession | null = null;
	try {
		await mkdir(scratchDir, { recursive: true });
		await renderClips({ ...o, scratchDir }, stems, o.mixClip);
		session = new NativeAudioSession(audio.binary, job, o);
		const s = session;
		const window = WINDOW * o.snapshot.audioMix!.sampleRate;
		let decoders = 0;
		const make = async (k: number): Promise<string[]> => {
			const from = k * window;
			const out: string[] = [];
			for (const [i, list] of lists.entries()) {
				const path = join(scratchDir, `${i}-${k % 2}.f32`);
				decoders = await s.stem(list, from, Math.min(o.samples, from + window), path);
				out.push(path);
			}
			return out;
		};
		const count = Math.ceil(o.samples / window);
		const planar = Array.from({ length: channels }, () => new Float32Array(o.block));
		const raw = new Float32Array(o.block * channels);
		let next: Promise<string[]> | null = make(0);
		for (let k = 0; k < count && next; k++) {
			const files = await Promise.all((await next).map((p) => open(p, 'r')));
			next = k + 1 < count ? make(k + 1) : null;
			next?.catch(() => undefined); // (reported where it is awaited)
			try {
				const from = k * window;
				const end = Math.min(o.samples, from + window);
				for (let at = from; at < end; at += o.block) {
					if (o.signal?.aborted) throw new Error('aborted');
					const n = Math.min(o.block, end - at);
					for (const [i, f] of files.entries()) {
						const bytes = new Uint8Array(raw.buffer, 0, n * channels * 4);
						const { bytesRead } = await f.read(bytes, 0, bytes.length, (at - from) * channels * 4);
						if (bytesRead !== bytes.length) throw new Error('jasper-audio: a stem is too short');
						for (let c = 0; c < channels; c++) {
							const x = planar[c]!;
							for (let j = 0, q = c; j < n; j++, q += channels) x[j] = raw[q]!;
						}
						await o.onBlock(
							i,
							planar.map((c) => c.subarray(0, n)),
							n,
							o.startSample + at,
						);
					}
					o.onProgress?.((at + n) / o.samples);
				}
			} finally {
				await Promise.all(files.map((f) => f.close()));
			}
		}
		return decoders;
	} finally {
		session?.close();
		await rm(scratchDir, { recursive: true, force: true });
	}
}
