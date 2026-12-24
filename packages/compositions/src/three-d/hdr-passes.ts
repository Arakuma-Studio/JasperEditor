// The WebGL2 passes of the floating-point half of Advanced 3D, on RGBA16F targets, in the same code for the Player and for
// Remotion. What each pass computes is in @jasper/frame-program, three-d/hdr.ts.
import { hdr3d } from '@jasper/frame-program';

const {
	ADD_FS,
	BLUR_FS,
	BRIGHT_FS,
	DOWN_FS,
	DOWNSAMPLE_FS,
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
	glintPlan,
	HIGHPASS_FS,
	STREAK_FS,
} = hdr3d;
const COMPOSITE_FS = hdr3d.compositeFs(false);

/** What every pass needs from the renderer. */
export type HdrKit = {
	gl: WebGL2RenderingContext;
	/** A named RGBA16F texture, reallocated when its size changes. */
	target(name: string, w: number, h: number, mips?: number): WebGLTexture;
	program(key: string, fragment: string): WebGLProgram;
	uniform(prog: WebGLProgram, name: string): WebGLUniformLocation | null;
	/** Framebuffer of the single-target passes. */
	fbo: WebGLFramebuffer;
	/** Full-screen triangle. */
	quad: WebGLVertexArrayObject;
};

/** A full-screen pass into `dst` (a texture, mip `level`), or the bound framebuffer with `dst` null. */
export function runPass(
	kit: HdrKit,
	prog: WebGLProgram,
	dst: WebGLTexture | null,
	w: number,
	h: number,
	setup: (u: (name: string) => WebGLUniformLocation | null) => void,
	level = 0,
): void {
	const { gl } = kit;
	if (dst) {
		gl.bindFramebuffer(gl.FRAMEBUFFER, kit.fbo);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dst, level);
		gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
		gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
	}
	gl.viewport(0, 0, w, h);
	// biome-ignore lint/correctness/useHookAtTopLevel: WebGL call, not a React hook
	gl.useProgram(prog);
	setup((name) => kit.uniform(prog, name));
	gl.bindVertexArray(kit.quad);
	gl.drawArrays(gl.TRIANGLES, 0, 3);
	gl.bindVertexArray(null);
}

function bindTexture(
	gl: WebGL2RenderingContext,
	unit: number,
	t: WebGLTexture,
	loc: WebGLUniformLocation | null,
): void {
	gl.activeTexture(gl.TEXTURE0 + unit);
	gl.bindTexture(gl.TEXTURE_2D, t);
	gl.uniform1i(loc, unit);
}

/** The compressed resolve back to premultiplied linear light. */
export function expandResolved(
	kit: HdrKit,
	src: WebGLTexture,
	dst: WebGLTexture,
	w: number,
	h: number,
	exposure: number,
): void {
	const { gl } = kit;
	runPass(kit, kit.program('expand', EXPAND_FS), dst, w, h, (u) => {
		bindTexture(gl, 0, src, u('u_src'));
		gl.uniform1f(u('u_exposure'), exposure);
	});
}

/** Reduces a k× render to the output grid with a separable Mitchell–Netravali filter (B = C = 1/3). */
export function downsample(
	kit: HdrKit,
	src: WebGLTexture,
	srcH: number,
	dst: WebGLTexture,
	w: number,
	h: number,
	k: number,
	name: string,
): void {
	const { gl } = kit;
	const prog = kit.program('downsample', DOWNSAMPLE_FS);
	const mid = kit.target(`${name}:mid`, w, srcH);
	runPass(kit, prog, mid, w, srcH, (u) => {
		bindTexture(gl, 0, src, u('u_src'));
		gl.uniform1i(u('u_k'), k);
		gl.uniform2i(u('u_axis'), 1, 0);
	});
	runPass(kit, prog, dst, w, h, (u) => {
		bindTexture(gl, 0, mid, u('u_src'));
		gl.uniform1i(u('u_k'), k);
		gl.uniform2i(u('u_axis'), 0, 1);
	});
}

// ---------- tone mapping and the composite ----------

export type CompositeInput = {
	scene: WebGLTexture;
	trans: WebGLTexture | null;
	glint: WebGLTexture | null;
	backdrop: WebGLTexture | null;
	mode: number;
	exposure: number;
};

