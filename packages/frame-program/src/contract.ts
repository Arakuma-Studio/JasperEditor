// The frame program: a pure description of finished video frames as an ordered list of GPU passes over named sources.
// Two executors run it with the same GLSL: WebGL2 in the preview and a native OpenGL ES 3 process in exports. This
// file is the frozen contract between the planner (this package) and every executor and producer; a change that an
// older executor would misread bumps the version. A range says the lowest version that can draw it: 2 only when it has
// draw lists (Advanced 3D), 1 otherwise.
//
// PIXEL RULES (every executor)
// 1. Row 0 of every texture is the TOP row of the picture; `v_uv` (0,0) is the top-left corner. No pass flips. An
//    executor that shows or encodes the output with another origin flips there. `u_flipY` is always 0.
// 2. Colour is display-encoded in the sequence's working space and PREMULTIPLIED by alpha, in every texture.
// 3. `rgba8` targets store round-to-nearest; the rounding between passes is part of the picture. Dithering is off.
// 4. Samplers clamp to edge. `linear` filters premultiplied texels, `nearest` picks one; with `mips` minification is
//    trilinear over a chain made by `generateMipmap` after the texture was last written (sources and targets alike).
// 5. Vertex attributes are only used by the meshes of a draw list. A pass without `vertex` is one triangle that covers the target:
//    `p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); v_uv = p; gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);`
// 6. GLSL is ES 3.00. Needed extensions: EXT_color_buffer_float, EXT_float_blend. The planner never uses a name a
//    native driver reserves (`scripts/catalogue-programs.ts` lists every program for a driver to compile), and every
//    fragment shader says `highp` for floats, ints and samplers: Mesa really computes the default of ints in 16 bits.
// 7. All sizes, regions and paddings are whole pixels.

export const FRAME_PROGRAM_VERSION = 1;
/** Adds `RangeTables.meshes`, draw lists, `depth24`, `SamplerDef.wrap` and `mat4`. */
export const DRAW_LIST_VERSION = 2;

/** `depth24` (version 2): the depth of a draw list without colour, sampled `nearest` (its red channel, 0…1). */
export type TextureFormat = 'rgba8' | 'rgba16f' | 'rgba32f' | 'depth24';
export type Filter = 'linear' | 'nearest';

// --- tables: written once per range, append-only, referred to by index -------------------------------------------------

/** GLSL sources. `vertex` absent = the covering triangle of rule 5. */
export type ProgramDef = { fragment: string; vertex?: string };

export type UniformType =
	| 'float'
	| 'vec2'
	| 'vec3'
	| 'vec4'
	| 'mat3'
	| 'mat4'
	| 'int'
	| 'bool'
	| 'ivec2'
	| 'ivec3'
	| 'ivec4';

/**
 * A uniform of a pass shape. Its words lie one after another in `PassRecord.values`, in table order: `float`, `vecN`,
 * `mat3` and `mat4` (column-major) as float32; `int`, `ivecN` and `bool` (0 / 1) as int32 BITS. `count` > 1 = an array (`float x[8]`).
 */
export type UniformDef = { name: string; type: UniformType; count: number };

/** A sampler of a pass shape; `PassRecord.inputs` holds its resources, `layers` of them for an array. */
export type SamplerDef = {
	name: string;
	/** `2d` (default) · `3d` = a `lut3d` source · `array` = `sampler2DArray` over `layers` pictures of one size. */
	dim?: '3d' | 'array';
	filter: Filter;
	mips?: boolean;
	/**
	 * `array` only: how many inputs it takes (0…8). An `EMPTY` layer is transparent. All other layers of one
	 * array have the same size and format (none: 1 × 1); executors copy them into one array texture.
	 */
	layers?: number;
	/** `2d` only (version 2): instead of the edge, the picture goes on from its other side in x, or in x and y. */
	wrap?: 'repeat-x' | 'repeat';
};

