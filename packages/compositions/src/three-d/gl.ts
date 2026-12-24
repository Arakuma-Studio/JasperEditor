// three-d: the Classic 3D renderer on the GPU (WebGL2, the fx host's shared context) — the same algorithm as the CPU
// reference `compositeClassicCPU` in @jasper/project (and EffectCraft's classic3d.wgsl, MIT OR Apache-2.0):
// 1. the planes' pictures are packed into one atlas (uploaded premultiplied);
// 2. depth of field (per plane with a camera DOF): highlight boost, a row prefix sum (Hillis–Steele scan in float
//    targets) and a gather with the iris' row-span kernels at the two blur levels bracketing each pixel's radius —
//    exactly the CPU's `progressiveBlur` with the shared `dofLevels`;
// 3. one full-frame pass: per output pixel every plane is inverse-mapped through its homography, sampled bilinearly
//    (transparent outside its picture), shaded (Blinn-Phong, spot cones, falloff, ray-cast shadows against the
//    casting planes, Light Transmission), the fragments insertion-sorted far → near (coplanar in stack order) and
//    blended over the backdrop with `fx_layerBlend` (the blend formulas of every other path).
// Plane and light parameters travel in RGBA32F data textures, so a run may hold any number of planes and lights.
import {
	type AtlasSlot,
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
} from '@jasper/frame-program';
import type { ClassicPlane, ClassicSetup, Iris, LightState } from '@jasper/project';
import { blit, compileShader, ensureCanvas, type FxHost } from '../fx/host.ts';

/** A plane with its picture for the GPU (`picture` = the unpadded layer picture; the plane's DOF pads it). */
export type GlPlane = ClassicPlane & {
	picture: TexImageSource;
	/** Size of `picture` (pixels): the plane's size minus its DOF padding. */
	pictureWidth: number;
	pictureHeight: number;
};

const VS = `#version 300 es
in vec2 a_pos;
void main() { gl_Position = vec4(a_pos, 0.0, 1.0); }
`;

type Programs = {
	composite: WebGLProgram;
	dofInit: WebGLProgram;
	dofScan: WebGLProgram;
	dofGather: WebGLProgram;
	copy: WebGLProgram;
	locs: Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>;
	tex: Map<string, WebGLTexture>;
	fbo: WebGLFramebuffer;
};
const cache = new WeakMap<WebGL2RenderingContext, Programs>();

function link(gl: WebGL2RenderingContext, fsSrc: string, label: string): WebGLProgram {
	const vs = compileShader(gl, gl.VERTEX_SHADER, VS);
	if (typeof vs === 'string') throw new Error(`WEBGL_UNAVAILABLE: 3D renderer vertex shader: ${vs}`);
	const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
	if (typeof fs === 'string') throw new Error(`WEBGL_UNAVAILABLE: 3D renderer ${label} shader: ${fs}`);
	const p = gl.createProgram()!;
	gl.attachShader(p, vs);
	gl.attachShader(p, fs);
	gl.bindAttribLocation(p, 0, 'a_pos');
	gl.linkProgram(p);
	gl.deleteShader(vs);
	gl.deleteShader(fs);
	if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost())
		throw new Error(`WEBGL_UNAVAILABLE: 3D renderer ${label} link: ${gl.getProgramInfoLog(p) ?? ''}`);
	return p;
}

function programs(gl: WebGL2RenderingContext): Programs {
	let p = cache.get(gl);
	if (p) return p;
	p = {
		composite: link(gl, classicCompositeFs(false), 'composite'),
		dofInit: link(gl, CLASSIC_DOF_INIT_FS, 'depth of field'),
		dofScan: link(gl, CLASSIC_DOF_SCAN_FS, 'depth of field'),
		dofGather: link(gl, CLASSIC_DOF_GATHER_FS, 'depth of field'),
		copy: link(gl, CLASSIC_COPY_FS, 'copy'),
		locs: new Map(),
		tex: new Map(),
		fbo: gl.createFramebuffer()!,
	};
	cache.set(gl, p);
	return p;
}