/**
 * Tone maps the scene and composites it over the backdrop: into the bound canvas in the signal (sRGB, premultiplied),
 * or into `dst` in linear light (what transmission refracts). The backdrop never goes through the tone curve.
 */
export function composite(
	kit: HdrKit,
	c: CompositeInput,
	w: number,
	h: number,
	dst: WebGLTexture | null,
): void {
	const { gl } = kit;
	runPass(kit, kit.program('composite', COMPOSITE_FS), dst, w, h, (u) => {
		bindTexture(gl, 0, c.scene, u('u_scene'));
		bindTexture(gl, 1, c.trans ?? c.scene, u('u_trans'));
		bindTexture(gl, 2, c.glint ?? c.scene, u('u_glint'));
		bindTexture(gl, 3, c.backdrop ?? c.scene, u('u_back'));
		gl.uniform1i(u('u_hasTrans'), c.trans ? 1 : 0);
		gl.uniform1i(u('u_hasGlint'), c.glint ? 1 : 0);
		gl.uniform1i(u('u_hasBack'), c.backdrop ? 1 : 0);
		gl.uniform1i(u('u_mode'), c.mode);
		gl.uniform1f(u('u_exposure'), c.exposure);
		gl.uniform1i(u('u_linearOut'), dst ? 1 : 0);
	});
	gl.activeTexture(gl.TEXTURE0);
}

// ---------- glints ----------

// The glint runs on the HDR render before tone mapping, so only real highlights glint, not every bright-coloured face.
// Stability, the point of TL-077: a star must follow its highlight as the title turns. Every step that sees a highlight
// is continuous in its position:
// - a soft knee, e² / (e + K), instead of a hard threshold;
// - bright pass and detector on a grid locked to sequence pixels, so an export at any size computes what a 1× one does;
// - a tent prefilter at every mip step instead of a 2×2 box: measured, a modest gain (largest energy step between frames
//   1.0 % of the mean, against 1.2 % with the box), so the knee and the detector carry most of the stability;
// - a point detector, the bright pass minus the larger of its two 1D blurs: corners and hot spots throw rays, long
//   bevel lines (bright along one axis) do not, so a line of light does not throw a curtain as it sweeps.

