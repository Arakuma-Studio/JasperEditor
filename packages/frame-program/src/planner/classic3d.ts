// A run of 3D layers over the stack (compositions/src/three-d/gl.ts as passes): the planes' pictures in one atlas,
// optional depth of field per plane, one pass that sorts, shades and blends the fragments of each pixel.
import {
	activeCameraAt,
	type ClassicPlane,
	type ClassicSetup,
	dissolveSeed,
	type Mat3,
	mat3FromMat2D,
	materialAt,
	multiplyMat3,
	prepareClassicPlane,
} from '@jasper/project';
import type { ResourceRef } from '../contract.ts';
import { COPY_FS } from '../shaders/layer.ts';
import {
	CLASSIC_COPY_FS,
	CLASSIC_DOF_GATHER_FS,
	CLASSIC_DOF_INIT_FS,
	CLASSIC_DOF_SCAN_FS,
	classicCompositeFs,
	classicDofKernels,
	classicLightTexels,
	classicPlaneTexels,
	LIGHT_TEXELS,
	PLANE_TEXELS,
	packAtlas,
	SPAN_ROW,
} from '../three-d/classic.ts';
import { memberPlane, sceneLightsAt } from '../three-d/scene.ts';
import { drawAdvanced3d } from './advanced3d.ts';
import type { Rect, Size } from './emit.ts';
import type { LayerPicture, LayerPlanner } from './layer.ts';
import { uniform } from './plan-passes.ts';
import type { SourceScene } from './source.ts';

/** Every GLES 3 driver of a desktop GPU takes this; larger atlases are refused. */
const MAX_ATLAS = 16384;
const MAX_RADIUS = 192;

const COMPOSITE_FS = classicCompositeFs(true);

