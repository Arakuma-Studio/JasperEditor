/** Why the rasteriser cannot draw something as the browser does. `code` is stable; the message is for people. */
export class RasterRefusal extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}
