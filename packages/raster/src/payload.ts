// A clip as the rasteriser's payload: what its picture shows, without its place in the frame, its opacity or its effects.
import type { RenderVisualClip } from '@jasper/project';
import type { FaceList } from './fonts.ts';
import type { Scene } from './scene.ts';
import { RasterRefusal } from './style.ts';
import { textScene } from './text.ts';

/** `still`: the picture does not change with time. */
export type RasterPayload = { kind: 'still'; scene: Scene };

export type RasterContext = { fonts: FaceList };

/** The clip's payload, or why the rasteriser cannot draw it: the caller then bakes the layer in a browser. */
export function rasterPayload(
	clip: RenderVisualClip,
	ctx: RasterContext,
): RasterPayload | { refused: string; detail: string } {
	try {
		return payloadOf(clip, ctx);
	} catch (e) {
		if (e instanceof RasterRefusal) return { refused: e.code, detail: e.message };
		throw e;
	}
}

function payloadOf(clip: RenderVisualClip, ctx: RasterContext): RasterPayload {
	const { source } = clip;
	if (clip.kind === 'text' && 'text' in source)
		return { kind: 'still', scene: textScene(source as Parameters<typeof textScene>[0], ctx.fonts) };
	throw new RasterRefusal('unsupported-kind', `${clip.kind} clips`);
}