/** The stack with the run drawn over it, or null when nothing of it shows. */
export function drawRun3d(
	scene: SourceScene & { out: Size },
	members: readonly string[],
	layer: (clipId: string) => LayerPlanner,
	frame: number,
	backdrop: ResourceRef,
): ResourceRef | null {
	const { doc, env, out } = scene;
	const { emit } = env;
	const refuse = (clipId: string, detail: string) => emit.refuse(clipId, '3D layer', detail);
	if (doc.scene3d?.renderer === 'advanced') return drawAdvanced3d(scene, members, layer, frame, backdrop);
	const camera = activeCameraAt(doc, frame);
	const draft = env.preview && !!doc.scene3d?.draft;
	const setup: ClassicSetup = {
		width: out.width,
		height: out.height,
		scale: env.scale,
		frame: { width: doc.settings.width, height: doc.settings.height },
		camera,
		lights: sceneLightsAt(doc, frame, draft),
		draft,
	};
	const planes: (ClassicPlane & { picture: LayerPicture })[] = [];
	members.forEach((id, order) => {
		const { clip } = layer(id);
		if (!clip.threeD || clip.kind === 'model') return;
		const picture = layer(id).picture(frame);
		if (!picture) return;
		const m = memberPlane(clip, frame, doc.settings.fps, camera);
		const p = prepareClassicPlane(setup, {
			key: id,
			width: picture.width,
			height: picture.height,
			layerToPicture: multiplyMat3(picture.compToCanvas as Mat3, mat3FromMat2D(m.props.matrix)),
			world: m.world,
			material: materialAt(clip.threeD.material, m.contentTime),
			opacity: picture.opacity,
			mode: clip.blendMode,
			seed: dissolveSeed(id, frame - clip.start),
			order,
			draw: clip.threeD.material.castsShadows !== 'only',
		});
		if (p) planes.push({ ...p, picture });
	});
	if (!planes.length) return null;
	const pack = packAtlas(
		planes.map((p) => ({ w: Math.ceil(p.width), h: Math.ceil(p.height) })),
		MAX_ATLAS,
	);
	if (!pack) {
		refuse(members[0]!, `the pictures of this run do not fit a ${MAX_ATLAS} × ${MAX_ATLAS} texture`);
		return null;
	}
	const label = (what: string, i = 0) => `3d-${what}#${i}`;
	const size = { width: pack.width, height: pack.height };
	let atlas: ResourceRef = -1;
	planes.forEach((p, i) => {
		const s = pack.slots[i]!;
		const pad = p.dof?.pad ?? 0;
		const at = [s.x + pad, s.y + pad] as const;
		const region: Rect = [at[0], at[1], Math.ceil(p.picture.width), Math.ceil(p.picture.height)];
		atlas = emit.pass({
			label: label('atlas', i),
			fragment: COPY_FS,
			size,
			region,
			base: atlas,
			inputs: { u_in: { ref: p.picture.ref, filter: 'nearest' } },
			uniforms: [[uniform('u_offset', ...at), uniform('u_size', region[2], region[3])]],
		});
	});
	const sharp = atlas;
	const near = (ref: ResourceRef) => ({ ref, filter: 'nearest' as const });
	if (!draft && camera.dof && planes.some((p) => p.dof)) {
		atlas = emit.pass({
			label: label('focus'),
			fragment: CLASSIC_COPY_FS,
			format: 'rgba16f',
			size,
			inputs: { u_src: near(sharp) },
			uniforms: [],
		});
		planes.forEach((p, i) => {
			const kernels = p.dof && classicDofKernels(p, camera.dof!.iris);
			if (!p.dof || !kernels) return;
			const dof = camera.dof!;
			const s = pack.slots[i]!;
			const rows = { width: s.w + 1, height: s.h };
			const float = 'rgba32f' as const;
			let sums = emit.pass({
				label: label('dof', i),
				fragment: CLASSIC_DOF_INIT_FS,
				format: float,
				size: rows,
				inputs: { u_atlas: near(sharp) },
				uniforms: [
					[
						uniform('u_rect', s.x, s.y, s.w, s.h),
						uniform('u_highlight', dof.highlight.gain, dof.highlight.threshold, dof.highlight.saturation),
					],
				],
			});
			for (let step = 1; step < rows.width; step *= 2)
				sums = emit.pass({
					label: label('dof-sum', step),
					fragment: CLASSIC_DOF_SCAN_FS,
					format: float,
					size: rows,
					inputs: { u_prev: near(sums) },
					uniforms: [[uniform('u_step', step)]],
				});
			atlas = emit.pass({
				label: label('dof-gather', i),
				fragment: CLASSIC_DOF_GATHER_FS,
				format: 'rgba16f',
				size,
				region: [s.x, s.y, s.w, s.h],
				base: atlas,
				inputs: { u_prefix: near(sums), u_spans: near(emit.table(kernels.texels, SPAN_ROW)) },
				uniforms: [
					[
						uniform('u_origin', s.x, s.y),
						uniform('u_regionSize', s.w, s.h),
						uniform('u_zPlane', ...p.dof.zPlane),
						uniform('u_k', p.dof.k),
						uniform('u_dof', dof.aperture, dof.focus, dof.blurLevel),
						uniform('u_maxRadius', MAX_RADIUS),
						uniform('u_levelCount', kernels.levels.length),
						uniform('u_levels', ...kernels.levels),
						uniform('u_spanCount', ...kernels.counts),
						uniform('u_norm', ...kernels.norms),
						uniform('u_rowsPerLevel', kernels.rowsPerLevel),
					],
				],
			});
		});
	}
	const lights = draft ? [] : setup.lights;
	return emit.pass({
		label: label('composite'),
		fragment: COMPOSITE_FS,
		size: out,
		inputs: {
			u_atlas: near(atlas),
			u_backdrop: near(backdrop),
			u_planes: near(emit.table(classicPlaneTexels(planes, pack.slots), PLANE_TEXELS)),
			u_lights: near(emit.table(classicLightTexels(lights), LIGHT_TEXELS)),
		},
		uniforms: [
			[
				uniform('u_planeCount', planes.length),
				uniform('u_lightCount', lights.length),
				uniform('u_hasBackdrop', backdrop === -1 ? 0 : 1),
				uniform('u_size', out.width, out.height),
				uniform('u_eye', ...camera.eye),
				uniform('u_fwd', camera.view[8]!, camera.view[9]!, camera.view[10]!),
				uniform('u_ortho', camera.ortho ? 1 : 0),
			],
		],
	});
}