/**
 * Everything of a pass that does not change from frame to frame. `blend` says how fragments meet the target: `replace`
 * writes, `over` = premultiplied source-over (ONE, ONE_MINUS_SRC_ALPHA), `add`, `max`, `min`.
 */
export type PassShape = {
	/** -1 for a draw list: its draws have programs. */
	program: number;
	format: TextureFormat;
	blend: 'replace' | 'over' | 'add' | 'max' | 'min';
	samplers: SamplerDef[];
	uniforms: UniformDef[];
	/**
	 * The pass only copies its first input, texel for texel, to have a target later passes can draw onto. If that input
	 * really has the size and the format of the pass, an executor that is done with it may take it over instead.
	 */
	copy?: true;
	/**
	 * Version 2: this pass is a draw list. It has no program, samplers or uniforms of its own: its record carries `draws`,
	 * drawn in order into one target of `samples` samples per pixel (1, 2 or 4; an executor may take the nearest its
	 * driver has) with, if `depth`, a private depth buffer cleared to 1. `base` is `EMPTY` and `region` the whole target;
	 * samples are averaged at the end. Format `depth24` = there is no colour, one sample, and the depth is the output.
	 */
	list?: { samples: 1 | 2 | 4; depth: boolean };
	/**
	 * Version 2: the shape of a draw of a list. Its `format` is that of the list. `depth` `test` keeps fragments that are
	 * not behind what is stored (LEQUAL), `write` also stores theirs; `none` ignores the depth buffer. `offset` is
	 * glPolygonOffset(factor, units). Its samplers are 2D or 3D, never `array`.
	 */
	draw?: { depth: 'none' | 'test' | 'write'; offset?: [factor: number, units: number] };
	/** What asked for the pass, for errors and profiles: `<effect id>#<pass>`, `composite`, … */
	label: string;
};

/** How stored video samples become RGB. Always filled in by the planner: executors never guess from the file. */
export type VideoColor = {
	/** Kr, Kb of the matrix: bt601 0.299 / 0.114, bt709 0.2126 / 0.0722, bt2020 (non-constant) 0.2627 / 0.0593. */
	matrix: 'bt601' | 'bt709' | 'bt2020' | 'rgb';
	/** `tv`: luma 16…235, chroma 16…240 (×2^(depth−8)); `pc`: the full code range, chroma centred on 2^(depth−1). */
	range: 'tv' | 'pc';
	/**
	 * Where subsampled chroma lies: `center` = in the middle of its luma pixels, `left` = horizontally on the left one,
	 * `topleft` = on the top-left one. Chroma is brought up bilinearly from those positions, clamped to the edge.
	 * The default is `center`, what browsers draw, so that preview and export agree.
	 */
	siting: 'center' | 'left' | 'topleft';
	bitDepth: number;
};

/**
 * Pictures that enter a program from outside the GPU. A source is a texture for the passes: sampled with normalized
 * coordinates, premultiplied, upright (rotation applied), the whole picture. `width` × `height` is the size the
 * planner used; the real texture may be larger or smaller (a proxy, anamorphic pixels), never cropped.
 */