/** Glint light of the HDR render `src` (premultiplied linear, W × H), as a texture of the same uv. */
export function renderGlint(
	kit: HdrKit,
	src: WebGLTexture,
	W: number,
	H: number,
	p: hdr3d.GlintParams,
): WebGLTexture {
	const { gl } = kit;
	const { base, bloom, streaks, deepest } = glintPlan(p);
	const grid = 2 ** base;
	const size = (level: number): [number, number] => [
		Math.max(1, Math.ceil(W / 2 ** level)),
		Math.max(1, Math.ceil(H / 2 ** level)),
	];
	const target = (level: number, slot: number) => {
		const [w, h] = size(level);
		return { tex: kit.target(`glint:${level}:${slot}`, w, h), w, h };
	};

	const out = target(base, 0);
	const bright = target(base, 1);
	runPass(kit, kit.program('glint:bright', BRIGHT_FS), bright.tex, bright.w, bright.h, (u) => {
		bindTexture(gl, 0, src, u('u_src'));
		gl.uniform1f(u('u_threshold'), Math.max(0, p.threshold));
		gl.uniform1f(u('u_exposure'), p.exposure);
		gl.uniform1i(u('u_factor'), grid);
	});
	const mips: { tex: WebGLTexture; w: number; h: number }[] = [];
	mips[base] = bright;
	for (let l = base + 1; l <= deepest; l++) {
		const t = target(l, 1);
		const from = mips[l - 1]!;
		runPass(kit, kit.program('glint:down', DOWN_FS), t.tex, t.w, t.h, (u) => {
			bindTexture(gl, 0, from.tex, u('u_src'));
			gl.uniform2f(u('u_texel'), 1 / from.w, 1 / from.h);
		});
		mips[l] = t;
	}
	gl.bindFramebuffer(gl.FRAMEBUFFER, kit.fbo);
	gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, out.tex, 0);
	gl.viewport(0, 0, out.w, out.h);
	gl.clearColor(0, 0, 0, 0);
	gl.clear(gl.COLOR_BUFFER_BIT);
	const k = Math.max(0, p.intensity);
	const addInto = (tex: WebGLTexture, gain: number) => {
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.ONE, gl.ONE);
		runPass(kit, kit.program('glint:add', ADD_FS), out.tex, out.w, out.h, (u) => {
			bindTexture(gl, 0, tex, u('u_src'));
			gl.uniform3f(u('u_gain'), p.tint[0] * k * gain, p.tint[1] * k * gain, p.tint[2] * k * gain);
		});
		gl.disable(gl.BLEND);
	};
	const blurProg = kit.program('glint:blur', BLUR_FS);
	const blur1D = (
		from: { tex: WebGLTexture; w: number; h: number },
		level: number,
		slot: number,
		sigma: number,
		axis: 0 | 1,
	) => {
		const dst = target(level, slot);
		const sg = Math.max(0.5, sigma);
		runPass(kit, blurProg, dst.tex, dst.w, dst.h, (u) => {
			bindTexture(gl, 0, from.tex, u('u_src'));
			gl.uniform1f(u('u_sigma'), sg);
			gl.uniform1i(u('u_radius'), Math.ceil(3 * sg));
			gl.uniform2f(u('u_step'), axis === 0 ? 1 / from.w : 0, axis === 1 ? 1 / from.h : 0);
		});
		return dst;
	};
	bloom.forEach(({ sigma, gain, level }, i) => {
		const a = blur1D(mips[level]!, level, 9, sigma, 0);
		const b = blur1D(a, level, 2 + i, sigma, 1);
		addInto(b.tex, gain);
	});
	if (streaks) {
		const { level: sl, sigma, rays, passes, fall } = streaks;
		const blurX = blur1D(mips[sl]!, sl, 6, sigma, 0);
		const blurY = blur1D(mips[sl]!, sl, 8, sigma, 1);
		const peaks = target(sl, 7);
		runPass(kit, kit.program('glint:high', HIGHPASS_FS), peaks.tex, peaks.w, peaks.h, (u) => {
			bindTexture(gl, 0, mips[sl]!.tex, u('u_src'));
			bindTexture(gl, 1, blurX.tex, u('u_blurX'));
			bindTexture(gl, 2, blurY.tex, u('u_blurY'));
		});
		const ping = [target(sl, 4), target(sl, 5)];
		const streak = kit.program('glint:streak', STREAK_FS);
		for (let r = 0; r < rays; r++) {
			const a = p.angle + (r * 2 * Math.PI) / rays;
			const dx = Math.cos(a) / peaks.w;
			const dy = Math.sin(a) / peaks.h;
			let from = peaks.tex;
			for (let i = 0; i < passes; i++) {
				const stride = 4 ** i;
				const to = ping[i % 2]!;
				const read = from;
				runPass(kit, streak, to.tex, to.w, to.h, (u) => {
					bindTexture(gl, 0, read, u('u_src'));
					gl.uniform2f(u('u_step'), dx * stride, dy * stride);
					gl.uniform1f(u('u_fall'), fall ** stride);
				});
				from = to.tex;
			}
			addInto(from, streaks.gain);
		}
	}
	gl.activeTexture(gl.TEXTURE0);
	return out.tex;
}

// ---------- environments ----------

export type EnvMaps = {
	/** Prefiltered radiance: level k holds roughness `ENV_ROUGHNESS[k]`. */
	radiance: WebGLTexture;
	/** Cosine-convolved irradiance. */
	irradiance: WebGLTexture;
};

export type EnvSource =
	| { kind: 'preset'; preset: number }
	| { kind: 'float'; width: number; height: number; data: Float32Array }
	| { kind: 'image'; image: TexImageSource };

function mipTexture(gl: WebGL2RenderingContext, w: number, h: number, levels: number): WebGLTexture {
	const t = gl.createTexture()!;
	gl.bindTexture(gl.TEXTURE_2D, t);
	gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA16F, w, h);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, levels > 1 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	return t;
}

