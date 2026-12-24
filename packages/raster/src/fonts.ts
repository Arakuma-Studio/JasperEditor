// Fonts by name, not by URL: a face is the path of its file in the engine's font routes (`inter/inter-latin-700-normal.
// woff2`, `library/<id>.ttf`). Session URLs carry origins and signatures, which would change every key.
import type { RenderSnapshot } from '@jasper/project';
import { RasterRefusal } from './refusal.ts';

export type FaceList = RenderSnapshot['fonts'];

/** `fallback:<weight>:<style>`: the app's own text font, for characters the chosen font does not have. */
export const fallbackFont = (weight: number, italic: boolean) =>
	`fallback:${weight}:${italic ? 'italic' : 'normal'}`;

/** The document face a style uses: exact weight and style, else any face of the font (as the text layer picks it). */
export function faceFor(fonts: FaceList, fontId: string, weight: number, italic: boolean) {
	return (
		fonts.find((f) => f.fontId === fontId && f.weight === weight && (f.style === 'italic') === italic) ??
		fonts.find((f) => f.fontId === fontId)
	);
}

/** The font file's name in a face URL; null = not one of the engine's fonts. */
export function fontRef(url: string): string | null {
	const m = /(?:^|\/)fonts\/([^?#]+)/.exec(url);
	if (!m) return null;
	try {
		const ref = decodeURIComponent(m[1]!);
		return /^[\w./-]+$/.test(ref) && !ref.includes('..') ? ref : null;
	} catch {
		return null;
	}
}

/** Collects the fonts of a scene and gives each style its list. */
export class FontTable {
	readonly names: string[] = [];

	constructor(private readonly faces: FaceList) {}

	/** The files a style draws with, best first: its face, the rest of that face's alphabet, the app's text font. */
	list(fontId: string, weight: number, italic: boolean): number[] {
		const face = faceFor(this.faces, fontId, weight, italic);
		if (face && ((weight >= 600 && face.weight < 600) || (italic && face.style !== 'italic')))
			throw new RasterRefusal('synthetic-face', 'a bold or italic the browser makes up from another face');
		const ref = face ? fontRef(face.url) : null;
		const names = [fallbackFont(weight, italic)];
		if (ref) {
			// Bundled faces are split into alphabets and the snapshot names the first one.
			if (ref.includes('-latin-') && !ref.includes('-latin-ext-'))
				names.unshift(ref.replace('-latin-', '-latin-ext-'));
			names.unshift(ref);
		}
		return names.map((n) => this.index(n));
	}

	private index(name: string): number {
		const at = this.names.indexOf(name);
		return at >= 0 ? at : this.names.push(name) - 1;
	}
}
