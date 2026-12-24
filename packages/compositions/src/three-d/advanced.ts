// three-d: the Advanced 3D renderer (docs/wp-notes/three-d.md) on the fx host's shared WebGL2 context. Where Classic
// 3D composites planes per pixel, Advanced 3D rasterises real geometry with a depth buffer and 4× multisampling:
// layers are textured quads (any corner pin), text and shape layers with Geometry Options are extruded solids
// (extrude.ts: front / back faces, bevels, walls) and everything is lit physically — Lambert diffuse plus a GGX
// microfacet specular (Smith visibility, Schlick Fresnel) whose roughness is 1 − Specular Shininess, tinted by Metal —
// with the same light falloffs and spot cones as Classic 3D. Shadows are shadow maps (spot: perspective, parallel:
// orthographic over the scene, point: six faces) filtered by Shadow Diffusion (PCF); Accepts Shadows "Only" draws a
// shadow catcher. An environment light lights diffusely from its equirectangular image (a blurred mip along the
// normal), reflects it by Reflection Intensity / Sharpness (mip by roughness, Fresnel) and can be the background.
// Transparent pixels are drawn after the opaque ones, far to near, without depth writes. The camera's depth of field
// is a screen-space gather over the depth of the nearest surface (iris polygon offsets, the same circle of confusion
// as Classic 3D).
//
// Spec 19 §9 adds a second pipeline to the same passes. A scene with physically based surfaces, models, tone mapping,
// exposure, glints, supersampling or an environment preset or HDR draws in scene-linear light on a multisampled RGBA16F
// target (`hdr-passes.ts`), or refuses with THREE_D_NEEDS_FLOAT. It shades with metal-roughness GGX, image-based light
// from a prefiltered environment, clearcoat, flakes, procedural normals, thin-film iridescence and transmission, and
// tone maps only what it drew, never the backdrop. Everything else stays on the 8-bit path, pixel for pixel.
import { advanced3d, hdr3d } from '@jasper/frame-program';
import {
	ADVANCED_MAX_LIGHTS,
	advancedSupersampling,
	type ClassicSetup,
	circleOfConfusion,
	type GlintState,
	MAX_DOF_RADIUS,
	MAX_SLOTS,
	type MaterialState,
	type Matrix4,
	type Mesh,
	type ModelMaterial,
	mat4Apply,
	mat4Invert,
	type SurfaceState,
	THREE_D_FLOAT_MESSAGE,
	THREE_D_NEEDS_FLOAT,
	type ToneMapping,
	type Vec3,
} from '@jasper/project';
import { blit, compileShader, ensureCanvas, type FxHost } from '../fx/host.ts';
import {
	buildEnvMaps,
	composite,
	downsample,
	type EnvMaps,
	type EnvSource,
	expandResolved,
	type HdrKit,
	renderGlint,
} from './hdr-passes.ts';
import type { LoadedModel } from './model-loader.ts';

const {
	bakeRamp,
	cameraClip,
	centreOf,
	clipRange,
	colMajor,
	colMajor3,
	DOF_TAPS,
	GLINT_DETAIL,
	irisTaps,
	LIGHT_TEXELS,
	layerAxes,
	linearOf,
	MAT_TEXELS,
	MESH_VS,
	meshBounds,
	normalMatrix,
	pictureQuad,
	RAMP_SIZE,
	shadowPlan,
	TILE_TEXELS,
	worldPoints,
	writeSurface,
} = advanced3d;
const { TONE_MODE } = hdr3d;

export type AdvancedMember = {
	key: string;
	picture: TexImageSource;
	pictureWidth: number;
	pictureHeight: number;
	/** Layer px → picture px (row-major 3×3, projective with a corner pin). */
	layerToPicture: readonly number[];
	/** Layer → world (row-major 4×4). */
	world: Matrix4;
	/** Extruded solid (layer px), or null for a flat layer. */
	mesh: Mesh | null;
	/** A 3D model layer: its model (drawn instead of the picture; `world` then maps model units → world). */
	model?: LoadedModel | null;
	material: MaterialState;
	/** Surfaces per mesh slot (`layerSurfacesAt`); a null slot, or none, shades with Material Options. */
	surfaces?: readonly (SurfaceState | null)[];
	opacity: number;
	/** Drawn (false: Casts Shadows "Only"). */
	draw: boolean;
};

export type AdvancedEnvironment = {
	/** An 8-bit picture, as `<img>` decodes it. */
	image?: TexImageSource;
	/** What to prefilter (spec 19 TL-075), and the key its maps are cached by. Absent: `image` on the 8-bit path. */
	source?: EnvSource;
	key?: string;
	/** Radians about the vertical axis. */
	rotation: number;
	/** Colour × intensity. */
	color: Vec3;
	background: boolean;
};

/** After shading: spec 19 TL-076, TL-077. */
export type AdvancedLook = {
	toneMapping: ToneMapping;
	/** Linear multiplier. */
	exposure: number;
	glint: GlintState | null;
	/** Render size per axis. */
	supersampling: number;
};

export type AdvancedInput = {
	setup: ClassicSetup;
	members: AdvancedMember[];
	backdrop: TexImageSource | null;
	environment: AdvancedEnvironment | null;
	/** Shadow map size (texels per side). */
	shadowMapSize: number;
	look?: AdvancedLook;
};

const FULL_VS = `#version 300 es
in vec2 a_pos;
out vec2 v_ndc;
void main() { v_ndc = a_pos; gl_Position = vec4(a_pos, 0.0, 1.0); }
`;

type GpuMesh = {
	vao: WebGLVertexArrayObject;
	buffers: WebGLBuffer[];
	bounds: [number, number, number, number];
	used: number;
};

