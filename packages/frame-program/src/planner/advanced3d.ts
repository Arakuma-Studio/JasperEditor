// A run of 3D layers over the stack with Advanced 3D (compositions/src/three-d/advanced.ts as passes): shadow maps, the
// scene as a multisampled draw list, then, in linear light, supersampling, glass, depth of field, glints and the tone
// mapped composite. Row 0 is the top, so the clip matrix points y down and everything that turns with it (iris, rays)
// is mirrored.
import {
	ADVANCED_MAX_LIGHTS,
	activeCameraAt,
	advancedSupersampling,
	circleOfConfusion,
	layerSurfacesAt,
	lightsAt,
	MAX_DOF_RADIUS,
	MAX_SLOTS,
	type Mat3,
	type Mesh,
	type ModelMaterial,
	mat3FromMat2D,
	mat4Apply,
	mat4Invert,
	mat4Mul,
	materialAt,
	multiplyMat3,
	type SolidGeometry,
	type SurfaceState,
	sceneLookAt,
	solidGeometryAt,
	THREE_D_ASSET_MISSING,
} from '@jasper/project';
import { EMPTY, type ResourceRef } from '../contract.ts';
import {
	backFs,
	bakeRamp,
	cameraClip,
	centreOf,
	clipRange,
	colMajor,
	colMajor3,
	DEPTH_FS,
	DOF_FS,
	DOF_TAPS,
	GLINT_DETAIL,
	inkBounds,
	irisTaps,
	LIGHT_TEXELS,
	layerAxes,
	linearOf,
	MAT_TEXELS,
	MESH_VS,
	mainFs,
	meshBounds,
	modelToLayer,
	normalMatrix,
	pictureQuad,
	primitiveMesh,
	RAMP_SIZE,
	SHADOW_FS,
	shadowPlan,
	TILE_TEXELS,
	tracedSolid,
	worldPoints,
	writeSurface,
} from '../three-d/advanced.ts';
import {
	ADD_FS,
	BLUR_FS,
	BRIGHT_FS,
	compositeFs,
	DOWN_FS,
	DOWNSAMPLE_FS,
	ENV_ATLAS,
	ENV_COPY_FS,
	ENV_HEIGHT,
	ENV_IRRADIANCE_FS,
	ENV_IRRADIANCE_SIZE,
	ENV_PREFILTER_FS,
	ENV_PRESET_FS,
	ENV_ROUGHNESS,
	ENV_WIDTH,
	EXPAND_FS,
	envSamples,
	type GlintParams,
	glintPlan,
	HIGHPASS_FS,
	STREAK_FS,
	TONE_MODE,
} from '../three-d/hdr.ts';
import { memberPlane, sceneLightsAt } from '../three-d/scene.ts';
import { imageSource } from './chain.ts';
import type { DrawSpec, Emitter, Input, PassSpec, Rect, Size } from './emit.ts';
import type { LayerPlanner } from './layer.ts';
import type { PlanEnv } from './options.ts';
import { uniform } from './plan-passes.ts';
import type { SourceScene } from './source.ts';

/** Every GLES 3 driver of a desktop GPU takes textures and render buffers of this side. */
const MAX_SIDE = 16384;
/** Solids kept while an animated title turns back and forth. */
const MAX_SOLIDS = 64;

/** The programs of the WebGL2 renderer read `v_ndc`; here it comes from `v_uv`, or from a rectangle of the target. */
const NDC = 'in vec2 v_ndc;';
const over = (fs: string) => fs.replace(NDC, 'in vec2 v_uv;\n#define v_ndc (v_uv * 2.0 - 1.0)');
const inside = (fs: string) =>
	fs.replace(
		NDC,
		'uniform vec4 u_rect;\n#define v_ndc ((gl_FragCoord.xy - u_rect.xy) / u_rect.zw * 2.0 - 1.0)',
	);
