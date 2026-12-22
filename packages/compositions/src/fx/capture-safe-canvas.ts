// HTML-in-Canvas cannot capture updates from desynchronized 2D canvases in headless Chrome or Electron.
// Disable this latency hint for Remotion video canvases; the Player owns their paint timing.
export function installCaptureSafeCanvases(): void {
	if (typeof HTMLCanvasElement === 'undefined') return;
	const proto = HTMLCanvasElement.prototype as HTMLCanvasElement & { __jasperCaptureSafe?: true };
	if (proto.__jasperCaptureSafe) return;
	const original = proto.getContext;
	const patched = function (
		this: HTMLCanvasElement,
		type: string,
		options?: CanvasRenderingContext2DSettings | WebGLContextAttributes | ImageBitmapRenderingContextSettings,
	) {
		if (
			type === '2d' &&
			options &&
			typeof options === 'object' &&
			'desynchronized' in options &&
			options.desynchronized
		)
			return original.call(this, type, { ...options, desynchronized: false });
		return original.call(this, type, options);
	};
	Object.defineProperty(proto, 'getContext', { value: patched, writable: true, configurable: true });
	Object.defineProperty(proto, '__jasperCaptureSafe', { value: true, configurable: true });
}

/**
 * Marks an HTML-in-Canvas host and the element it draws. Chrome 158 replaced the `layoutsubtree` attribute (the only
 * one Remotion 4.0.499 sets) with `content="drawable"` on the canvas and `drawable` on the captured element, and
 * refuses a capture without them; earlier versions ignore both.
 */
export function markDrawable(canvas: HTMLCanvasElement): void {
	canvas.setAttribute('content', 'drawable');
	for (const child of canvas.children) child.setAttribute('drawable', '');
}