type Progs = {
	shadow: WebGLProgram;
	main: WebGLProgram;
	depth: WebGLProgram;
	back: WebGLProgram;
	dof: WebGLProgram;
	locs: Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>;
	tex: Map<string, WebGLTexture & { __key?: string }>;
	rb: Map<string, WebGLRenderbuffer & { __key?: string }>;
	fbo: WebGLFramebuffer;
	fbo2: WebGLFramebuffer;
	shadowFbo: WebGLFramebuffer;
	quad: WebGLBuffer;
	quadVao: WebGLVertexArrayObject;
	/** GPU copies of solids, kept while the geometry does not change: a moving camera uploads nothing. */
	meshes: Map<Mesh, GpuMesh>;
	/** sRGB textures of model base colour images. */
	modelTex: Map<ImageBitmap, WebGLTexture>;
	/** Interleaved vertices of model primitives. */
	primMeshes: WeakMap<object, Mesh>;
	envs: Map<string, EnvMaps>;
	hdrProgs: Map<string, WebGLProgram>;
	kit: HdrKit | null;
	frame: number;
};
const cache = new WeakMap<WebGL2RenderingContext, Progs>();

/** Solids kept on the GPU, and how many frames one may go unused. */
const MAX_GPU_MESHES = 48;
const GPU_MESH_FRAMES = 300;
/** Environments kept prefiltered. */
const MAX_ENVS = 6;
const MAX_MODEL_TEXTURES = 64;

function link(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string, label: string): WebGLProgram {
	const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
	if (typeof vs === 'string') throw new Error(`WEBGL_UNAVAILABLE: Advanced 3D ${label} vertex shader: ${vs}`);
	const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
	if (typeof fs === 'string') throw new Error(`WEBGL_UNAVAILABLE: Advanced 3D ${label} shader: ${fs}`);
	const p = gl.createProgram()!;
	gl.attachShader(p, vs);
	gl.attachShader(p, fs);
	gl.bindAttribLocation(p, 0, 'a_pos');
	gl.linkProgram(p);
	gl.deleteShader(vs);
	gl.deleteShader(fs);
	if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost())
		throw new Error(`WEBGL_UNAVAILABLE: Advanced 3D ${label} link: ${gl.getProgramInfoLog(p) ?? ''}`);
	return p;
}

function progs(gl: WebGL2RenderingContext): Progs {
	let p = cache.get(gl);
	if (p) return p;
	const quad = gl.createBuffer()!;
	gl.bindBuffer(gl.ARRAY_BUFFER, quad);
	gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
	const quadVao = gl.createVertexArray()!;
	gl.bindVertexArray(quadVao);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
	gl.bindVertexArray(null);
	gl.bindBuffer(gl.ARRAY_BUFFER, null);
	p = {
		shadow: link(gl, MESH_VS, advanced3d.SHADOW_FS, 'shadow'),
		main: link(gl, MESH_VS, advanced3d.mainFs('both'), 'surface'),
		depth: link(gl, MESH_VS, advanced3d.DEPTH_FS, 'depth'),
		back: link(gl, FULL_VS, advanced3d.backFs(false), 'background'),
		dof: link(gl, FULL_VS, advanced3d.DOF_FS, 'depth of field'),
		locs: new Map(),
		tex: new Map(),
		rb: new Map(),
		fbo: gl.createFramebuffer()!,
		fbo2: gl.createFramebuffer()!,
		shadowFbo: gl.createFramebuffer()!,
		quad,
		quadVao,
		meshes: new Map(),
		modelTex: new Map(),
		primMeshes: new WeakMap(),
		envs: new Map(),
		hdrProgs: new Map(),
		kit: null,
		frame: 0,
	};
	cache.set(gl, p);
	return p;
}

function kitOf(gl: WebGL2RenderingContext, ps: Progs): HdrKit {
	if (ps.kit) return ps.kit;
	const vertex = FULL_VS;
	ps.kit = {
		gl,
		fbo: ps.fbo2,
		quad: ps.quadVao,
		target: (name, w, h, mips = 1) => tex2d(gl, ps, name, w, h, 'rgba16f', mips),
		program: (key, fragment) => {
			let p = ps.hdrProgs.get(key);
			if (!p) {
				p = link(gl, vertex, fragment, key);
				ps.hdrProgs.set(key, p);
			}
			return p;
		},
		uniform: (prog, name) => U(gl, ps, prog, name),
	};
	return ps.kit;
}

function U(
	gl: WebGL2RenderingContext,
	ps: Progs,
	prog: WebGLProgram,
	name: string,
): WebGLUniformLocation | null {
	let m = ps.locs.get(prog);
	if (!m) {
		m = new Map();
		ps.locs.set(prog, m);
	}
	if (!m.has(name)) m.set(name, gl.getUniformLocation(prog, name));
	return m.get(name)!;
}

type TexFmt = 'rgba8' | 'r32f' | 'rgba32f' | 'rgba16f' | 'depth24';
function tex2d(
	gl: WebGL2RenderingContext,
	ps: Progs,
	name: string,
	w: number,
	h: number,
	fmt: TexFmt,
	mips = 1,
): WebGLTexture {
	const key = `${w}x${h}:${fmt}:${mips}`;
	let t = ps.tex.get(name);
	if (t && t.__key === key) return t;
	if (t) gl.deleteTexture(t);
	t = gl.createTexture()! as WebGLTexture & { __key?: string };
	gl.bindTexture(gl.TEXTURE_2D, t);
	const filter = fmt === 'rgba8' || fmt === 'rgba16f' ? gl.LINEAR : gl.NEAREST;
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mips > 1 ? gl.LINEAR_MIPMAP_LINEAR : filter);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	if (fmt === 'rgba16f') gl.texStorage2D(gl.TEXTURE_2D, mips, gl.RGBA16F, w, h);
	else if (fmt === 'rgba8')
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
	else if (fmt === 'r32f') gl.texImage2D(gl.TEXTURE_2D, 0, gl.R32F, w, h, 0, gl.RED, gl.FLOAT, null);
	else if (fmt === 'rgba32f') gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
	else
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT24, w, h, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
	t.__key = key;
	ps.tex.set(name, t);
	return t;
}