const FS = {
	scene: mainFs('scene'),
	glass: mainFs('glass'),
	back: over(backFs(true)),
	dof: over(DOF_FS),
	composite: over(compositeFs(true)),
	down: over(DOWN_FS),
	blur: over(BLUR_FS),
	high: over(HIGHPASS_FS),
	streak: over(STREAK_FS),
	add: over(ADD_FS),
	preset: inside(ENV_PRESET_FS),
	copy: inside(ENV_COPY_FS),
	prefilter: inside(ENV_PREFILTER_FS),
	irradiance: inside(ENV_IRRADIANCE_FS),
};
/** Texels to linear light: as an sRGB texture format would read them (models), or the floats they are. */
const TEXELS_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_in;
uniform bool u_srgb;
out vec4 o;
vec3 linear(vec3 c) { return mix(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, vec3(lessThanEqual(c, vec3(0.04045)))); }
void main() {
  o = texelFetch(u_in, ivec2(gl_FragCoord.xy), 0);
  if (u_srgb) o.rgb = linear(o.rgb);
}
`;

type Member = {
	picture: Input;
	size: Size;
	layerToPicture: readonly number[];
	world: number[];
	solid: boolean;
	material: ReturnType<typeof materialAt>;
	surfaces: readonly (SurfaceState | null)[] | null;
	opacity: number;
	draw: boolean;
	parts: { mesh: Mesh; prim?: { material: ModelMaterial; texture: ResourceRef } }[];
};
type Env = { prefiltered: ResourceRef; irradiance: ResourceRef; image: ResourceRef; lod: number };

const primitives = new WeakMap<object, Mesh>();
const solids = new Map<string, Mesh | null>();

const near = (ref: ResourceRef): Input => ({ ref, filter: 'nearest' });
const label = (what: string, i: number | string = 0) => `3d-${what}#${i}`;
const u = uniform;

