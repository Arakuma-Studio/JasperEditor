// Picture and sound differences for the x100 comparator. Pictures are compared as they are shown: composited over black
// (a layer moved off the frame leaves the reference PNG transparent there, and an encoded frame black).
import { diffImages, type Rgba8 } from '../../../packages/testkit/src/index.ts';

export type PictureMetrics = {
	/** Mean SSIM of the BT.709 Y, U and V planes at 4:4:4 (ffmpeg's `ssim`, as the parity tests measure it). */
	ssim: number;
	/** Lowest mean SSIM (luma) of a 64×64 tile, and the tile's top-left corner: a small wrong layer shows here first. */
	worstTile: { ssim: number; x: number; y: number };
	psnr: number;
	max: number;
	mean: number;
	/** Share of channel values within 3 levels, and more than 24 levels apart. */
	within3: number;
	over24: number;
};

/** BT.709 limited-range planes of the picture's RGB. */
function yuv(img: Rgba8): [Float32Array, Float32Array, Float32Array] {
	const n = img.width * img.height;
	const out: [Float32Array, Float32Array, Float32Array] = [
		new Float32Array(n),
		new Float32Array(n),
		new Float32Array(n),
	];
	for (let i = 0; i < n; i++) {
		const r = img.data[i * 4]!;
		const g = img.data[i * 4 + 1]!;
		const b = img.data[i * 4 + 2]!;
		const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
		out[0][i] = Math.round(16 + (219 / 255) * y);
		out[1][i] = Math.round(128 + ((224 / 255) * (b - y)) / 1.8556);
		out[2][i] = Math.round(128 + ((224 / 255) * (r - y)) / 1.5748);
	}
	return out;
}

/** ffmpeg's SSIM of one plane: 8×8 windows every 4 samples. Returns the window map as well. */
export function ssimPlane(a: Float32Array, b: Float32Array, w: number, h: number) {
	const bw = w >> 2;
	const bh = h >> 2;
	const s1 = new Float64Array(bw * bh);
	const s2 = new Float64Array(bw * bh);
	const ss = new Float64Array(bw * bh);
	const s12 = new Float64Array(bw * bh);
	for (let by = 0; by < bh; by++)
		for (let bx = 0; bx < bw; bx++) {
			let p1 = 0;
			let p2 = 0;
			let sq = 0;
			let x12 = 0;
			for (let y = 0; y < 4; y++) {
				const row = (by * 4 + y) * w + bx * 4;
				for (let x = 0; x < 4; x++) {
					const u = a[row + x]!;
					const v = b[row + x]!;
					p1 += u;
					p2 += v;
					sq += u * u + v * v;
					x12 += u * v;
				}
			}
			const i = by * bw + bx;
			s1[i] = p1;
			s2[i] = p2;
			ss[i] = sq;
			s12[i] = x12;
		}
	const C1 = 0.01 * 0.01 * 255 * 255 * 64;
	const C2 = 0.03 * 0.03 * 255 * 255 * 64 * 63;
	const mw = Math.max(0, bw - 1);
	const mh = Math.max(0, bh - 1);
	const map = new Float32Array(mw * mh);
	let sum = 0;
	for (let y = 0; y < mh; y++)
		for (let x = 0; x < mw; x++) {
			const i = y * bw + x;
			const four = (p: Float64Array) => p[i]! + p[i + 1]! + p[i + bw]! + p[i + bw + 1]!;
			const f1 = four(s1);
			const f2 = four(s2);
			const vars = four(ss) * 64 - f1 * f1 - f2 * f2;
			const covar = four(s12) * 64 - f1 * f2;
			const v = ((2 * f1 * f2 + C1) * (2 * covar + C2)) / ((f1 * f1 + f2 * f2 + C1) * (vars + C2));
			map[y * mw + x] = v;
			sum += v;
		}
	return { mean: map.length ? sum / map.length : 1, map, mw, mh };
}

