// float16 ↔ float32 (IEEE 754 half, round to nearest even)
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function half(v: number): number {
	f32[0] = v;
	const x = u32[0];
	const sign = (x >>> 16) & 0x8000;
	const e8 = (x >>> 23) & 0xff;
	let mant = x & 0x7fffff;
	if (e8 === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
	const exp = e8 - 127 + 15;
	if (exp >= 31) return sign | 0x7c00;
	if (exp <= 0) {
		if (exp < -10) return sign;
		mant |= 0x800000;
		const shift = 14 - exp;
		const half = mant >> shift;
		const rem = mant & ((1 << shift) - 1);
		const mid = 1 << (shift - 1);
		return sign | (rem > mid || (rem === mid && half & 1) ? half + 1 : half);
	}
	const h = sign | (exp << 10) | (mant >> 13);
	const rem = mant & 0x1fff;
	return rem > 0x1000 || (rem === 0x1000 && h & 1) ? h + 1 : h;
}
const halfTable = new Float32Array(65536);
for (let h = 0; h < 65536; h++) {
	const s = h & 0x8000 ? -1 : 1;
	const e = (h >> 10) & 0x1f;
	const m = h & 0x3ff;
	halfTable[h] =
		e === 0
			? s * m * 2 ** -24
			: e === 31
				? m
					? Number.NaN
					: s * Number.POSITIVE_INFINITY
				: s * (1 + m / 1024) * 2 ** (e - 15);
}

export const toHalf = (values: Float32Array): Uint16Array => {
	const out = new Uint16Array(values.length);
	for (let i = 0; i < out.length; i++) out[i] = half(values[i]!);
	return out;
};

export const fromHalf = (values: Uint16Array): Float32Array => {
	const out = new Float32Array(values.length);
	for (let i = 0; i < out.length; i++) out[i] = halfTable[values[i]!]!;
	return out;
};