/** The stack with the run drawn over it, or null when nothing of it shows. */
export function drawAdvanced3d(
	scene: SourceScene & { out: Size },
	members: readonly string[],
	layer: (clipId: string) => LayerPlanner,
	frame: number,
	backdrop: ResourceRef,
): ResourceRef | null {
	const { doc, env, out } = scene;
	const { emit } = env;
	const { fps } = doc.settings;
	const camera = activeCameraAt(doc, frame);
	const draft = env.preview && !!doc.scene3d?.draft;
	const full = { width: doc.settings.width, height: doc.settings.height };
	const pxScale = out.width / Math.max(1, full.width);

	const list: Member[] = [];
	for (const id of members) {
		const m = memberOf(env, layer(id), frame, fps, camera, full);
		if (m) list.push(m);
	}
	if (!list.length) return null;

	const look = sceneLookAt(doc.scene3d, frame, fps);
	const envLight = draft
		? undefined
		: lightsAt(doc.scene3d, frame, fps, { environment: true }).find((l) => l.type === 'environment');
	const envMedia = envLight?.environment?.mediaId ?? null;
	const envHandle = envMedia ? doc.media[envMedia] : null;
	if (envMedia && !envHandle) {
		emit.refuse(null, '3D environment', `${THREE_D_ASSET_MISSING}: ${envMedia} is offline`);
		return null;
	}
	const surfaced = list.some((m) => m.surfaces);
	const hdr =
		surfaced ||
		list.some((m) => m.parts.some((p) => p.prim)) ||
		look.toneMapping !== 'none' ||
		look.exposure !== 1 ||
		!!look.glint ||
		(doc.scene3d?.supersampling ?? 1) > 1 ||
		(!!envLight && (!envHandle || envHandle.kind === 'hdri'));
	// A physical surface with no environment light reflects the neutral studio: metal without one would be black. Models
	// do not: a model is lit by the lights of the sequence.
	const environment = envLight
		? {
				rotation: envLight.environment?.rotation ?? 0,
				color: envLight.color,
				background: !!envLight.environment?.background,
				preset: envLight.environment?.preset ?? 0,
			}
		: surfaced && !draft
			? { rotation: 0, color: [1, 1, 1], background: false, preset: 0 }
			: null;
	let maps: Env | null = null;
	if (environment) {
		maps = environmentMaps(env, environment.preset, envMedia, envHandle ?? null, hdr);
		if (!maps) return null;
	}

	const k = hdr ? advancedSupersampling(doc.scene3d?.supersampling ?? 1, out.width, out.height, MAX_SIDE) : 1;
	const big = { width: out.width * k, height: out.height * k };
	const parts = list.flatMap((m, row) =>
		m.parts.map((p) => {
			const pts = worldPoints(m.world, p.mesh);
			return { ...p, m, pts, centre: centreOf(pts), matBase: row * MAX_SLOTS };
		}),
	);
	type Part = (typeof parts)[number];
	if (!parts.length) return null;
	const pts = parts.flatMap((p) => p.pts);

	const placed = (p: Part) => {
		const { m } = p;
		const mat = p.prim?.material;
		return [
			u('u_world', ...colMajor(m.world)),
			u('u_normalMat', ...colMajor3(normalMatrix(m.world))),
			u('u_l2p', ...colMajor3(m.layerToPicture)),
			u('u_picSize', m.size.width, m.size.height),
			u('u_opacity', m.opacity),
			u('u_solid', m.solid ? 1 : 0),
			u('u_model', mat ? 1 : 0),
			...(mat
				? [
						u('u_baseColor', ...mat.baseColor),
						u('u_hasBaseTex', p.prim!.texture === EMPTY ? 0 : 1),
						u('u_alphaMode', mat.alphaMode === 'BLEND' ? 2 : mat.alphaMode === 'MASK' ? 1 : 0),
						u('u_alphaCutoff', mat.alphaCutoff),
						u('u_mr', Math.min(1, Math.max(0, mat.metallic)), Math.min(1, Math.max(0, mat.roughness))),
						u('u_emissive', ...mat.emissive),
					]
				: []),
		];
	};
	const pictures = (p: Part) => ({
		u_pic: p.m.picture,
		u_baseTex: { ref: p.prim?.texture ?? EMPTY, mips: true, wrap: 'repeat' as const },
	});
	const mesh = (p: Part) => ({ index: emit.mesh(p.mesh), vertex: MESH_VS });

	// Shadow maps: one texture, a tile per map.
	const lights = sceneLightsAt(doc, frame, draft)
		.filter((l) => l.type !== 'environment')
		.slice(0, ADVANCED_MAX_LIGHTS);
	const S = Math.max(256, Math.min(4096, Math.round(doc.scene3d?.shadowMapSize || 1024)));
	const shadow = shadowPlan(lights, pts, S);
	const cols = Math.max(1, Math.min(shadow.tiles.length, Math.floor(MAX_SIDE / S)));
	const rows = Math.max(1, Math.ceil(shadow.tiles.length / cols));
	const casters = parts.filter((p) => p.m.material.castsShadows !== 0);
	if (rows * S > MAX_SIDE) {
		emit.refuse(null, '3D shadows', `${shadow.tiles.length} shadow maps of ${S}² do not fit a texture`);
		return null;
	}
	const atlas = shadow.tiles.length
		? emit.list({
				label: label('shadows'),
				format: 'depth24',
				size: { width: cols * S, height: rows * S },
				samples: 1,
				depth: true,
				draws: shadow.tiles.flatMap((t, i) =>
					casters.map(
						(p): DrawSpec => ({
							label: label('shadow'),
							fragment: SHADOW_FS,
							mesh: mesh(p),
							depth: 'write',
							offset: [1.5, 4],
							viewport: [(i % cols) * S, Math.floor(i / cols) * S, S, S],
							inputs: pictures(p),
							uniforms: [placed(p), [u('u_viewProj', ...colMajor(t.vp))]],
						}),
					),
				),
			})
		: EMPTY;

	const { table, ramps, glassy } = materials(list);
	const viewProj = cameraClip(camera, full, ...clipRange(camera, pts), true);
	const lit = lights.length > 0 || !!maps;
	const eye = u('u_eye', ...camera.eye);
	const fwd = u('u_fwd', camera.view[8]!, camera.view[9]!, camera.view[10]!);
	const ortho = u('u_ortho', camera.ortho ? 1 : 0);
	const exposure = u('u_exposure', look.exposure);
	const envColor = u('u_envColor', ...(environment?.color ?? [0, 0, 0]), environment?.rotation ?? 0);
	const environmentInput: Input = hdr
		? { ref: maps?.prefiltered ?? EMPTY }
		: { ref: maps?.image ?? EMPTY, mips: true, wrap: 'repeat-x' };
	const shared = [
		u('u_viewProj', ...colMajor(viewProj)),
		eye,
		fwd,
		ortho,
		exposure,
		envColor,
		u('u_hdr', hdr ? 1 : 0),
		u('u_lightCount', lights.length),
		u('u_atlas', S, cols, cols * S),
		u('u_hasEnv', maps ? 1 : 0),
		u('u_envLod', maps?.lod ?? 0),
		u('u_rampRows', Math.max(1, ramps.count)),
		u('u_targetSize', big.width, big.height),
		u('u_zoomPx', (camera.zoom * big.width) / Math.max(1, full.width)),
	];
	const tables: Record<string, Input> = {
		u_lights: near(emit.table(shadow.lightTexels, LIGHT_TEXELS)),
		u_tiles: near(emit.table(shadow.tileTexels, TILE_TEXELS)),
		u_mats: near(emit.table(table, MAT_TEXELS)),
		u_shadowAtlas: near(atlas),
		u_env: environmentInput,
		u_irr: { ref: maps?.irradiance ?? EMPTY, wrap: 'repeat-x' },
		u_ramps: {
			ref: ramps.count
				? emit.picture(
						`3d-ramps:${ramps.key}`,
						{ width: RAMP_SIZE, height: ramps.count },
						true,
						() => ramps.data,
					)
				: EMPTY,
		},
	};
	const drawOf = (p: Part, pass: 0 | 1 | 2, output: 'scene' | 'glass', glassBack = EMPTY): DrawSpec => {
		const { material } = p.m;
		const [ax, ay] = layerAxes(p.m.world);
		return {
			label: label(output, pass),
			fragment: FS[output],
			mesh: mesh(p),
			depth: pass === 1 ? 'test' : 'write',
			blend: pass === 1 ? 'over' : 'replace',
			inputs: { ...tables, ...pictures(p), u_transBack: { ref: glassBack, mips: true } },
			uniforms: [
				shared,
				placed(p),
				[
					u('u_pass', pass),
					u('u_lit', lit && material.acceptsLights ? 1 : 0),
					u('u_m0', material.ambient, material.diffuse, material.specular, material.shininess),
					u(
						'u_m1',
						material.metal,
						material.reflection,
						material.reflectionSharpness,
						material.acceptsShadows,
					),
					u('u_matBase', p.matBase),
					u('u_bounds', ...meshBounds(p.mesh)),
					u('u_axisX', ...ax),
					u('u_axisY', ...ay),
				],
			],
		};
	};
	const drawn = parts.filter((p) => p.m.draw);
	const depthOf = (p: Part) => mat4Apply(camera.view, p.centre)[2];
	const backs: DrawSpec[] = [];
	const behind = (mode: 0 | 1): DrawSpec => ({
		label: label('background', mode),
		fragment: FS.back,
		mesh: null,
		depth: 'none',
		inputs: { u_back: near(mode ? EMPTY : backdrop), u_env: mode ? environmentInput : near(EMPTY) },
		uniforms: [
			[
				u('u_mode', mode),
				u('u_hdr', hdr ? 1 : 0),
				u('u_invViewProj', ...colMajor(mat4Invert(viewProj) ?? viewProj)),
				eye,
				fwd,
				ortho,
				exposure,
				envColor,
			],
		],
	});
	// In linear light the backdrop stays out of the scene: the tone curve never touches it.
	if (!hdr && backdrop !== EMPTY) backs.push(behind(0));
	if (maps && environment?.background) backs.push(behind(1));
	// Opaque pixels in stack order (coplanar layers: the upper one wins), then the others far to near.
	const opaque = drawn.map((p) => drawOf(p, 0, 'scene'));
	const blended = [...drawn].sort((a, b) => depthOf(b) - depthOf(a)).map((p) => drawOf(p, 1, 'scene'));
	const target = {
		format: hdr ? ('rgba16f' as const) : ('rgba8' as const),
		size: big,
		samples: k > 1 ? (2 as const) : (4 as const),
		depth: true,
	};
	const main = (glass: readonly DrawSpec[]) =>
		emit.list({ ...target, label: label('scene'), draws: [...backs, ...opaque, ...blended, ...glass] });
	const dof = draft || !drawn.length ? null : camera.dof;
	if (!hdr) {
		const flat = main([]);
		return dof ? defocus(flat, 'rgba8') : flat;
	}

	const linear = (raw: ResourceRef) =>
		reduced(
			emit.pass({
				label: label('expand'),
				fragment: EXPAND_FS,
				format: 'rgba16f',
				size: big,
				inputs: { u_src: near(raw) },
				uniforms: [[exposure]],
			}),
		);
	const reduced = (ref: ResourceRef) =>
		k === 1
			? ref
			: [
					{ size: { width: out.width, height: big.height }, axis: [1, 0] },
					{ size: out, axis: [0, 1] },
				].reduce(
					(from, step, i) =>
						emit.pass({
							label: label('reduce', i),
							fragment: DOWNSAMPLE_FS,
							format: 'rgba16f',
							size: step.size,
							inputs: { u_src: near(from) },
							uniforms: [[u('u_k', k), u('u_axis', ...step.axis)]],
						}),
					ref,
				);
	const composite = (
		light: ResourceRef,
		trans: ResourceRef,
		glint: ResourceRef,
		to: Pick<PassSpec, 'size' | 'format'>,
	) =>
		emit.pass({
			label: label('composite', to.format === 'rgba16f' ? 1 : 0),
			fragment: FS.composite,
			...to,
			inputs: {
				u_scene: { ref: light },
				u_trans: { ref: trans },
				u_glint: { ref: glint },
				u_back: { ref: backdrop },
			},
			uniforms: [
				[
					u('u_hasTrans', trans === EMPTY ? 0 : 1),
					u('u_hasGlint', glint === EMPTY ? 0 : 1),
					u('u_hasBack', backdrop === EMPTY ? 0 : 1),
					u('u_mode', TONE_MODE[look.toneMapping]),
					exposure,
					u('u_linearOut', to.format === 'rgba16f' ? 1 : 0),
				],
			],
		});

	let light: ResourceRef;
	let trans: ResourceRef = EMPTY;
	if (glassy) {
		// What the glass sees: the opaque scene, tone mapped, over the backdrop, in linear light; blurred for rough glass.
		const seen = composite(linear(main([])), EMPTY, EMPTY, { size: big, format: 'rgba16f' });
		light = linear(main(drawn.map((p) => drawOf(p, 2, 'scene', seen))));
		trans = reduced(
			emit.list({
				...target,
				label: label('glass'),
				draws: [...drawn.map((p) => drawOf(p, 0, 'glass')), ...drawn.map((p) => drawOf(p, 2, 'glass', seen))],
			}),
		);
	} else light = linear(main([]));
	if (dof) {
		light = defocus(light, 'rgba16f');
		// What glass lets through goes out of focus with the solid it passes through.
		if (trans !== EMPTY) trans = defocus(trans, 'rgba16f');
	}
	const g = look.glint;
	const glint = g
		? glints(emit, light, out, {
				threshold: g.threshold,
				intensity: g.intensity,
				radiusPx: g.radius * pxScale,
				rays: g.rays,
				lengthPx: g.length * pxScale,
				detailPx: GLINT_DETAIL * pxScale,
				pxScale,
				angle: g.angle,
				tint: [linearOf(g.tint[0]), linearOf(g.tint[1]), linearOf(g.tint[2])],
				exposure: look.exposure,
			})
		: EMPTY;
	return composite(light, trans, glint, { size: out });

	function defocus(ref: ResourceRef, format: 'rgba8' | 'rgba16f'): ResourceRef {
		const { iris, aperture, focus, blurLevel } = dof!;
		const depth = emit.list({
			label: label('view-depth'),
			format: 'rgba32f',
			size: out,
			samples: 1,
			depth: true,
			draws: drawn.map(
				(p): DrawSpec => ({
					label: label('depth'),
					fragment: DEPTH_FS,
					mesh: mesh(p),
					depth: 'write',
					inputs: pictures(p),
					uniforms: [placed(p), shared],
				}),
			),
		});
		const taps = irisTaps(iris.sides, (iris.rotation * Math.PI) / 180, DOF_TAPS);
		// The largest blur in the scene.
		let most = 0;
		for (const p of pts)
			most = Math.max(most, circleOfConfusion(dof!, mat4Apply(camera.view, p)[2]) * pxScale);
		return emit.pass({
			label: label('defocus'),
			fragment: FS.dof,
			format,
			size: out,
			inputs: { u_color: near(ref), u_depth: near(depth) },
			uniforms: [
				[
					u('u_size', out.width, out.height),
					u('u_taps', ...taps.map((v, i) => (i % 2 ? -v : v))),
					u('u_tapCount', taps.length / 2),
					u('u_dof', aperture, focus, blurLevel, pxScale),
					u('u_maxR', Math.min(MAX_DOF_RADIUS * pxScale, most)),
				],
			],
		});
	}
}