function loc(
	gl: WebGL2RenderingContext,
	ps: Programs,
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

/** A named, reused texture (re-allocated when its size or format changes). */
function tex(
	gl: WebGL2RenderingContext,
	ps: Programs,
	name: string,
	w: number,
	h: number,
	fmt: 'rgba8' | 'rgba32f' | 'rgba16f',
): WebGLTexture {
	const key = `${name}`;
	let t = ps.tex.get(key);
	const sizeKey = `${w}x${h}:${fmt}`;
	if (t && (t as { __size?: string }).__size === sizeKey) return t;
	if (t) gl.deleteTexture(t);
	t = gl.createTexture()!;
	gl.bindTexture(gl.TEXTURE_2D, t);
	for (const [k, v] of [
		[gl.TEXTURE_MIN_FILTER, gl.NEAREST],
		[gl.TEXTURE_MAG_FILTER, gl.NEAREST],
		[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
		[gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
	] as const)
		gl.texParameteri(gl.TEXTURE_2D, k, v);
	if (fmt === 'rgba8') gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
	else if (fmt === 'rgba16f')
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
	else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, w, h, 0, gl.RGBA, gl.FLOAT, null);
	(t as { __size?: string }).__size = sizeKey;
	ps.tex.set(key, t);
	return t;
}

function dataTexture(
	gl: WebGL2RenderingContext,
	ps: Programs,
	name: string,
	w: number,
	h: number,
	data: Float32Array,
) {
	const t = tex(gl, ps, name, w, Math.max(1, h), 'rgba32f');
	gl.bindTexture(gl.TEXTURE_2D, t);
	gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
	if (h > 0) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.FLOAT, data);
	return t;
}

export type ClassicGlInput = {
	setup: ClassicSetup;
	planes: GlPlane[];
	/** The composite below the run (output size), or null (transparent). */
	backdrop: TexImageSource | null;
};

/**
 * Renders a 3D run on the fx host's context into `out` (the output size). Throws `WEBGL_UNAVAILABLE` on a lost
 * context or a missing capability, `THREE_D_TOO_LARGE` when the pictures cannot fit one atlas.
 */
export function renderClassicGL(h: FxHost, input: ClassicGlInput, out: CanvasRenderingContext2D): void {
	const { gl } = h;
	if (h.lost || gl.isContextLost()) throw new Error('WEBGL_UNAVAILABLE: the GPU context is lost');
	const ps = programs(gl);
	const { setup, planes } = input;
	const W = Math.max(1, Math.round(setup.width));
	const H = Math.max(1, Math.round(setup.height));
	const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
	const draft = !!setup.draft;
	const dofOn = !draft && !!setup.camera.dof;
	// 1. atlas
	const pack = packAtlas(
		planes.map((p) => ({ w: Math.ceil(p.width), h: Math.ceil(p.height) })),
		maxTex,
	);
	if (!pack)
		throw new Error(
			`THREE_D_TOO_LARGE: the pictures of this 3D run do not fit a ${maxTex}×${maxTex} texture (lower the layers' resolution)`,
		);
	gl.disable(gl.BLEND);
	gl.disable(gl.SCISSOR_TEST);
	gl.disable(gl.DEPTH_TEST);
	const raw = tex(gl, ps, 'atlasRaw', pack.width, pack.height, 'rgba8');
	gl.bindFramebuffer(gl.FRAMEBUFFER, ps.fbo);
	gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, raw, 0);
	gl.viewport(0, 0, pack.width, pack.height);
	gl.clearColor(0, 0, 0, 0);
	gl.clear(gl.COLOR_BUFFER_BIT);
	gl.bindTexture(gl.TEXTURE_2D, raw);
	gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
	gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
	gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
	planes.forEach((p, i) => {
		const s = pack.slots[i]!;
		const pad = p.dof?.pad ?? 0;
		if (p.pictureWidth > 0 && p.pictureHeight > 0)
			gl.texSubImage2D(gl.TEXTURE_2D, 0, s.x + pad, s.y + pad, gl.RGBA, gl.UNSIGNED_BYTE, p.picture);
	});
	gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
	let atlas = raw;
	// 2. depth of field
	const blurred = dofOn ? planes.filter((p) => p.dof) : [];
	if (blurred.length > 0) {
		if (!h.floatTargets)
			throw new Error(
				'WEBGL_UNAVAILABLE: depth of field needs float render targets (EXT_color_buffer_float)',
			);
		const final = tex(gl, ps, 'atlasDof', pack.width, pack.height, 'rgba16f');
		// Copy the unblurred atlas (a pass: 8-bit → half float), then overwrite the blurred regions.
		const drawFbo = gl.createFramebuffer()!;
		gl.bindFramebuffer(gl.FRAMEBUFFER, drawFbo);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, final, 0);
		gl.viewport(0, 0, pack.width, pack.height);
		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
		gl.useProgram(ps.copy);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, raw);
		gl.uniform1i(loc(gl, ps, ps.copy, 'u_src'), 0);
		gl.bindVertexArray(h.vao);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		gl.bindVertexArray(null);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		for (const p of blurred) {
			const i = planes.indexOf(p);
			runDof(gl, ps, h, p, pack.slots[i]!, raw, drawFbo, setup);
		}
		gl.deleteFramebuffer(drawFbo);
		atlas = final;
	}
	// 3. data textures
	const pd = classicPlaneTexels(planes, pack.slots);
	const lights: LightState[] = draft ? [] : setup.lights;
	const ld = classicLightTexels(lights);
	const planeTex = dataTexture(gl, ps, 'planes', PLANE_TEXELS, planes.length, pd);
	const lightTex = dataTexture(gl, ps, 'lights', LIGHT_TEXELS, lights.length, ld);
	// 4. composite into the shared canvas
	const back = tex(gl, ps, 'backdrop', W, H, 'rgba8');
	if (input.backdrop) {
		gl.bindTexture(gl.TEXTURE_2D, back);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
		gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, input.backdrop);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
		(back as { __size?: string }).__size = undefined;
	}
	ensureCanvas(h, W, H);
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	gl.viewport(0, 0, W, H);
	const prog = ps.composite;
	// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
	gl.useProgram(prog);
	const bindTex = (unit: number, t: WebGLTexture, name: string) => {
		gl.activeTexture(gl.TEXTURE0 + unit);
		gl.bindTexture(gl.TEXTURE_2D, t);
		gl.uniform1i(loc(gl, ps, prog, name), unit);
	};
	bindTex(0, atlas, 'u_atlas');
	bindTex(1, back, 'u_backdrop');
	bindTex(2, planeTex, 'u_planes');
	bindTex(3, lightTex, 'u_lights');
	gl.uniform1i(loc(gl, ps, prog, 'u_planeCount'), planes.length);
	gl.uniform1i(loc(gl, ps, prog, 'u_lightCount'), lights.length);
	gl.uniform1i(loc(gl, ps, prog, 'u_hasBackdrop'), input.backdrop ? 1 : 0);
	gl.uniform2f(loc(gl, ps, prog, 'u_size'), W, H);
	const cam = setup.camera;
	gl.uniform3f(loc(gl, ps, prog, 'u_eye'), cam.eye[0], cam.eye[1], cam.eye[2]);
	gl.uniform3f(loc(gl, ps, prog, 'u_fwd'), cam.view[8]!, cam.view[9]!, cam.view[10]!);
	gl.uniform1i(loc(gl, ps, prog, 'u_ortho'), cam.ortho ? 1 : 0);
	gl.bindVertexArray(h.vao);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	gl.bindVertexArray(null);
	gl.activeTexture(gl.TEXTURE0);
	if (gl.isContextLost()) throw new Error('WEBGL_UNAVAILABLE: the GPU context was lost while drawing');
	blit(h, out, W, H);
}