/** Prefilters an environment: reflections by roughness, irradiance by the cosine lobe. Slow: callers cache. */
export function buildEnvMaps(kit: HdrKit, source: EnvSource): EnvMaps {
	const { gl } = kit;
	gl.disable(gl.DEPTH_TEST);
	gl.disable(gl.BLEND);
	gl.disable(gl.SCISSOR_TEST);
	// The source, with mips for the prefilter's lookups.
	const fullLevels = Math.floor(Math.log2(ENV_WIDTH)) + 1;
	const src = mipTexture(gl, ENV_WIDTH, ENV_HEIGHT, fullLevels);
	if (source.kind === 'preset') {
		runPass(kit, kit.program('env:preset', ENV_PRESET_FS), src, ENV_WIDTH, ENV_HEIGHT, (u) => {
			gl.uniform1i(u('u_preset'), source.preset);
		});
	} else {
		const raw = gl.createTexture()!;
		gl.bindTexture(gl.TEXTURE_2D, raw);
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
		gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
		if (source.kind === 'float') {
			gl.texImage2D(
				gl.TEXTURE_2D,
				0,
				gl.RGBA16F,
				source.width,
				source.height,
				0,
				gl.RGBA,
				gl.FLOAT,
				source.data,
			);
		} else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source.image);
		gl.generateMipmap(gl.TEXTURE_2D);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		// Rows run top first in both sources, and v = 0 is the zenith everywhere: as `envUV` reads it.
		const srcW = source.kind === 'float' ? source.width : (source.image as { width: number }).width;
		runPass(kit, kit.program('env:copy', ENV_COPY_FS), src, ENV_WIDTH, ENV_HEIGHT, (u) => {
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, raw);
			gl.uniform1i(u('u_src'), 0);
			gl.uniform1f(u('u_lod'), Math.max(0, Math.log2(srcW / ENV_WIDTH)));
			gl.uniform1i(u('u_srgb'), source.kind === 'image' ? 1 : 0);
		});
		gl.deleteTexture(raw);
	}
	gl.bindTexture(gl.TEXTURE_2D, src);
	gl.generateMipmap(gl.TEXTURE_2D);
	const levels = ENV_ROUGHNESS.length;
	const radiance = mipTexture(gl, ENV_WIDTH, ENV_HEIGHT, levels);
	const copy = kit.program('env:copy', ENV_COPY_FS);
	for (let l = 0; l < 2; l++)
		runPass(
			kit,
			copy,
			radiance,
			ENV_WIDTH >> l,
			ENV_HEIGHT >> l,
			(u) => {
				gl.activeTexture(gl.TEXTURE0);
				gl.bindTexture(gl.TEXTURE_2D, src);
				gl.uniform1i(u('u_src'), 0);
				gl.uniform1f(u('u_lod'), l);
				gl.uniform1i(u('u_srgb'), 0);
			},
			l,
		);
	const pre = kit.program('env:prefilter', ENV_PREFILTER_FS);
	for (let l = 2; l < levels; l++)
		runPass(
			kit,
			pre,
			radiance,
			ENV_WIDTH >> l,
			ENV_HEIGHT >> l,
			(u) => {
				gl.activeTexture(gl.TEXTURE0);
				gl.bindTexture(gl.TEXTURE_2D, src);
				gl.uniform1i(u('u_src'), 0);
				gl.uniform1f(u('u_rough'), ENV_ROUGHNESS[l]!);
				gl.uniform1i(u('u_samples'), envSamples(l));
				gl.uniform1f(u('u_srcTexels'), ENV_WIDTH * ENV_HEIGHT);
			},
			l,
		);
	const irradiance = mipTexture(gl, ENV_IRRADIANCE_SIZE.width, ENV_IRRADIANCE_SIZE.height, 1);
	runPass(
		kit,
		kit.program('env:irradiance', ENV_IRRADIANCE_FS),
		irradiance,
		ENV_IRRADIANCE_SIZE.width,
		ENV_IRRADIANCE_SIZE.height,
		(u) => {
			gl.activeTexture(gl.TEXTURE0);
			gl.bindTexture(gl.TEXTURE_2D, src);
			gl.uniform1i(u('u_src'), 0);
			gl.uniform1f(u('u_lod'), 5);
		},
	);
	gl.deleteTexture(src);
	gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	return { radiance, irradiance };
}