function renderbuffer(
	gl: WebGL2RenderingContext,
	ps: Progs,
	name: string,
	w: number,
	h: number,
	fmt: number,
	samples: number,
): WebGLRenderbuffer {
	const key = `${w}x${h}:${fmt}:${samples}`;
	let r = ps.rb.get(name);
	if (r && r.__key === key) return r;
	if (r) gl.deleteRenderbuffer(r);
	r = gl.createRenderbuffer()! as WebGLRenderbuffer & { __key?: string };
	gl.bindRenderbuffer(gl.RENDERBUFFER, r);
	gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, fmt, w, h);
	r.__key = key;
	ps.rb.set(name, r);
	return r;
}

function uploadPicture(gl: WebGL2RenderingContext, t: WebGLTexture, src: TexImageSource): void {
	gl.bindTexture(gl.TEXTURE_2D, t);
	gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
	gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
	gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, src);
	gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

type Prepared = {
	member: AdvancedMember;
	mesh: Mesh;
	centre: Vec3;
	vao: WebGLVertexArrayObject;
	/** Buffers to delete after the frame (picture quads; solids stay cached). */
	buffers: WebGLBuffer[];
	count: number;
	tex: WebGLTexture;
	bounds: [number, number, number, number];
	/** First row of this member's surfaces in the material table. */
	matBase: number;
	/** A model primitive: its material and base colour texture. */
	prim?: { material: ModelMaterial; tex: WebGLTexture | null };
};

/** The vertices of a model primitive, interleaved once. */
function primitiveMesh(ps: Progs, p: LoadedModel['model']['primitives'][number]): Mesh {
	let mesh = ps.primMeshes.get(p);
	if (!mesh) {
		mesh = advanced3d.primitiveMesh(p);
		ps.primMeshes.set(p, mesh);
	}
	return mesh;
}

/**
 * Renders a 3D run with Advanced 3D into `out` (the output size). Throws `WEBGL_UNAVAILABLE` on a lost context or a
 * missing capability.
 */