/** What a member of the run draws at a frame, or null when it shows nothing. */
function memberOf(
	env: PlanEnv,
	layer: LayerPlanner,
	frame: number,
	fps: Parameters<typeof memberPlane>[2],
	camera: Parameters<typeof memberPlane>[3],
	full: Size,
): Member | null {
	const { emit } = env;
	const { clip } = layer;
	const td = clip.threeD;
	if (!td) return null;
	const at = memberPlane(clip, frame, fps, camera);
	const common = {
		material: materialAt(td.material, at.contentTime),
		draw: td.material.castsShadows !== 'only',
	};
	if (clip.kind === 'model') {
		const opacity = layer.opacityAt(frame);
		if (opacity <= 0) return null;
		const id = 'mediaId' in clip.source ? clip.source.mediaId : '';
		const loaded = env.assets.model?.(id);
		if (!loaded) {
			emit.refuse(clip.clipId, '3D model', `${THREE_D_ASSET_MISSING}: ${id}`);
			return null;
		}
		return {
			...common,
			picture: { ref: EMPTY },
			size: { width: 1, height: 1 },
			layerToPicture: [1, 0, 0, 0, 1, 0, 0, 0, 1],
			world: mat4Mul(at.world, modelToLayer(loaded.model.bounds, full)),
			solid: false,
			surfaces: null,
			opacity,
			parts: loaded.model.primitives.flatMap((p, i) => {
				if (!p.indices.length) return [];
				let m = primitives.get(p);
				if (!m) {
					m = primitiveMesh(p);
					primitives.set(p, m);
				}
				const px = loaded.textures[i];
				if (p.material.texture && !px)
					emit.refuse(clip.clipId, '3D model', 'a base colour picture could not be read');
				const texture = px
					? emit.pass({
							label: label('model-texture'),
							fragment: TEXELS_FS,
							format: 'rgba16f',
							size: px,
							inputs: { u_in: near(emit.picture(`3d-model:${id}:${i}`, px, true, () => px.data)) },
							uniforms: [[u('u_srgb', 1)]],
						})
					: EMPTY;
				return [{ mesh: m, prim: { material: p.material, texture } }];
			}),
		};
	}
	const picture = layer.picture(frame);
	if (!picture || picture.opacity <= 0) return null;
	const layerToPicture = multiplyMat3(
		picture.compToCanvas.slice(0, 9) as Mat3,
		mat3FromMat2D(at.props.matrix),
	);
	const surfaces = layerSurfacesAt(td, at.contentTime);
	const g = solidGeometryAt(clip, at.contentTime);
	const mesh = g
		? solidOf(env, layer, frame, g)
		: pictureQuad({ layerToPicture, pictureWidth: picture.width, pictureHeight: picture.height });
	return {
		...common,
		picture: { ref: picture.ref },
		size: { width: picture.width, height: picture.height },
		layerToPicture,
		world: at.world,
		solid: !!g && !!mesh,
		surfaces: surfaces.some((s) => !!s) ? surfaces : null,
		opacity: Math.min(1, Math.max(0, picture.opacity)),
		parts: mesh?.indices.length ? [{ mesh }] : [],
	};
}

