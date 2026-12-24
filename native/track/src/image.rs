//! 8-bit grey images with a mirrored border, and OpenCV's `pyrDown` on them.
use crate::multiversion;

/// Pixels kept around an image: the largest tracking window (31) plus the overread of the vector loops.
pub const PAD: usize = 48;

/// A `w × h` grey image inside a border of `PAD` px filled by reflection (OpenCV `BORDER_REFLECT_101`).
pub struct Img {
    pub w: usize,
    pub h: usize,
    pub stride: usize,
    data: Vec<u8>,
}

/// `BORDER_REFLECT_101` index.
#[inline(always)]
pub fn reflect(i: isize, n: usize) -> usize {
    let n = n as isize;
    if n == 1 {
        return 0;
    }
    let mut i = i;
    while i < 0 || i >= n {
        i = if i < 0 { -i } else { 2 * n - 2 - i };
    }
    i as usize
}

multiversion! {
    fn down_row(r: [&[u8]; 5], tmp: &mut [u16], out: &mut [u8]) {
        // `r` start two pixels before the row; every sum fits 16 bits (255 · 256).
        let n = tmp.len();
        let [a, b, c, d, e] = r.map(|v| &v[..n]);
        for x in 0..n {
            tmp[x] = a[x] as u16 + e[x] as u16 + 4 * (b[x] as u16 + d[x] as u16) + 6 * c[x] as u16;
        }
        let t = &tmp[..2 * out.len() + 3];
        for (x, o) in out.iter_mut().enumerate() {
            let i = 2 * x;
            let s = t[i] + t[i + 4] + 4 * (t[i + 1] + t[i + 3]) + 6 * t[i + 2];
            *o = ((s + 128) >> 8) as u8;
        }
    }
}

impl Img {
    pub fn new(w: usize, h: usize) -> Img {
        let stride = w + 2 * PAD;
        Img {
            w,
            h,
            stride,
            data: vec![0; stride * (h + 2 * PAD)],
        }
    }

    /// An image from tightly packed rows.
    pub fn from_packed(px: &[u8], w: usize, h: usize) -> Img {
        let mut im = Img::new(w, h);
        for (y, row) in px.chunks_exact(w).take(h).enumerate() {
            im.row_mut(y).copy_from_slice(row);
        }
        im.mirror();
        im
    }

    #[inline(always)]
    pub fn at(&self, x: isize, y: isize) -> usize {
        debug_assert!(x >= -(PAD as isize) && y >= -(PAD as isize));
        ((y + PAD as isize) as usize) * self.stride + (x + PAD as isize) as usize
    }
    /// Pixels from (`x`, `y`) on, border included.
    #[inline(always)]
    pub fn from(&self, x: isize, y: isize) -> &[u8] {
        &self.data[self.at(x, y)..]
    }
    pub fn row(&self, y: usize) -> &[u8] {
        &self.from(0, y as isize)[..self.w]
    }
    pub fn row_mut(&mut self, y: usize) -> &mut [u8] {
        let o = self.at(0, y as isize);
        &mut self.data[o..o + self.w]
    }

    /// Fills the border from the picture.
    pub fn mirror(&mut self) {
        let (w, h, s) = (self.w, self.h, self.stride);
        for y in 0..h {
            let o = (y + PAD) * s;
            let row = &mut self.data[o..o + s];
            for i in 1..=PAD {
                row[PAD - i] = row[PAD + reflect(-(i as isize), w)];
                row[PAD + w - 1 + i] = row[PAD + reflect((w - 1 + i) as isize, w)];
            }
        }
        for i in 1..=PAD {
            for (dst, src) in [
                (PAD - i, PAD + reflect(-(i as isize), h)),
                (PAD + h - 1 + i, PAD + reflect((h - 1 + i) as isize, h)),
            ] {
                self.data.copy_within(src * s..(src + 1) * s, dst * s);
            }
        }
    }

    /// A copy of the rectangle (`x`, `y`, `w`, `h`), with a border of its own.
    pub fn crop(&self, x: usize, y: usize, w: usize, h: usize) -> Img {
        let mut im = Img::new(w, h);
        for r in 0..h {
            im.row_mut(r).copy_from_slice(&self.row(y + r)[x..x + w]);
        }
        im.mirror();
        im
    }

    /// OpenCV `pyrDown`: 5-tap binomial, every second pixel, rounded.
    pub fn pyr_down(&self) -> Img {
        let (w, h) = (self.w.div_ceil(2), self.h.div_ceil(2));
        let mut out = Img::new(w, h);
        let mut tmp = vec![0u16; 2 * w + 3];
        for y in 0..h {
            let c = 2 * y as isize;
            let r = [c - 2, c - 1, c, c + 1, c + 2].map(|y| self.from(-2, y));
            down_row(r, &mut tmp, out.row_mut(y));
        }
        out.mirror();
        out
    }
}

/// The pyramid `calcOpticalFlowPyrLK` builds: halving stops before a side gets to `win`.
pub fn lk_pyramid(base: Img, win: usize, max_level: usize) -> Vec<Img> {
    let mut p = vec![base];
    while p.len() <= max_level {
        let l = &p[p.len() - 1];
        if l.w.div_ceil(2) <= win || l.h.div_ceil(2) <= win {
            break;
        }
        p.push(l.pyr_down());
    }
    p
}