export type SourceDef = { width: number; height: number; opaque: boolean } & (
	| {
			/**
			 * A decoded video. RGB = the matrix equation on the exact code values, clamped to 0…1 and rounded to `store`; no
			 * transfer or primaries conversion (effects do that). `alpha`: `straight` is multiplied in, `premultiplied`
			 * stays, `none` = opaque whatever the file has; `invert` flips the stored alpha first.
			 */
			kind: 'video';
			mediaId: string;
			/** A derived file instead of the media's own (an alpha master, a rendered nest), resolved by the host. */
			file?: string;
			color: VideoColor;
			alpha: 'none' | 'straight' | 'premultiplied';
			invertAlpha?: boolean;
			rotation: 0 | 90 | 180 | 270;
			/** Interlaced footage: deinterlace with this field first. An executor that cannot refuses the range. */
			deinterlace?: 'top' | 'bottom';
			store: 'rgba8' | 'rgba16f';
	  }
	/**
	 * A still: upright (EXIF), converted to sRGB if it carries a profile, premultiplied with rounding to nearest. The
	 * host hands over the picture as the media's alpha interpretation reads it (the `display` variant).
	 */
	| { kind: 'image'; mediaId: string }
	/**
	 * A picture (or `frames` pictures) a producer rasterises: text, captions, shapes, vector, Lottie, HTML. Already
	 * premultiplied. `bake` is the index of its `BakeRequest`; the same `key` always means the same pixels, so
	 * producers and executors may cache it on disk. `width`, `height` are its exact pixels.
	 */
	| { kind: 'baked'; bake: number; key: string; frames: number }
	/** One premultiplied RGBA colour, 0…1. */
	| { kind: 'solid'; color: [number, number, number, number] }
	/**
	 * Numbers a program reads with `texelFetch`, or (`rgba8`) a premultiplied picture made while planning; `data` = index
	 * of a `DataBlock`, rows from the top.
	 */
	| { kind: 'texels'; format: 'rgba32f' | 'rgba8'; data: number }
	/** `size`³ RGB float32 table (red fastest); read with `texelFetch` or `linear` as the sampler says. */
	| { kind: 'lut3d'; size: number; data: number }
);

/** Bytes of a `texels` or `lut3d` source. `transient`: only the next frame uses it, it may be dropped afterwards. */
export type DataBlock = { bytes: Uint8Array; transient?: boolean };

/**
 * What a producer needs to make a baked picture: the producer's name, its own JSON payload, and the pixels it must
 * return (`frames` pictures of `width` × `height`, premultiplied RGBA8). The picture shows the rectangle `rect` of the
 * layer (layer pixels, y down) at `scale` picture pixels per layer pixel.
 */
export type BakeRequest = {
	key: string;
	producer: 'text' | 'captions' | 'shape' | 'vector' | 'lottie' | 'html' | 'mg' | 'generator' | 'scene3d';
	clipId: string;
	width: number;
	height: number;
	rect: [x: number, y: number, width: number, height: number];
	scale: number;
	/**
	 * Clip-local sequence frame of each picture (`null` = the picture does not change with time) and the content time in
	 * flicks it shows.
	 */
	frames: null | { local: number; content: number }[];
	payload: unknown;
};

/**
 * Triangles of a draw list (version 2). `vertices` is a data block of float32, `stride` of them per vertex; attribute
 * `location` reads `size` of them from `offset`. `indices` is a data block of `count` uint32. The data policy of texels
 * holds: a mesh of transient blocks is for the next frame only.
 */
export type MeshDef = {
	vertices: number;
	stride: number;
	attributes: { location: number; size: 1 | 2 | 3 | 4; offset: number }[];
	indices: number;
	count: number;
};

export type RangeHeader = {
	version: typeof FRAME_PROGRAM_VERSION | typeof DRAW_LIST_VERSION;
	/** The output picture in pixels. */
	width: number;
	height: number;
	/** Output pixels per sequence pixel: 1 = full size, 0.5 = a half-size preview. Baked pictures are asked at this scale. */
	scale: number;
	sequence: { id: string; width: number; height: number };
	fps: { num: number; den: number };
	/** 16 = `output` is `rgba16f`, for an encoder with more than 8 bits. Absent = 8. */
	depth?: 16;
	/** Sequence frames [start, end) this range describes, in order, none missing. */
	start: number;
	end: number;
};

/** The append-only tables of a range. A record only refers to entries that came before it in the stream. */
export type RangeTables = {
	programs: ProgramDef[];
	shapes: PassShape[];
	sources: SourceDef[];
	data: DataBlock[];
	bakes: BakeRequest[];
	/** Version 2; empty in version 1. */
	meshes: MeshDef[];
};

// --- records: one per frame --------------------------------------------------------------------------------------------

/**
 * A resource of one frame. `>= 0`: the output of pass n of this frame (always an earlier one: no feedback).
 * `EMPTY`: one transparent texel (a zero table for `3d`). `<= -2`: `FrameRecord.sources[-2 - ref]`.
 */