/** The solid of a text or shape layer, traced from the alpha of its baked picture. */
function solidOf(env: PlanEnv, layer: LayerPlanner, frame: number, g: SolidGeometry): Mesh | null {
	const { clipId } = layer.clip;
	const o = layer.outline(frame);
	if (!o) {
		env.emit.refuse(clipId, '3D solid', 'effects or masks that change the outline of a solid layer');
		return null;
	}
	const key = `${o.bake.key}|${o.index}|${o.rect.join()}|${env.scale}|${JSON.stringify(g)}`;
	const hit = solids.get(key);
	if (hit !== undefined) return hit;
	const px = env.assets.baked?.(o.bake, o.index);
	if (!px) {
		env.emit.refuse(clipId, '3D solid', 'the picture of the layer is not known while planning');
		return null;
	}
	const bounds = inkBounds(px.data, px.width, px.height);
	const [x, y, w, h] = o.rect;
	const toLayer: Mat3 = [w / px.width, 0, x, 0, h / px.height, y, 0, 0, 1];
	const mesh = bounds ? tracedSolid(px.data, px.width, bounds, toLayer, g, env.scale) : null;
	solids.set(key, mesh);
	if (solids.size > MAX_SOLIDS) solids.delete(solids.keys().next().value!);
	return mesh;
}

