import { z } from 'zod';

const coordinate = z.number().min(-1e6).max(1e6);
/**
 * What to draw, as `@jasper/raster` makes it from a clip. Checked here only as far as the engine reads it: the
 * rasteriser checks every value and refuses what it cannot draw.
 */
const SceneSchema = z.looseObject({
	type: z.enum(['text', 'units', 'draw']),
	fonts: z.array(z.string().max(200)).max(256).optional(),
});

/** `POST /api/raster/measure`: sizes of texts and shapes, and where the asked pieces of text (UTF-16 ranges) lie. */
export const RasterMeasureRequestSchema = z.object({
	items: z
		.array(
			z.object({
				scene: SceneSchema,
				pieces: z
					.array(z.array(z.tuple([z.number().int().min(0), z.number().int().min(0)])).max(65_536))
					.max(1024)
					.optional(),
			}),
		)
		.min(1)
		.max(1024),
});
export type RasterMeasureRequest = z.infer<typeof RasterMeasureRequestSchema>;

const RefusedSchema = z.object({ refused: z.object({ code: z.string(), detail: z.string() }) });
export const RasterMeasureResponseSchema = z.object({
	/** By item: `Measured` of `@jasper/raster`, or why it cannot be drawn. */
	items: z.array(z.union([RefusedSchema, z.looseObject({ width: z.number(), height: z.number() })])),
});
export type RasterMeasureResponse = z.infer<typeof RasterMeasureResponseSchema>;

/** `POST /api/raster/draw`: the pictures an export draws, as `readRasterPictures` reads them. */
export const RasterDrawRequestSchema = z.object({
	pictures: z
		.array(
			z.object({
				scene: SceneSchema,
				/** Picture pixels per layer pixel. */
				scale: z.number().positive().max(64),
				/** The part of the layer to draw, `[x, y, width, height]`; absent = everything the scene paints. */
				rect: z
					.tuple([coordinate, coordinate, z.number().positive().max(1e6), z.number().positive().max(1e6)])
					.optional(),
			}),
		)
		.min(1)
		.max(256),
});
export type RasterDrawRequest = z.infer<typeof RasterDrawRequestSchema>;

const HeadSchema = z.union([
	RefusedSchema,
	z.object({
		width: z.number().int().positive(),
		height: z.number().int().positive(),
		rect: z.tuple([z.number(), z.number(), z.number(), z.number()]),
	}),
]);
/** A picture is premultiplied RGBA8, row 0 on top, and shows `rect` of the layer. */
export type RasterPictureReply =
	| { refused: { code: string; detail: string } }
	| {
			width: number;
			height: number;
			rect: [x: number, y: number, width: number, height: number];
			pixels: Uint8Array<ArrayBuffer>;
	  };

/** The pictures of a draw response, in the order they were asked: per picture u32 length of the JSON, u32 length of the pixels (little-endian), JSON, pixels. */
export function readRasterPictures(body: ArrayBuffer): RasterPictureReply[] {
	const view = new DataView(body);
	const out: RasterPictureReply[] = [];
	for (let at = 0; at < body.byteLength; ) {
		const [json, bytes] = [view.getUint32(at, true), view.getUint32(at + 4, true)];
		const head = HeadSchema.parse(JSON.parse(new TextDecoder().decode(new Uint8Array(body, at + 8, json))));
		const pixels = new Uint8Array(body, at + 8 + json, bytes);
		if (!('refused' in head) && bytes !== head.width * head.height * 4)
			throw new Error('A picture is cut off');
		out.push('refused' in head ? head : { ...head, pixels });
		at += 8 + json + bytes;
	}
	return out;
}
