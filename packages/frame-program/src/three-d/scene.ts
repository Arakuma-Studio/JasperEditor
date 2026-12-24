// The 3D scene of a run at a frame: its lights and the world matrix of each member.
import {
	type CameraState,
	clipContentTime,
	type LightState,
	layerWorldMatrix,
	lightsAt,
	type RenderSnapshot,
	type RenderVisualClip,
	type ResolvedLayerProps,
	resolveCachedLayerProps,
} from '@jasper/project';

/** Lights of the scene at a frame (none in Draft 3D previews). */
export function sceneLightsAt(
	doc: Pick<RenderSnapshot, 'settings' | 'scene3d'>,
	frame: number,
	draft: boolean,
): LightState[] {
	return draft ? [] : lightsAt(doc.scene3d, frame, doc.settings.fps);
}

/** World matrix and layer → picture map of a run member at a frame. */
export function memberPlane(
	clip: RenderVisualClip,
	frame: number,
	fps: RenderSnapshot['settings']['fps'],
	camera: CameraState,
): { world: number[]; props: ResolvedLayerProps; contentTime: number } {
	const t = clipContentTime(clip, frame, fps);
	const props = resolveCachedLayerProps(clip, t);
	const world = layerWorldMatrix(clip, t, { cameraEye: camera.eye });
	return { world, props, contentTime: t };
}