/** The surfaces of the members as a table, their tint ramps as a picture, and whether light goes through any. */
function materials(list: readonly Member[]) {
	const table = new Float32Array(Math.max(1, list.length * MAX_SLOTS) * MAT_TEXELS * 4);
	const ramps: NonNullable<SurfaceState['ramp']>[] = [];
	let glassy = false;
	list.forEach((m, row) => {
		for (let slot = 0; slot < MAX_SLOTS; slot++) {
			const at = (row * MAX_SLOTS + slot) * MAT_TEXELS * 4;
			const s = m.surfaces?.[slot];
			if (!s) {
				table[at + 18] = -1;
				continue;
			}
			writeSurface(table, at, s, s.ramp && s.ramp.stops.length >= 2 ? ramps.push(s.ramp) - 1 : -1);
			table[at + 27] = 1; // physical
			if (s.transmission > 0.001 && m.draw) glassy = true;
		}
	});
	const data = new Uint8ClampedArray(RAMP_SIZE * 4 * ramps.length);
	ramps.forEach((r, i) => {
		bakeRamp(r, data, i * RAMP_SIZE * 4);
	});
	return { table, glassy, ramps: { count: ramps.length, key: JSON.stringify(ramps), data } };
}

/** The environment as the shader reads it: prefiltered by roughness and by the cosine lobe, or the image itself. */
function environmentMaps(
	{ emit, assets }: PlanEnv,
	preset: number,
	mediaId: string | null,
	media: Parameters<typeof imageSource>[2] | null,
	hdr: boolean,
): Env | null {
	const none = { prefiltered: EMPTY, irradiance: EMPTY, image: EMPTY, lod: 0 };
	const round = { mips: true, wrap: 'repeat-x' as const };
	const make = (what: string, i: number, fragment: string, s: Omit<PassSpec, 'label' | 'fragment'>) =>
		emit.pass({ label: label(`environment-${what}`, i), fragment, format: 'rgba16f', ...s });
	const size = { width: ENV_WIDTH, height: ENV_HEIGHT };
	const whole = u('u_rect', 0, 0, ENV_WIDTH, ENV_HEIGHT);
	let source: ResourceRef;
	if (mediaId && media) {
		let from: ResourceRef;
		let width: number;
		const float = media.kind === 'hdri';
		if (float) {
			const px = assets.panorama?.(mediaId);
			if (!px) {
				emit.refuse(null, '3D environment', `the HDR environment ${mediaId} could not be read`);
				return null;
			}
			width = px.width;
			from = make('texels', 0, TEXELS_FS, {
				size: px,
				inputs: { u_in: near(emit.floats(`3d-panorama:${mediaId}`, px, () => px.data)) },
				uniforms: [[u('u_srgb', 0)]],
			});
		} else {
			width = media.width ?? 1;
			from = emit.use(imageSource({ emit } as PlanEnv, mediaId, media));
			if (!hdr)
				return { ...none, image: from, lod: Math.floor(Math.log2(Math.max(1, width, media.height ?? 1))) };
		}
		source = make('copy', 0, FS.copy, {
			size,
			inputs: { u_src: { ref: from, ...round } },
			uniforms: [[whole, u('u_lod', Math.max(0, Math.log2(width / ENV_WIDTH))), u('u_srgb', float ? 0 : 1)]],
		});
	} else
		source = make('preset', preset, FS.preset, {
			size,
			inputs: {},
			uniforms: [[whole, u('u_preset', preset)]],
		});
	const inputs = { u_src: { ref: source, ...round } };
	const prefiltered = ENV_ATLAS.levels.reduce<ResourceRef>((base, [x, y, w, h], l) => {
		const region: Rect = [x - 1, y - 1, w + 2, h + 2];
		const to = { size: ENV_ATLAS, region, base, inputs };
		const rect = u('u_rect', x, y, w, h);
		return l < 2
			? make('copy', 1, FS.copy, { ...to, uniforms: [[rect, u('u_lod', l), u('u_srgb', 0)]] })
			: make('prefilter', l, FS.prefilter, {
					...to,
					uniforms: [
						[
							rect,
							u('u_rough', ENV_ROUGHNESS[l]!),
							u('u_samples', envSamples(l)),
							u('u_srcTexels', ENV_WIDTH * ENV_HEIGHT),
						],
					],
				});
	}, EMPTY);
	const irradiance = make('irradiance', 0, FS.irradiance, {
		size: ENV_IRRADIANCE_SIZE,
		inputs,
		uniforms: [[u('u_rect', 0, 0, ENV_IRRADIANCE_SIZE.width, ENV_IRRADIANCE_SIZE.height), u('u_lod', 5)]],
	});
	return { ...none, prefiltered, irradiance };
}