/** Compares two opaque pictures of one size. */
export function comparePictures(a: Rgba8, b: Rgba8): PictureMetrics {
	const d = diffImages(a, b);
	let sum = 0;
	let sq = 0;
	let near = 0;
	let far = 0;
	for (let i = 0; i < a.data.length; i++) {
		if ((i & 3) === 3) continue;
		const v = Math.abs(a.data[i]! - b.data[i]!);
		sum += v;
		sq += v * v;
		if (v <= 3) near++;
		else if (v > 24) far++;
	}
	const n = Math.max(1, a.width * a.height * 3);
	const [pa, pb] = [yuv(a), yuv(b)];
	const planes = pa.map((p, i) => ssimPlane(p, pb[i]!, a.width, a.height));
	const luma = planes[0]!;
	const worstTile = { ssim: 1, x: 0, y: 0 };
	const T = 16; // windows are 4 samples apart: a 64×64 tile
	for (let ty = 0; ty < luma.mh; ty += T)
		for (let tx = 0; tx < luma.mw; tx += T) {
			let s = 0;
			let c = 0;
			for (let y = ty; y < Math.min(luma.mh, ty + T); y++)
				for (let x = tx; x < Math.min(luma.mw, tx + T); x++) {
					s += luma.map[y * luma.mw + x]!;
					c++;
				}
			if (s / c < worstTile.ssim) Object.assign(worstTile, { ssim: s / c, x: tx * 4, y: ty * 4 });
		}
	return {
		ssim: planes.reduce((s, p) => s + p.mean, 0) / 3,
		worstTile,
		psnr: sq === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10((255 * 255 * n) / sq),
		max: d.maxAbs,
		mean: sum / n,
		within3: near / n,
		over24: far / n,
	};
}

export type SoundMetrics = {
	samples: { ref: number; cand: number };
	/** Samples the candidate is late by (negative: early), at the loudest second near the start, middle and end. */
	lag: { at: number; samples: number }[];
	/** After alignment by the median lag: largest and RMS difference (linear, full scale = 1), and the RMS one in dB
	 *  below the reference's own RMS. */
	peakError: number;
	rmsError: number;
	residualDb: number;
	/** Least-squares gain of the candidate against the reference (dB). */
	gainDb: number;
};

const MAX_LAG = 2400;

/** `ref` and `cand`: interleaved float samples with `channels` channels at one rate. */
export function compareSound(
	ref: Float32Array,
	cand: Float32Array,
	channels: number,
	rate: number,
): SoundMetrics {
	const mono = (x: Float32Array) => {
		const n = Math.floor(x.length / channels);
		const out = new Float32Array(n);
		for (let i = 0; i < n; i++) for (let c = 0; c < channels; c++) out[i] = out[i]! + x[i * channels + c]!;
		return out;
	};
	const a = mono(ref);
	const b = mono(cand);
	const win = Math.min(rate, Math.floor(a.length / 3));
	const lag: SoundMetrics['lag'] = [];
	for (const [from, to] of [
		[0, 1 / 3],
		[1 / 3, 2 / 3],
		[2 / 3, 1],
	] as const) {
		let at = -1;
		let loudest = 0;
		for (let s = Math.floor(from * a.length); s + win <= to * a.length; s += win) {
			let e = 0;
			for (let i = s; i < s + win; i += 4) e += a[i]! * a[i]!;
			if (e > loudest) {
				loudest = e;
				at = s;
			}
		}
		if (at < 0) continue;
		let best = { l: 0, score: Number.NEGATIVE_INFINITY };
		for (let l = -MAX_LAG; l <= MAX_LAG; l++) {
			let dot = 0;
			let e = 0;
			for (let i = at; i < at + win; i++) {
				const v = b[i + l] ?? 0;
				dot += a[i]! * v;
				e += v * v;
			}
			const score = e > 0 ? dot / Math.sqrt(e) : Number.NEGATIVE_INFINITY;
			if (score > best.score || (score === best.score && Math.abs(l) < Math.abs(best.l))) best = { l, score };
		}
		lag.push({ at: at / rate, samples: best.l });
	}
	const shift = [...lag].sort((x, y) => x.samples - y.samples)[lag.length >> 1]?.samples ?? 0;
	let peak = 0;
	let err = 0;
	let own = 0;
	let dot = 0;
	let n = 0;
	for (let i = 0; i < a.length; i++) {
		const j = i + shift;
		if (j < 0 || j >= b.length) continue;
		for (let c = 0; c < channels; c++) {
			const u = ref[i * channels + c]!;
			const v = cand[j * channels + c]!;
			const d = Math.abs(u - v);
			if (d > peak) peak = d;
			err += d * d;
			own += u * u;
			dot += u * v;
			n++;
		}
	}
	const rms = Math.sqrt(err / Math.max(1, n));
	return {
		samples: { ref: a.length, cand: b.length },
		lag,
		peakError: peak,
		rmsError: rms,
		residualDb: err === 0 ? Number.NEGATIVE_INFINITY : 10 * Math.log10(err / Math.max(own, 1e-20)),
		gainDb: own > 0 && dot > 0 ? 20 * Math.log10(dot / own) : 0,
	};
}
