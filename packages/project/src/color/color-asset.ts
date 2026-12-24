// Colour assets of a project are LUTs or custom OCIO configurations (bundles), told apart by their content.
import type { Lut } from './lut.ts';
import { parseLutFile } from './lut-formats.ts';
import { isOcioBundle, OcioConfig } from './ocio/index.ts';

export type ColorAsset = Lut | OcioConfig;

export function parseColorAsset(text: string): ColorAsset {
	if (text.trimStart().startsWith('{')) {
		const json = JSON.parse(text) as unknown;
		if (isOcioBundle(json)) return OcioConfig.fromBundle(json);
		throw new Error('Not a colour asset');
	}
	return parseLutFile(text, null);
}