/** Glint light of the linear scene `src`, for the composite. */
function glints(emit: Emitter, src: ResourceRef, out: Size, p: GlintParams): ResourceRef {
	const { base, bloom, streaks, deepest } = glintPlan(p);
	const size = (level: number): Size => ({
		width: Math.max(1, Math.ceil(out.width / 2 ** level)),
		height: Math.max(1, Math.ceil(out.height / 2 ** level)),
	});
	const pass = (what: string, fragment: string, level: number, s: Pick<PassSpec, 'inputs' | 'uniforms'>) =>
		emit.pass({ label: label(`glint-${what}`), fragment, format: 'rgba16f', size: size(level), ...s });
	const mips: ResourceRef[] = [];
	mips[base] = pass('bright', BRIGHT_FS, base, {
		inputs: { u_src: near(src) },
		uniforms: [
			[u('u_threshold', Math.max(0, p.threshold)), u('u_exposure', p.exposure), u('u_factor', 2 ** base)],
		],
	});
	for (let l = base + 1; l <= deepest; l++) {
		const from = size(l - 1);
		mips[l] = pass('down', FS.down, l, {
			inputs: { u_src: { ref: mips[l - 1]! } },
			uniforms: [[u('u_texel', 1 / from.width, 1 / from.height)]],
		});
	}
	let sum: ResourceRef = EMPTY;
	const add = (ref: ResourceRef, gain: number) => {
		const k = Math.max(0, p.intensity) * gain;
		sum = emit.pass({
			label: label('glint-add'),
			fragment: FS.add,
			format: 'rgba16f',
			size: size(base),
			blend: 'add',
			base: sum,
			inputs: { u_src: { ref } },
			uniforms: [[u('u_gain', p.tint[0] * k, p.tint[1] * k, p.tint[2] * k)]],
		});
	};
	const blur = (ref: ResourceRef, level: number, sigma: number, axis: 0 | 1) => {
		const s = Math.max(0.5, sigma);
		const { width, height } = size(level);
		return pass('blur', FS.blur, level, {
			inputs: { u_src: { ref } },
			uniforms: [
				[
					u('u_sigma', s),
					u('u_radius', Math.ceil(3 * s)),
					u('u_step', axis === 0 ? 1 / width : 0, axis === 1 ? 1 / height : 0),
				],
			],
		});
	};
	for (const { sigma, gain, level } of bloom)
		add(blur(blur(mips[level]!, level, sigma, 0), level, sigma, 1), gain);
	if (streaks) {
		const { level, sigma, rays, passes, fall, gain } = streaks;
		const { width, height } = size(level);
		const peaks = pass('peaks', FS.high, level, {
			inputs: {
				u_src: { ref: mips[level]! },
				u_blurX: { ref: blur(mips[level]!, level, sigma, 0) },
				u_blurY: { ref: blur(mips[level]!, level, sigma, 1) },
			},
			uniforms: [],
		});
		for (let r = 0; r < rays; r++) {
			const a = p.angle + (r * 2 * Math.PI) / rays;
			let ray = peaks;
			for (let i = 0; i < passes; i++) {
				const stride = 4 ** i;
				ray = pass('ray', FS.streak, level, {
					inputs: { u_src: { ref: ray } },
					uniforms: [
						[
							u('u_step', (Math.cos(a) / width) * stride, (-Math.sin(a) / height) * stride),
							u('u_fall', fall ** stride),
						],
					],
				});
			}
			add(ray, gain);
		}
	}
	return sum;
}
