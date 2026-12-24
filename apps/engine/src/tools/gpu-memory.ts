import { execFile } from 'node:child_process';

/** Memory of the graphics card left to the desktop and its programs (MB). */
export const DESKTOP_VRAM_MB = 1000;

/** Free memory of the NVIDIA card (MB), or null without one (or without its tools). */
export function freeVramMb(): Promise<number | null> {
	return new Promise((resolve) => {
		execFile(
			'nvidia-smi',
			['--query-gpu=memory.free', '--format=csv,noheader,nounits'],
			{ encoding: 'utf8', timeout: 5000, windowsHide: true },
			(error, out) => {
				const mb = Number.parseInt(out, 10);
				resolve(error || !Number.isFinite(mb) ? null : mb);
			},
		);
	});
}