function runDof(
	gl: WebGL2RenderingContext,
	ps: Programs,
	h: FxHost,
	p: GlPlane,
	slot: AtlasSlot,
	raw: WebGLTexture,
	drawFbo: WebGLFramebuffer,
	setup: ClassicSetup,
): void {
	const dof = setup.camera.dof!;
	const kernels = classicDofKernels(p, dof.iris as Iris);
	if (!kernels) return;
	const { levels } = kernels;
	const rw = slot.w;
	const rh = slot.h;
	// Prefix: column 0 = 0, column x = sum of pixels 0…x−1 (boosted highlights).
	const pw = rw + 1;
	const a = tex(gl, ps, 'dofA', pw, rh, 'rgba32f');
	const b = tex(gl, ps, 'dofB', pw, rh, 'rgba32f');
	const draw = (prog: WebGLProgram, target: WebGLTexture, vw: number, vh: number) => {
		gl.bindFramebuffer(gl.FRAMEBUFFER, ps.fbo);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
		gl.viewport(0, 0, vw, vh);
		// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
		gl.useProgram(prog);
	};
	draw(ps.dofInit, a, pw, rh);
	gl.activeTexture(gl.TEXTURE0);
	gl.bindTexture(gl.TEXTURE_2D, raw);
	gl.uniform1i(loc(gl, ps, ps.dofInit, 'u_atlas'), 0);
	gl.uniform4f(loc(gl, ps, ps.dofInit, 'u_rect'), slot.x, slot.y, rw, rh);
	gl.uniform3f(
		loc(gl, ps, ps.dofInit, 'u_highlight'),
		dof.highlight.gain,
		dof.highlight.threshold,
		dof.highlight.saturation,
	);
	gl.bindVertexArray(h.vao);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	let src = a;
	let dst = b;
	for (let step = 1; step < pw; step *= 2) {
		draw(ps.dofScan, dst, pw, rh);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, src);
		gl.uniform1i(loc(gl, ps, ps.dofScan, 'u_prev'), 0);
		gl.uniform1i(loc(gl, ps, ps.dofScan, 'u_step'), step);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		[src, dst] = [dst, src];
	}
	const spanTex = dataTexture(
		gl,
		ps,
		'spans',
		SPAN_ROW,
		kernels.rowsPerLevel * levels.length,
		kernels.texels,
	);
	// Gather into the final atlas region.
	gl.bindFramebuffer(gl.FRAMEBUFFER, drawFbo);
	gl.viewport(slot.x, slot.y, rw, rh);
	const g = ps.dofGather;
	// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
	gl.useProgram(g);
	gl.activeTexture(gl.TEXTURE0);
	gl.bindTexture(gl.TEXTURE_2D, src);
	gl.uniform1i(loc(gl, ps, g, 'u_prefix'), 0);
	gl.activeTexture(gl.TEXTURE1);
	gl.bindTexture(gl.TEXTURE_2D, spanTex);
	gl.uniform1i(loc(gl, ps, g, 'u_spans'), 1);
	gl.uniform2f(loc(gl, ps, g, 'u_origin'), slot.x, slot.y);
	gl.uniform2f(loc(gl, ps, g, 'u_regionSize'), rw, rh);
	const z = p.dof!.zPlane;
	gl.uniform3f(loc(gl, ps, g, 'u_zPlane'), z[0], z[1], z[2]);
	gl.uniform1f(loc(gl, ps, g, 'u_k'), p.dof!.k);
	gl.uniform3f(loc(gl, ps, g, 'u_dof'), dof.aperture, dof.focus, dof.blurLevel);
	gl.uniform1f(loc(gl, ps, g, 'u_maxRadius'), 192);
	gl.uniform1i(loc(gl, ps, g, 'u_levelCount'), levels.length);
	const lv = new Float32Array(8);
	lv.set(levels);
	gl.uniform1fv(loc(gl, ps, g, 'u_levels'), lv);
	gl.uniform1iv(loc(gl, ps, g, 'u_spanCount'), kernels.counts);
	gl.uniform1fv(loc(gl, ps, g, 'u_norm'), kernels.norms);
	gl.uniform1i(loc(gl, ps, g, 'u_rowsPerLevel'), kernels.rowsPerLevel);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	gl.bindVertexArray(null);
	gl.activeTexture(gl.TEXTURE0);
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}
