// Browser entry: the executor of entry.ts, and Advanced 3D as the WebGL2 renderer of compositions draws the same scene
// (what three-d/scope.tsx hands it), to compare them.
import './entry.ts';
import { advanced3d, memberPlane, sceneLightsAt } from '@jasper/frame-program';
import {
	activeCameraAt,
	invertMat3,
	layerSurfacesAt,
	lightsAt,
	type Mat3,
	mat4Mul,
	materialAt,
	parseModel,
	type RenderSnapshot,
	sceneLookAt,
	solidGeometryAt,
} from '@jasper/project';
import { fxHost } from '../../src/fx/host.ts';
import {
	type AdvancedEnvironment,
	type AdvancedMember,
	renderAdvancedGL,
} from '../../src/three-d/advanced.ts';

type Px = { width: number; height: number; rgba: string };
const bytesOf = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const canvasOf = (p: Px) => {
	const c = document.createElement('canvas');
	c.width = p.width;
	c.height = p.height;
	const px = new Uint8ClampedArray(bytesOf(p.rgba));
	c.getContext('2d')!.putImageData(new ImageData(px, p.width, p.height), 0, 0);
	return c;
};

export type Reference = {
	doc: RenderSnapshot;
	frame: number;
	/** The 3D clips of the run, bottom to top. */
	members: string[];
	/** Straight RGBA pictures by clip id, the size of the layer; `backdrop` = what lies below the run. */
	pictures: Record<string, Px>;
	backdrop: Px;
	model?: { bytes: string; texture?: Px };
	panorama?: { width: number; height: number; data: number[] };
	image?: Px;
};

declare global {
	var referenceAdvanced: (r: Reference) => Promise<string>;
}
globalThis.referenceAdvanced = async (r) => {
	const { doc, frame } = r;
	const { width, height, fps } = doc.settings;
	const camera = activeCameraAt(doc, frame);
	const frameSize = { width, height };
	const members: AdvancedMember[] = [];
	for (const id of r.members) {
		const clip = doc.videoTracks.flatMap((t) => t.clips).find((c) => c.clipId === id)!;
		const m = memberPlane(clip, frame, fps, camera);
		const td = clip.threeD!;
		const common = {
			key: id,
			material: materialAt(td.material, m.contentTime),
			opacity: Math.min(1, m.props.opacity / 100),
			draw: td.material.castsShadows !== 'only',
		};
		if (clip.kind === 'model') {
			const model = parseModel(bytesOf(r.model!.bytes), 'obj');
			const texture = r.model!.texture && (await createImageBitmap(canvasOf(r.model!.texture)));
			members.push({
				...common,
				picture: document.createElement('canvas'),
				pictureWidth: 1,
				pictureHeight: 1,
				layerToPicture: [1, 0, 0, 0, 1, 0, 0, 0, 1],
				world: mat4Mul(m.world, advanced3d.modelToLayer(model.bounds, frameSize)),
				mesh: null,
				model: { model, textures: model.primitives.map(() => texture ?? null) },
			});
			continue;
		}
		const px = r.pictures[id]!;
		const picture = canvasOf(px);
		const layerToPicture = [1, 0, 0, 0, 1, 0, 0, 0, 1] as Mat3;
		const g = solidGeometryAt(clip, m.contentTime);
		const data = bytesOf(px.rgba);
		const bounds = advanced3d.inkBounds(data, px.width, px.height);
		const surfaces = layerSurfacesAt(td, m.contentTime);
		members.push({
			...common,
			picture,
			pictureWidth: px.width,
			pictureHeight: px.height,
			layerToPicture,
			world: m.world,
			mesh:
				g && bounds
					? advanced3d.tracedSolid(data, px.width, bounds, invertMat3(layerToPicture)!, g, 1)
					: null,
			...(surfaces.some((s) => s) ? { surfaces } : {}),
		});
	}
	const light = lightsAt(doc.scene3d, frame, fps, { environment: true }).find(
		(l) => l.type === 'environment',
	);
	const preset = light?.environment?.preset ?? 0;
	const environment: AdvancedEnvironment | null = light
		? {
				rotation: light.environment?.rotation ?? 0,
				color: light.color,
				background: !!light.environment?.background,
				...(r.panorama
					? {
							source: { kind: 'float', ...r.panorama, data: Float32Array.from(r.panorama.data) },
							key: 'panorama',
						}
					: r.image
						? { image: canvasOf(r.image), key: 'image' }
						: { source: { kind: 'preset', preset }, key: `preset:${preset}` }),
			}
		: null;
	const out = document.createElement('canvas');
	out.width = width;
	out.height = height;
	const ctx = out.getContext('2d')!;
	renderAdvancedGL(
		fxHost()!,
		{
			setup: {
				width,
				height,
				scale: 1,
				frame: frameSize,
				camera,
				lights: sceneLightsAt(doc, frame, false),
				draft: false,
			},
			members,
			backdrop: canvasOf(r.backdrop),
			environment,
			shadowMapSize: doc.scene3d?.shadowMapSize ?? 1024,
			look: {
				...sceneLookAt(doc.scene3d, frame, fps),
				supersampling: doc.scene3d?.supersampling ?? 1,
			},
		},
		ctx,
	);
	const px = ctx.getImageData(0, 0, width, height).data;
	let s = '';
	for (let i = 0; i < px.length; i += 32768) s += String.fromCharCode(...px.subarray(i, i + 32768));
	return btoa(s);
};
