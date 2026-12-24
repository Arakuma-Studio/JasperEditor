// Which exports and stills the GPU renderer may draw: what depends on the output alone. What single clips need is
// known when their frames are planned (plan.ts).
import type { RenderSnapshot } from '@jasper/project';
import { MASTERING_PRIMARIES, outputFilters, outputTable } from '../../color/output.ts';
import { NVENC_PRESETS, videoEncodeArgs } from '../../tools/encoders.ts';
import { BT709_FRAME_TAGS, SWS_FLAGS } from '../frame-filters.ts';
import type { OutputSpec } from '../planner.ts';
import { joinsByCopy } from '../segments.ts';

/** What the renderer on this machine can do (`GpuRenderService.state`). */
export type GpuState =
	| { ready: true; h264: PictureSizes | null; hevc: PictureSizes | null }
	| { ready: false; reason: string };
export type PictureSizes = { maxWidth: number; maxHeight: number; minWidth: number; minHeight: number };

export type GpuEncoder =
	| { codec: 'h264' | 'hevc'; preset: number; cq: number; gop: number; bFrames?: number; bRef?: boolean }
	| { ffmpeg: string[]; extension: string };

/** The encoder settings of an output: NVENC in the process with those `videoEncodeArgs` gives FFmpeg, or FFmpeg. */
export function gpuEncoder(o: OutputSpec): GpuEncoder {
	const enc = o.encoder!;
	const gop = o.gop ?? Math.max(1, Math.round((2 * o.fps.num) / o.fps.den));
	const bFrames = o.noBFrames ? { bFrames: 0 } : { bFrames: 3, bRef: true };
	if (enc.encoder === 'h264_nvenc')
		return {
			codec: 'h264',
			preset: NVENC_PRESETS.h264_nvenc[o.speed],
			cq: Math.max(1, o.crf),
			gop,
			...bFrames,
		};
	if (enc.encoder === 'hevc_nvenc')
		return {
			codec: 'hevc',
			preset: NVENC_PRESETS.hevc_nvenc[o.speed],
			cq: Math.max(1, o.crf + 3),
			gop,
			...(o.noBFrames ? { bFrames: 0 } : {}),
		};
	const args = videoEncodeArgs(enc, {
		crf: o.crf,
		speed: o.speed,
		width: o.width,
		height: o.height,
		fps: o.fps,
		gop,
		...(o.bitrateKbps ? { bitrateKbps: o.bitrateKbps } : {}),
		...(o.proresProfile ? { proresProfile: o.proresProfile } : {}),
		...(o.noBFrames ? { noBFrames: true } : {}),
		...(o.color ? { bitDepth: o.color.bitDepth } : {}),
		...(o.alpha ? { alpha: true } : {}),
	});
	const filters = [
		...(o.color
			? outputFilters(o.color, null, SWS_FLAGS)
			: [`scale=out_color_matrix=bt709:out_range=tv:${SWS_FLAGS}`, 'setsar=1', BT709_FRAME_TAGS]),
		...args.filters,
	];
	return {
		ffmpeg: ['-vf', filters.join(','), ...args.video, '-f', enc.container],
		extension: enc.container,
	};
}

/** Bits between the passes that draw an output: more than 8 where the file or its colours show the difference. */
export const gpuDepth = (o: OutputSpec): 8 | 16 =>
	o.color && (o.color.bitDepth > 8 || o.color.converts) ? 16 : 8;

/** Colours and bits of an output, for the renderer. The table to its colour space is written under `dir`. */
export async function gpuColor(o: OutputSpec, dir: string): Promise<Record<string, unknown>> {
	const c = o.color;
	if (!c) return {};
	const m = c.hdr?.masteringDisplay;
	const p = m && MASTERING_PRIMARIES[m.primaries];
	const lut = await outputTable(c, dir);
	return {
		depth: c.bitDepth,
		...(o.alpha ? { alpha: true } : {}),
		color: {
			primaries: c.codes.primaries,
			transfer: c.codes.trc,
			matrix: c.codes.matrix,
			...(lut ? { lut } : {}),
			...(m && p
				? {
						mastering: {
							...{ red: p.r, green: p.g, blue: p.b, white: [0.3127, 0.329] },
							...{ maxNits: m.maxNits, minNits: m.minNits },
						},
					}
				: {}),
			...(c.hdr?.maxCll === undefined ? {} : { maxCll: c.hdr.maxCll }),
			...(c.hdr?.maxFall === undefined ? {} : { maxFall: c.hdr.maxFall }),
		},
	};
}

/** Why the GPU renderer cannot make this output, or null. `still`: single pictures, no encoder. */
export function gpuRefusal(
	snapshot: RenderSnapshot,
	o: OutputSpec,
	state: GpuState,
	still = false,
): string | null {
	if (!state.ready) return state.reason;
	const seq = snapshot.settings;
	if (still && o.alpha) return 'a transparent picture';
	if (o.pixelAspect) return 'pixels that are not square';
	// (a still is a picture for screens: its colours are converted on the other path)
	if (still && o.color && (o.color.space.id !== 'rec709' || o.color.converts))
		return `the ${o.color.space.label} output`;
	const scale = o.width / seq.width;
	if (scale > 1) return 'a file larger than the sequence';
	if (Math.max(1, Math.round(seq.height * scale)) !== o.height)
		return 'another aspect ratio than the sequence';
	if (Math.max(o.width, o.height) > 8192) return 'pictures over 8192 pixels';
	if (still) return null;
	if (o.fps.num * seq.fps.den !== seq.fps.num * o.fps.den) return 'another frame rate than the sequence';
	const enc = o.encoder;
	if (!enc) return 'no video encoder';
	if (!joinsByCopy(enc.encoder)) return `the encoder ${enc.encoder}`;
	const nvenc =
		enc.encoder === 'h264_nvenc' ? state.h264 : enc.encoder === 'hevc_nvenc' ? state.hevc : undefined;
	if (nvenc === undefined) return enc.hardware ? `the encoder ${enc.encoder}` : null;
	if (o.color && o.color.bitDepth !== 8 && enc.encoder !== 'hevc_nvenc') return `10-bit ${enc.encoder}`;
	if (!nvenc) return `${enc.encoder} is not on this card`;
	if (o.width % 2 || o.height % 2) return 'an odd picture size';
	const fits =
		o.width >= nvenc.minWidth &&
		o.height >= nvenc.minHeight &&
		o.width <= nvenc.maxWidth &&
		o.height <= nvenc.maxHeight;
	return fits ? null : `${o.width}x${o.height} with ${enc.encoder} on this card`;
}