export function renderAdvancedGL(h: FxHost, input: AdvancedInput, out: CanvasRenderingContext2D): void {
	const { gl } = h;
	if (h.lost || gl.isContextLost()) throw new Error('WEBGL_UNAVAILABLE: the GPU context is lost');
	const ps = progs(gl);
	const { setup } = input;
	const W = Math.max(1, Math.round(setup.width));
	const H = Math.max(1, Math.round(setup.height));
	const cam = setup.camera;
	const draft = !!setup.draft;
	const lights = draft
		? []
		: setup.lights.filter((l) => l.type !== 'environment').slice(0, ADVANCED_MAX_LIGHTS);
	const look: AdvancedLook = input.look ?? {
		toneMapping: 'none',
		exposure: 1,
		glint: null,
		supersampling: 1,
	};
	const surfaced = input.members.some((m) => m.surfaces?.some((s) => !!s));
	const physical = surfaced || input.members.some((m) => m.model);
	const wantHdr =
		physical ||
		look.toneMapping !== 'none' ||
		look.exposure !== 1 ||
		!!look.glint ||
		look.supersampling > 1 ||
		!!input.environment?.source;
	if (wantHdr && !h.floatTargets) throw new Error(`${THREE_D_NEEDS_FLOAT}: ${THREE_D_FLOAT_MESSAGE}`);
	const hdr = wantHdr;
	// A physical surface with no environment light reflects the neutral studio: metal without one would be black. Models
	// do not: a model is lit by the sequence's lights, as it always was.
	const env: AdvancedEnvironment | null = draft
		? null
		: (input.environment ??
			(surfaced
				? {
						source: { kind: 'preset', preset: 0 },
						key: 'preset:0',
						rotation: 0,
						color: [1, 1, 1],
						background: false,
					}
				: null));
	const envSource: EnvSource | null = hdr
		? (env?.source ?? (env?.image ? { kind: 'image', image: env.image } : null))
		: null;
	const envKey = env?.key ?? null;
	const k = hdr
		? advancedSupersampling(look.supersampling, W, H, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number)
		: 1;
	const RW = W * k;
	const RH = H * k;
	ps.frame++;
	gl.disable(gl.SCISSOR_TEST);
	gl.disable(gl.CULL_FACE);
	gl.disable(gl.BLEND);

	// 1. geometry (VAOs), pictures and the material table
	const prepared: Prepared[] = [];
	/** A solid's VAO: kept while the mesh object lives, so a frame that only moves the camera uploads nothing. */
	const cached = (mesh: Mesh) => {
		let g = ps.meshes.get(mesh);
		if (!g) {
			const { vao, buffers } = upload(mesh, gl.STATIC_DRAW);
			g = { vao, buffers, bounds: meshBounds(mesh), used: ps.frame };
			ps.meshes.set(mesh, g);
		}
		g.used = ps.frame;
		return g;
	};
	const upload = (mesh: Mesh, usage: number = gl.STREAM_DRAW) => {
		const vao = gl.createVertexArray()!;
		gl.bindVertexArray(vao);
		const vb = gl.createBuffer()!;
		gl.bindBuffer(gl.ARRAY_BUFFER, vb);
		gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, usage);
		const S = 36;
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 3, gl.FLOAT, false, S, 0);
		gl.enableVertexAttribArray(1);
		gl.vertexAttribPointer(1, 3, gl.FLOAT, false, S, 12);
		gl.enableVertexAttribArray(2);
		gl.vertexAttribPointer(2, 2, gl.FLOAT, false, S, 24);
		gl.enableVertexAttribArray(3);
		gl.vertexAttribPointer(3, 1, gl.FLOAT, false, S, 32);
		const ib = gl.createBuffer()!;
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, usage);
		gl.bindVertexArray(null);
		return { vao, buffers: [vb, ib] };
	};
	const matRows = Math.max(1, input.members.length * MAX_SLOTS);
	const matData = new Float32Array(matRows * MAT_TEXELS * 4);
	const ramps: NonNullable<SurfaceState['ramp']>[] = [];
	let transmissive = false;
	input.members.forEach((m, i) => {
		const t = tex2d(gl, ps, `pic${i}`, 1, 1, 'rgba8');
		uploadPicture(gl, t, m.picture);
		// The picture texture is re-specified per frame: forget its cached size key.
		(t as { __key?: string }).__key = undefined;
		const matBase = i * MAX_SLOTS;
		m.surfaces?.slice(0, MAX_SLOTS).forEach((s, slot) => {
			if (!s) return;
			let row = -1;
			if (s.ramp && s.ramp.stops.length >= 2) {
				row = ramps.indexOf(s.ramp);
				if (row < 0) row = ramps.push(s.ramp) - 1;
			}
			writeSurface(matData, (matBase + slot) * MAT_TEXELS * 4, s, row);
			matData[(matBase + slot) * MAT_TEXELS * 4 + 27] = 1; // physical
			if (s.transmission > 0.001 && m.draw) transmissive = true;
		});
		for (let slot = 0; slot < MAX_SLOTS; slot++)
			if (!m.surfaces?.[slot]) matData[(matBase + slot) * MAT_TEXELS * 4 + 18] = -1;
		if (m.model) {
			m.model.model.primitives.forEach((p, k) => {
				const mesh = primitiveMesh(ps, p);
				if (mesh.indices.length === 0) return;
				const img = m.model!.textures[k];
				let ptex: WebGLTexture | null = null;
				if (img) {
					ptex = ps.modelTex.get(img) ?? null;
					if (!ptex) {
						if (ps.modelTex.size >= MAX_MODEL_TEXTURES) {
							const [first] = ps.modelTex;
							gl.deleteTexture(first![1]);
							ps.modelTex.delete(first![0]);
						}
						ptex = gl.createTexture()!;
						ps.modelTex.set(img, ptex);
						gl.bindTexture(gl.TEXTURE_2D, ptex);
						gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
						gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
						// glTF base colour textures are sRGB: an sRGB format reads them as linear light, mips included.
						gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
						gl.generateMipmap(gl.TEXTURE_2D);
						gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
						gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
						gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
						gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
					}
				}
				const g = cached(mesh);
				prepared.push({
					member: m,
					mesh,
					centre: centreOf(worldPoints(m.world, mesh)),
					vao: g.vao,
					buffers: [],
					count: mesh.indices.length,
					tex: t,
					bounds: g.bounds,
					matBase,
					prim: { material: p.material, tex: ptex },
				});
			});
			return;
		}
		const mesh = m.mesh ?? pictureQuad(m);
		if (!mesh || mesh.indices.length === 0) return;
		if (m.mesh) {
			const g = cached(mesh);
			prepared.push({
				member: m,
				mesh,
				centre: centreOf(worldPoints(m.world, mesh)),
				vao: g.vao,
				buffers: [],
				count: mesh.indices.length,
				tex: t,
				bounds: g.bounds,
				matBase,
			});
			return;
		}
		const { vao, buffers } = upload(mesh);
		prepared.push({
			member: m,
			mesh,
			centre: centreOf(worldPoints(m.world, mesh)),
			vao,
			buffers,
			count: mesh.indices.length,
			tex: t,
			bounds: meshBounds(mesh),
			matBase,
		});
	});
	gl.bindVertexArray(null);
	gl.bindBuffer(gl.ARRAY_BUFFER, null);
	gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
	// Solids that stopped being drawn leave the GPU.
	if (ps.meshes.size > MAX_GPU_MESHES)
		for (const [mesh, g] of ps.meshes)
			if (ps.frame - g.used > GPU_MESH_FRAMES || ps.meshes.size > MAX_GPU_MESHES * 2) {
				if (g.used === ps.frame) continue;
				gl.deleteVertexArray(g.vao);
				for (const b of g.buffers) gl.deleteBuffer(b);
				ps.meshes.delete(mesh);
			}
	const allPts = prepared.flatMap((p) => worldPoints(p.member.world, p.mesh));

	const bindMember = (prog: WebGLProgram, p: Prepared, unit: number) => {
		const m = p.member;
		gl.uniformMatrix4fv(U(gl, ps, prog, 'u_world'), false, colMajor(m.world));
		gl.uniformMatrix3fv(U(gl, ps, prog, 'u_normalMat'), false, colMajor3(normalMatrix(m.world)));
		gl.uniformMatrix3fv(U(gl, ps, prog, 'u_l2p'), false, colMajor3(m.layerToPicture as number[]));
		gl.uniform2f(U(gl, ps, prog, 'u_picSize'), m.pictureWidth, m.pictureHeight);
		gl.uniform1f(U(gl, ps, prog, 'u_opacity'), m.opacity);
		gl.uniform1i(U(gl, ps, prog, 'u_solid'), m.mesh ? 1 : 0);
		gl.activeTexture(gl.TEXTURE0 + unit);
		gl.bindTexture(gl.TEXTURE_2D, p.tex);
		gl.uniform1i(U(gl, ps, prog, 'u_pic'), unit);
		const mat = p.prim?.material;
		gl.uniform1i(U(gl, ps, prog, 'u_model'), mat ? 1 : 0);
		if (mat) {
			gl.uniform4f(
				U(gl, ps, prog, 'u_baseColor'),
				mat.baseColor[0],
				mat.baseColor[1],
				mat.baseColor[2],
				mat.baseColor[3],
			);
			gl.uniform1i(U(gl, ps, prog, 'u_hasBaseTex'), p.prim!.tex ? 1 : 0);
			gl.uniform1i(
				U(gl, ps, prog, 'u_alphaMode'),
				mat.alphaMode === 'BLEND' ? 2 : mat.alphaMode === 'MASK' ? 1 : 0,
			);
			gl.uniform1f(U(gl, ps, prog, 'u_alphaCutoff'), mat.alphaCutoff);
			gl.uniform2f(
				U(gl, ps, prog, 'u_mr'),
				Math.min(1, Math.max(0, mat.metallic)),
				Math.min(1, Math.max(0, mat.roughness)),
			);
			gl.uniform3f(U(gl, ps, prog, 'u_emissive'), mat.emissive[0], mat.emissive[1], mat.emissive[2]);
		}
		gl.activeTexture(gl.TEXTURE0 + unit + 5);
		gl.bindTexture(gl.TEXTURE_2D, p.prim?.tex ?? p.tex);
		gl.uniform1i(U(gl, ps, prog, 'u_baseTex'), unit + 5);
	};
	const draw = (p: Prepared) => {
		gl.bindVertexArray(p.vao);
		gl.drawElements(gl.TRIANGLES, p.count, gl.UNSIGNED_INT, 0);
	};
	const setSceneUniforms = (prog: WebGLProgram) => {
		gl.uniform1i(U(gl, ps, prog, 'u_hdr'), hdr ? 1 : 0);
		gl.uniform1f(U(gl, ps, prog, 'u_exposure'), look.exposure);
	};

	// 2. shadow maps
	const S = Math.max(256, Math.min(4096, Math.round(input.shadowMapSize || 1024)));
	const { tiles, lightTexels, tileTexels } = shadowPlan(lights, allPts, S);
	const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
	const cols = Math.max(1, Math.min(tiles.length, Math.floor(maxTex / S)));
	const rows = Math.max(1, Math.ceil(tiles.length / cols));
	const atlasW = cols * S;
	const atlasH = rows * S;
	if (atlasH > maxTex)
		throw new Error(
			`THREE_D_TOO_LARGE: ${tiles.length} shadow maps of ${S}² do not fit a ${maxTex}² texture`,
		);
	const shadowAtlas = tex2d(gl, ps, 'shadowAtlas', atlasW, atlasH, 'depth24');
	if (tiles.length > 0) {
		gl.bindFramebuffer(gl.FRAMEBUFFER, ps.shadowFbo);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadowAtlas, 0);
		gl.drawBuffers([gl.NONE]);
		gl.readBuffer(gl.NONE);
		gl.viewport(0, 0, atlasW, atlasH);
		gl.depthMask(true);
		gl.clearDepth(1);
		gl.clear(gl.DEPTH_BUFFER_BIT);
		gl.enable(gl.DEPTH_TEST);
		gl.depthFunc(gl.LESS);
		gl.enable(gl.POLYGON_OFFSET_FILL);
		gl.polygonOffset(1.5, 4);
		const prog = ps.shadow;
		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
		gl.useProgram(prog);
		const casters = prepared.filter((p) => p.member.material.castsShadows !== 0);
		tiles.forEach((t, k) => {
			gl.viewport((k % cols) * S, Math.floor(k / cols) * S, S, S);
			gl.uniformMatrix4fv(U(gl, ps, prog, 'u_viewProj'), false, colMajor(t.vp));
			for (const p of casters) {
				bindMember(prog, p, 0);
				draw(p);
			}
		});
		gl.disable(gl.POLYGON_OFFSET_FILL);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, null, 0);
	}
	const tileTex = tex2d(gl, ps, 'tiles', TILE_TEXELS, Math.max(1, tiles.length), 'rgba32f');
	gl.bindTexture(gl.TEXTURE_2D, tileTex);
	gl.texSubImage2D(
		gl.TEXTURE_2D,
		0,
		0,
		0,
		TILE_TEXELS,
		Math.max(1, tiles.length),
		gl.RGBA,
		gl.FLOAT,
		tileTexels,
	);
	const lightTex = tex2d(gl, ps, 'lights', LIGHT_TEXELS, Math.max(1, lights.length), 'rgba32f');
	gl.bindTexture(gl.TEXTURE_2D, lightTex);
	gl.texSubImage2D(
		gl.TEXTURE_2D,
		0,
		0,
		0,
		LIGHT_TEXELS,
		Math.max(1, lights.length),
		gl.RGBA,
		gl.FLOAT,
		lightTexels,
	);

	// 3. environment
	let envTex: WebGLTexture | null = null;
	let irrTex: WebGLTexture | null = null;
	let envLod = 0;
	if (env && hdr) {
		if (envSource) {
			const key = envKey ?? 'image';
			let maps = ps.envs.get(key);
			if (!maps) {
				maps = buildEnvMaps(kitOf(gl, ps), envSource);
				ps.envs.set(key, maps);
				if (ps.envs.size > MAX_ENVS) {
					const [first] = ps.envs;
					gl.deleteTexture(first![1].radiance);
					gl.deleteTexture(first![1].irradiance);
					ps.envs.delete(first![0]);
				}
			}
			envTex = maps.radiance;
			irrTex = maps.irradiance;
		}
	} else if (env?.image) {
		envTex = tex2d(gl, ps, 'env', 1, 1, 'rgba8');
		gl.bindTexture(gl.TEXTURE_2D, envTex);
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, env.image);
		gl.generateMipmap(gl.TEXTURE_2D);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
		(envTex as { __key?: string }).__key = undefined;
		const iw = (env.image as { width: number }).width;
		const ih = (env.image as { height: number }).height;
		envLod = Math.floor(Math.log2(Math.max(1, iw, ih)));
	}

	// 4. the main pass: multisampled colour + depth
	const [near, far] = clipRange(cam, allPts);
	const viewProj = cameraClip(cam, setup.frame, near, far);
	const colorFormat = hdr ? gl.RGBA16F : gl.RGBA8;
	// A float format may multisample less than the context's maximum.
	const formatSamples = gl.getInternalformatParameter(
		gl.RENDERBUFFER,
		colorFormat,
		gl.SAMPLES,
	) as Int32Array | null;
	const samples = Math.max(
		1,
		Math.min(k > 1 ? 2 : 4, gl.getParameter(gl.MAX_SAMPLES) as number, formatSamples?.[0] ?? 4),
	);
	const colorRb = renderbuffer(gl, ps, 'color', RW, RH, colorFormat, samples);
	const depthRb = renderbuffer(gl, ps, 'depth', RW, RH, gl.DEPTH_COMPONENT24, samples);
	const transRb = transmissive ? renderbuffer(gl, ps, 'colorTrans', RW, RH, gl.RGBA16F, samples) : null;
	gl.bindFramebuffer(gl.FRAMEBUFFER, ps.fbo);
	gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorRb);
	gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.RENDERBUFFER, transRb);
	gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb);
	if (transRb) {
		gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
		gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
	}
	gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
	gl.readBuffer(gl.COLOR_ATTACHMENT0);
	gl.viewport(0, 0, RW, RH);
	gl.clearColor(0, 0, 0, 0);
	gl.clearDepth(1);
	gl.depthMask(true);
	gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
	// Background: the composite below the run, then the environment when it is the background. In linear light the
	// backdrop stays out of the scene: it is composited under the tone mapped result, so the tone curve never touches it.
	gl.disable(gl.DEPTH_TEST);
	// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
	gl.useProgram(ps.back);
	gl.bindVertexArray(ps.quadVao);
	gl.uniform1i(U(gl, ps, ps.back, 'u_hdr'), hdr ? 1 : 0);
	gl.uniform1f(U(gl, ps, ps.back, 'u_exposure'), look.exposure);
	let back: WebGLTexture | null = null;
	if (input.backdrop) {
		back = tex2d(gl, ps, 'backdrop', 1, 1, 'rgba8');
		uploadPicture(gl, back, input.backdrop);
		(back as { __key?: string }).__key = undefined;
	}
	if (back && !hdr) {
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, back);
		gl.uniform1i(U(gl, ps, ps.back, 'u_back'), 0);
		gl.uniform1i(U(gl, ps, ps.back, 'u_mode'), 0);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}
	if (env?.background && envTex) {
		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, envTex);
		gl.uniform1i(U(gl, ps, ps.back, 'u_env'), 1);
		gl.uniform1i(U(gl, ps, ps.back, 'u_mode'), 1);
		gl.uniformMatrix4fv(
			U(gl, ps, ps.back, 'u_invViewProj'),
			false,
			colMajor(mat4Invert(viewProj) ?? viewProj),
		);
		gl.uniform3f(U(gl, ps, ps.back, 'u_eye'), cam.eye[0], cam.eye[1], cam.eye[2]);
		gl.uniform3f(U(gl, ps, ps.back, 'u_fwd'), cam.view[8]!, cam.view[9]!, cam.view[10]!);
		gl.uniform1i(U(gl, ps, ps.back, 'u_ortho'), cam.ortho ? 1 : 0);
		gl.uniform4f(U(gl, ps, ps.back, 'u_envColor'), env.color[0], env.color[1], env.color[2], env.rotation);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	}
	const prog = ps.main;
	// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
	gl.useProgram(prog);
	gl.uniformMatrix4fv(U(gl, ps, prog, 'u_viewProj'), false, colMajor(viewProj));
	gl.uniform3f(U(gl, ps, prog, 'u_eye'), cam.eye[0], cam.eye[1], cam.eye[2]);
	gl.uniform3f(U(gl, ps, prog, 'u_fwd'), cam.view[8]!, cam.view[9]!, cam.view[10]!);
	gl.uniform1i(U(gl, ps, prog, 'u_ortho'), cam.ortho ? 1 : 0);
	gl.uniform1i(U(gl, ps, prog, 'u_lightCount'), lights.length);
	gl.uniform1i(U(gl, ps, prog, 'u_lights'), 1);
	gl.uniform1i(U(gl, ps, prog, 'u_shadowAtlas'), 2);
	gl.uniform1i(U(gl, ps, prog, 'u_tiles'), 3);
	gl.uniform3f(U(gl, ps, prog, 'u_atlas'), S, cols, atlasW);
	gl.uniform1i(U(gl, ps, prog, 'u_env'), 4);
	gl.uniform1i(U(gl, ps, prog, 'u_hasEnv'), envTex ? 1 : 0);
	gl.uniform4f(
		U(gl, ps, prog, 'u_envColor'),
		env?.color[0] ?? 0,
		env?.color[1] ?? 0,
		env?.color[2] ?? 0,
		env?.rotation ?? 0,
	);
	gl.uniform1f(U(gl, ps, prog, 'u_envLod'), envLod);
	gl.uniform1i(U(gl, ps, prog, 'u_irr'), 11);
	const matTex = tex2d(gl, ps, 'materials', MAT_TEXELS, matRows, 'rgba32f');
	gl.bindTexture(gl.TEXTURE_2D, matTex);
	gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, MAT_TEXELS, matRows, gl.RGBA, gl.FLOAT, matData);
	gl.uniform1i(U(gl, ps, prog, 'u_mats'), 12);
	const rampTex = tex2d(gl, ps, 'ramps', RAMP_SIZE, Math.max(1, ramps.length), 'rgba8');
	gl.bindTexture(gl.TEXTURE_2D, rampTex);
	if (ramps.length) {
		const data = new Uint8Array(RAMP_SIZE * 4 * ramps.length);
		ramps.forEach((r, i) => {
			bakeRamp(r, data, i * RAMP_SIZE * 4);
		});
		gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, RAMP_SIZE, ramps.length, gl.RGBA, gl.UNSIGNED_BYTE, data);
	}
	gl.uniform1i(U(gl, ps, prog, 'u_ramps'), 13);
	gl.uniform1f(U(gl, ps, prog, 'u_rampRows'), Math.max(1, ramps.length));
	gl.uniform2f(U(gl, ps, prog, 'u_targetSize'), RW, RH);
	gl.uniform1f(U(gl, ps, prog, 'u_zoomPx'), (cam.zoom * RW) / Math.max(1, setup.frame.width));
	setSceneUniforms(prog);
	/** The scene's textures on their units: the passes between the main passes use the low units. */
	const bindScene = () => {
		for (const [unit, t] of [
			[1, lightTex],
			[2, shadowAtlas],
			[3, tileTex],
			[4, envTex ?? lightTex],
			[11, irrTex ?? lightTex],
			[12, matTex],
			[13, rampTex],
		] as const) {
			gl.activeTexture(gl.TEXTURE0 + unit);
			gl.bindTexture(gl.TEXTURE_2D, t);
		}
	};
	bindScene();
	const sceneLit = lights.length > 0 || !!envTex;
	const setMaterial = (p: Prepared) => {
		const m = p.member.material;
		gl.uniform1i(U(gl, ps, prog, 'u_lit'), sceneLit && m.acceptsLights ? 1 : 0);
		gl.uniform4f(U(gl, ps, prog, 'u_m0'), m.ambient, m.diffuse, m.specular, m.shininess);
		gl.uniform4f(U(gl, ps, prog, 'u_m1'), m.metal, m.reflection, m.reflectionSharpness, m.acceptsShadows);
		gl.uniform1i(U(gl, ps, prog, 'u_matBase'), p.matBase);
		gl.uniform4f(U(gl, ps, prog, 'u_bounds'), p.bounds[0], p.bounds[1], p.bounds[2], p.bounds[3]);
		const [ax, ay] = layerAxes(p.member.world);
		gl.uniform3f(U(gl, ps, prog, 'u_axisX'), ax[0], ax[1], ax[2]);
		gl.uniform3f(U(gl, ps, prog, 'u_axisY'), ay[0], ay[1], ay[2]);
	};
	const drawn = prepared.filter((p) => p.member.draw);
	gl.enable(gl.DEPTH_TEST);
	gl.depthFunc(gl.LEQUAL);
	// Opaque pixels, in stack order (coplanar layers: the upper one wins).
	gl.depthMask(true);
	gl.uniform1i(U(gl, ps, prog, 'u_pass'), 0);
	for (const p of drawn) {
		bindMember(prog, p, 0);
		setMaterial(p);
		draw(p);
	}
	// Transparent pixels far → near, blended, no depth writes.
	const depthOf = (p: Prepared) => mat4Apply(cam.view, p.centre)[2];
	const sorted = [...drawn].sort((a, b) => depthOf(b) - depthOf(a));
	gl.depthMask(false);
	gl.enable(gl.BLEND);
	gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
	gl.uniform1i(U(gl, ps, prog, 'u_pass'), 1);
	for (const p of sorted) {
		bindMember(prog, p, 0);
		setMaterial(p);
		draw(p);
	}
	gl.disable(gl.BLEND);
	gl.depthMask(true);
	gl.bindVertexArray(null);

	// 5. resolve
	const kit = hdr ? kitOf(gl, ps) : null;
	const resolveTo = (attachment: number, dst: WebGLTexture) => {
		gl.bindFramebuffer(gl.READ_FRAMEBUFFER, ps.fbo);
		gl.readBuffer(attachment);
		gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, ps.fbo2);
		gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, 0);
		gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
		gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
		gl.blitFramebuffer(0, 0, RW, RH, 0, 0, RW, RH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
		gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
		gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
	};
	/** The expanded (premultiplied linear) scene so far, at the output size. */
	const sceneLinear = (name: string) => {
		const raw = kit!.target(`${name}:raw`, RW, RH);
		resolveTo(gl.COLOR_ATTACHMENT0, raw);
		const full = kit!.target(`${name}:full`, RW, RH);
		expandResolved(kit!, raw, full, RW, RH, look.exposure);
		if (k === 1) return full;
		const out = kit!.target(name, W, H);
		downsample(kit!, full, RH, out, W, H, k, name);
		return out;
	};
	if (kit && transmissive) {
		// What the glass sees: the opaque scene, tone mapped, over the backdrop, in linear light; blurred levels for rough glass.
		const scene = sceneLinear('glassScene');
		const mips = Math.floor(Math.log2(Math.max(RW, RH))) + 1;
		const transBack = kit.target('transBack', RW, RH, mips);
		composite(
			kit,
			{
				scene,
				trans: null,
				glint: null,
				backdrop: back,
				mode: TONE_MODE[look.toneMapping],
				exposure: look.exposure,
			},
			RW,
			RH,
			transBack,
		);
		gl.bindTexture(gl.TEXTURE_2D, transBack);
		gl.generateMipmap(gl.TEXTURE_2D);
		gl.bindFramebuffer(gl.FRAMEBUFFER, ps.fbo);
		gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
		gl.viewport(0, 0, RW, RH);
		gl.enable(gl.DEPTH_TEST);
		gl.depthFunc(gl.LEQUAL);
		gl.depthMask(true);
		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
		gl.useProgram(prog);
		bindScene();
		gl.activeTexture(gl.TEXTURE14);
		gl.bindTexture(gl.TEXTURE_2D, transBack);
		gl.uniform1i(U(gl, ps, prog, 'u_transBack'), 14);
		gl.uniform1i(U(gl, ps, prog, 'u_pass'), 2);
		for (const p of drawn) {
			bindMember(prog, p, 0);
			setMaterial(p);
			draw(p);
		}
		gl.bindVertexArray(null);
		gl.disable(gl.DEPTH_TEST);
		gl.bindFramebuffer(gl.FRAMEBUFFER, ps.fbo);
		gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
	}
	const resolved = hdr ? sceneLinear('scene') : tex2d(gl, ps, 'resolved', W, H, 'rgba8');
	if (!hdr) resolveTo(gl.COLOR_ATTACHMENT0, resolved);
	let transResolved: WebGLTexture | null = null;
	if (kit && transRb) {
		const raw = kit.target('sceneTrans:raw', RW, RH);
		resolveTo(gl.COLOR_ATTACHMENT1, raw);
		if (k === 1) transResolved = raw;
		else {
			transResolved = kit.target('sceneTrans', W, H);
			downsample(kit, raw, RH, transResolved, W, H, k, 'sceneTrans');
		}
	}

	// 6. depth of field (screen space) or a plain copy, into the shared canvas
	const dof = draft ? null : cam.dof;
	let depthTex: WebGLTexture | null = null;
	if (dof && drawn.length) {
		if (!h.floatTargets)
			throw new Error(
				'WEBGL_UNAVAILABLE: depth of field needs float render targets (EXT_color_buffer_float)',
			);
		depthTex = tex2d(gl, ps, 'viewDepth', W, H, 'r32f');
		const depthRb1 = renderbuffer(gl, ps, 'depth1', W, H, gl.DEPTH_COMPONENT24, 0);
		gl.bindFramebuffer(gl.FRAMEBUFFER, ps.fbo2);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, depthTex, 0);
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depthRb1);
		gl.viewport(0, 0, W, H);
		gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
		gl.clear(gl.DEPTH_BUFFER_BIT);
		gl.enable(gl.DEPTH_TEST);
		gl.depthFunc(gl.LESS);
		const dp = ps.depth;
		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
		gl.useProgram(dp);
		gl.uniformMatrix4fv(U(gl, ps, dp, 'u_viewProj'), false, colMajor(viewProj));
		gl.uniform3f(U(gl, ps, dp, 'u_eye'), cam.eye[0], cam.eye[1], cam.eye[2]);
		gl.uniform3f(U(gl, ps, dp, 'u_fwd'), cam.view[8]!, cam.view[9]!, cam.view[10]!);
		for (const p of drawn) {
			bindMember(dp, p, 0);
			draw(p);
		}
		gl.bindVertexArray(null);
		gl.disable(gl.DEPTH_TEST);
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
	}
	ensureCanvas(h, W, H);
	// Linear light: the depth of field goes into a float target, the composite to the canvas after it.
	const dofOut = kit ? kit.target('sceneDof', W, H) : null;
	gl.bindFramebuffer(gl.FRAMEBUFFER, dofOut ? ps.fbo2 : null);
	if (dofOut) {
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dofOut, 0);
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
		gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
	}
	gl.viewport(0, 0, W, H);
	gl.disable(gl.DEPTH_TEST);
	const fp = ps.dof;
	// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
	gl.useProgram(fp);
	gl.activeTexture(gl.TEXTURE0);
	gl.bindTexture(gl.TEXTURE_2D, resolved);
	gl.uniform1i(U(gl, ps, fp, 'u_color'), 0);
	gl.activeTexture(gl.TEXTURE1);
	gl.bindTexture(gl.TEXTURE_2D, depthTex ?? resolved);
	gl.uniform1i(U(gl, ps, fp, 'u_depth'), 1);
	gl.uniform2f(U(gl, ps, fp, 'u_size'), W, H);
	const scale = W / Math.max(1, setup.frame.width);
	if (dof && depthTex) {
		const taps = irisTaps(dof.iris.sides, (dof.iris.rotation * Math.PI) / 180, DOF_TAPS);
		gl.uniform2fv(U(gl, ps, fp, 'u_taps'), new Float32Array(taps));
		gl.uniform1i(U(gl, ps, fp, 'u_tapCount'), taps.length / 2);
		gl.uniform4f(U(gl, ps, fp, 'u_dof'), dof.aperture, dof.focus, dof.blurLevel, scale);
		// Largest blur radius in the scene (output px).
		let maxR = 0;
		for (const p of allPts) maxR = Math.max(maxR, circleOfConfusion(dof, mat4Apply(cam.view, p)[2]) * scale);
		gl.uniform1f(U(gl, ps, fp, 'u_maxR'), Math.min(MAX_DOF_RADIUS * scale, maxR));
	} else {
		gl.uniform1i(U(gl, ps, fp, 'u_tapCount'), 0);
		gl.uniform1f(U(gl, ps, fp, 'u_maxR'), 0);
		gl.uniform4f(U(gl, ps, fp, 'u_dof'), 0, 0, 0, scale);
	}
	// The resolved texture holds GL rows as rendered (NDC y up = the top of the frame); `blit` reads the canvas's
	// bottom-left W × H region, so a plain copy keeps the picture upright.
	gl.bindVertexArray(ps.quadVao);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	// What glass transmits goes out of focus with the solid it passes through.
	if (kit && transResolved && dof && depthTex) {
		const transDof = kit.target('transDof', W, H);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, transDof, 0);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, transResolved);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		transResolved = transDof;
	}
	gl.bindVertexArray(null);
	gl.activeTexture(gl.TEXTURE0);
	if (kit && dofOut) {
		const scale2 = W / Math.max(1, setup.frame.width);
		const g = look.glint;
		const glint = g
			? renderGlint(kit, dofOut, W, H, {
					threshold: g.threshold,
					intensity: g.intensity,
					radiusPx: g.radius * scale2,
					rays: g.rays,
					lengthPx: g.length * scale2,
					detailPx: GLINT_DETAIL * scale2,
					pxScale: scale2,
					angle: g.angle,
					tint: [linearOf(g.tint[0]), linearOf(g.tint[1]), linearOf(g.tint[2])],
					exposure: look.exposure,
				})
			: null;
		ensureCanvas(h, W, H);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		composite(
			kit,
			{
				scene: dofOut,
				trans: transResolved,
				glint,
				backdrop: back,
				mode: TONE_MODE[look.toneMapping],
				exposure: look.exposure,
			},
			W,
			H,
			null,
		);
	}
	for (const p of prepared) {
		if (!p.buffers.length) continue;
		gl.deleteVertexArray(p.vao);
		for (const b of p.buffers) gl.deleteBuffer(b);
	}
	if (gl.isContextLost()) throw new Error('WEBGL_UNAVAILABLE: the GPU context was lost while drawing');
	blit(h, out, W, H);
}
