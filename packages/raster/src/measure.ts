import type { Measured, Scene } from './scene.ts';

/** Asks the rasteriser for the sizes of a scene; `pieces`: UTF-16 ranges per block whose cells are wanted, in order. */
export type MeasureScene = (scene: Scene, pieces?: [number, number][][]) => Promise<Measured>;
