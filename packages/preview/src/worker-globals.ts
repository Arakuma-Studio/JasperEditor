// Imported first by the worker. anime.js (text presets, through @jasper/raster) takes a scope without `window` for Node
// and reads Node's timers while it loads; nothing here runs its loop.
const scope = globalThis as unknown as Record<string, unknown>;
scope.setImmediate ??= (f: () => void) => setTimeout(f, 0);
scope.clearImmediate ??= (id: number) => clearTimeout(id);