export type ResourceRef = number;
export const EMPTY: ResourceRef = -1;
export const sourceRef = (use: number): ResourceRef => -2 - use;
export const isSourceRef = (r: ResourceRef): boolean => r <= -2;
export const sourceUseOf = (r: ResourceRef): number => -2 - r;

/**
 * A source at the time this frame needs it.
 *
 * Video, choosing the picture from integers (never from floating-point seconds):
 * - `nearest`: `time` is the start of the wanted picture; show the picture whose timestamp is nearest to it (the earlier
 *   one on a tie). `index` is its number in presentation order. Used whenever the planner knows the frame rate or the
 *   file's timestamps, so rounded container timestamps cannot select a neighbour.
 * - `at`: show the last picture whose timestamp is <= `time`, plus half a tick of the stream's time base when its frame
 *   duration is not a whole number of ticks; the first picture before it, the last one after the end. `index` is -1.
 * `time` is FILE time in flicks (1 s = 705 600 000), measured from the video stream's first presentation timestamp.
 * Compare `pts × 705600000 × tb.num` with `time × tb.den` as integers.
 *
 * Baked pictures with several frames: `index` = the picture, `time` 0. Every other kind: `index` 0, `time` 0.
 * A held or frozen frame simply repeats the same use.
 */
export type SourceUse = { source: number; pick: 'nearest' | 'at'; index: number; time: number };

/**
 * One draw of a list. `mesh` -1 = the covering triangle of rule 5 (its depth is 0.5: use it with `depth: 'none'`).
 * `viewport` is glViewport in target pixels, clipped to it too. Culling is off.
 */
export type DrawRecord = {
	shape: number;
	mesh: number;
	viewport: [x: number, y: number, width: number, height: number];
	/** As in `PassRecord`, for the shape of the draw. */
	inputs: ResourceRef[];
	values: Float32Array;
};

/**
 * One pass. It makes a new texture of `width` × `height` and runs its program inside `region` only (a scissor in target
 * pixels; `v_uv` still spans the whole target).
 *
 * `base` `EMPTY`: everything outside `region` — and what lies under a blended draw — is transparent.
 * `base` >= 0: everything starts as a copy of that earlier output (same size and format). An executor draws in place when
 * nothing later reads `base` and the pass does not sample it; otherwise it copies first.
 *
 * `key` names the pixels: two passes of a range with equal keys have equal outputs, in any frame. An executor may keep a
 * result and skip a later pass with the same key, and everything that only fed it.
 */
export type PassRecord = {
	shape: number;
	width: number;
	height: number;
	region: [x: number, y: number, width: number, height: number];
	base: ResourceRef;
	/** In the order of `PassShape.samplers`, arrays expanded. */
	inputs: ResourceRef[];
	/** The words of `PassShape.uniforms` (integers as bits: see `UniformDef`). */
	values: Float32Array;
	/** Vertices and instances of a program with its own vertex shader; [3, 1] otherwise. */
	draw: [vertices: number, instances: number];
	/** Of a draw list, and only there. */
	draws?: DrawRecord[];
	/** An integer below 2^53. */
	key: number;
};

/** A feature this frame needs that no pass can draw: executors must refuse the frame, never skip the feature. */
export type Refusal = { clipId: string | null; feature: string; detail: string };

export type FrameRecord = {
	/** Sequence frame. */
	frame: number;
	/** The picture is identical to the previous record's: `sources` and `passes` are empty, repeat that output. */
	same: boolean;
	sources: SourceUse[];
	passes: PassRecord[];
	/**
	 * The finished picture, `width` × `height` of the header. Executors ignore its alpha: premultiplied, it is the picture
	 * over black. `EMPTY` = black. May be a source ref when one opaque source fills the frame unchanged.
	 */
	output: ResourceRef;
	unsupported: Refusal[];
};

/** A whole range in memory: what the preview executor takes and what the transport carries. */
export type FrameRange = { header: RangeHeader; tables: RangeTables; frames: FrameRecord[] };
