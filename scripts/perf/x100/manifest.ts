// The manifest of a reference folder (golden.ts writes it, run.ts reads it).
import type { PickedFrame } from './features.ts';

export const frameFile = (frame: number) => `f${String(frame).padStart(6, '0')}.png`;
export type Manifest = {
	/** The checkout, and the last commit that changed what renders in it (apps, packages, native). */
	commit: string;
	code: string;
	at: string;
	projectId: string;
	sequenceId: string;
	documentSha256: string;
	path: string;
	graphics: string;
	width: number;
	height: number;
	frames: (PickedFrame & { file: string; sha256: string; ms: number; warnings?: string[] })[];
	failed: { frame: number; error: string }[];
	mix?: { file: string; sha256: string; ms: number; result: unknown };
};
