// What the native rasteriser (`native/raster/src/scene.rs`) draws. Field names and meanings are the same on both sides.
export type Rgba = [r: number, g: number, b: number, a: number];
export type Box4 = [x: number, y: number, width: number, height: number];

export type StyleScene = {
	/** Indices into the scene's `fonts`, best first; the first one sets the line metrics. */
	fonts: number[];
	weight: number;
	size: number;
	/** px after every character. */
	spacing: number;
	lineHeight: number;
	fill: Rgba;
	strokes?: { slot: number; width: number; position: 'outside' | 'center' | 'inside'; color: Rgba }[];
	shadow?: { dx: number; dy: number; sigma: number; spread: number; color: Rgba };
	features?: Record<string, number>;
	axes?: Record<string, number>;
	rise?: number;
	embolden?: number;
	slant?: number;
};

export type Align = 'left' | 'center' | 'right' | 'justify';

export type BlockScene = {
	text: string;
	/** UTF-16 ranges in order, without gaps; absent = all in `style`. */
	spans?: { from: number; to: number; style: number }[];
	style: number;
	width: number;
	wrap: boolean;
	shrink?: boolean;
	align: Align;
	direction: 'auto' | 'ltr' | 'rtl';
	justifyLast?: Align;
	/** Space above, below, at the left and at the right. */
	pad?: Box4;
	indent?: number;
	lineBox?: { color: Rgba; padX: number; padY: number; radius: number };
};

export type FillBox = { rect: Box4; color: Rgba; radius: number };

export type TextScene = {
	type: 'text';
	/** Font files: see `fonts.ts` for the names; the engine turns them into paths. */
	fonts: string[];
	styles: StyleScene[];
	blocks: BlockScene[];
	/** Where the stack of blocks sits; `anchor` and `items` run from 0 (start) to 1 (end). */
	place?: { x: number; y: number; width: number; height: number; anchor: number; items: number };
	background?: FillBox;
};

/** One piece of text of a unit: `x`, `y` = where its pen starts, on the baseline. */
export type PieceScene = { text: string; style: number; x: number; y: number; rtl?: boolean };

/** Pieces painted together and moved as one: a character, a word or a line of animated text. */
export type UnitScene = {
	pieces: PieceScene[];
	/** Row-major 3 × 3, text box px → text box px (perspective in the last row). */
	matrix: number[];
	opacity: number;
	/** Standard deviations, px of the text box. */
	blur?: [x: number, y: number];
	/** Only this part of the layer shows (before the matrix is applied: it does not move). */
	clip?: Box4;
};

export type UnitsScene = {
	type: 'units';
	fonts: string[];
	styles: StyleScene[];
	units: UnitScene[];
	/**
	 * `apart`: every unit has its own shadow and its own passes. The others put the shadow of all units under all of
	 * them: `perCharacter` paints a unit's strokes and fill before the next unit, `fillsOverStrokes` and
	 * `strokesOverFills` paint all of one kind first.
	 */
	order: 'apart' | 'perCharacter' | 'fillsOverStrokes' | 'strokesOverFills';
	boxes?: FillBox[];
	background?: FillBox;
};

export type InkScene =
	| { type: 'solid'; color: Rgba }
	| { type: 'linear'; start: [number, number]; end: [number, number]; stops: StopScene[] }
	| { type: 'radial'; center: [number, number]; radius: number; focal: [number, number]; stops: StopScene[] };
export type StopScene = { offset: number; color: Rgba };

export type DrawNode =
	| { type: 'group'; blend: string; opacity: number; nodes: DrawNode[] }
	| {
			type: 'path';
			d: string;
			evenOdd?: boolean;
			paint: InkScene;
			stroke?: {
				width: number;
				cap: 'butt' | 'round' | 'square';
				join: 'miter' | 'round' | 'bevel';
				miter: number;
				dash?: number[];
				dashOffset?: number;
			};
			matrix?: number[];
			opacity?: number;
			blend?: string;
			clip?: string;
			cut?: string;
	  };

export type DrawScene = { type: 'draw'; nodes: DrawNode[] };
/** `path` is a `media:<id>` name until the engine resolves it. */
export type SvgScene = { type: 'svg'; path: string; width: number; height: number };

export type Scene = TextScene | UnitsScene | DrawScene | SvgScene;

/** What `measure` answers for a scene (`native/raster/src/measure.rs`). */
export type Measured = {
	ink: Box4 | null;
	width: number;
	height: number;
	lines: [block: number, x: number, width: number, top: number, baseline: number, height: number][];
	cells: (
		| [
				x: number,
				width: number,
				baseline: number,
				line: number,
				inkLeft: number,
				inkTop: number,
				inkRight: number,
				inkBottom: number,
		  ]
		| null
	)[];
	metrics: [ascent: number, descent: number][];
	systemFonts?: boolean;
};
