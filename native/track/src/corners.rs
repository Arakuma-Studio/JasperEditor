//! Shi–Tomasi corners: a port of OpenCV 4.12 `goodFeaturesToTrack` (modules/imgproc/src/featureselect.cpp and
//! corner.cpp, Apache-2.0; licenses/ported/opencv-tracking.md; block 3, gradient 3) with its single-precision
//! arithmetic, computed only over the mask's rectangle.
use crate::image::{Img, reflect};
use crate::multiversion;
use crate::team::{Slots, Team};

/// Where corners may be: `on` (nonzero = allowed) covers the rectangle (`x`, `y`, `w`, `h`) of the image.
pub struct Mask {
    pub x: usize,
    pub y: usize,
    pub w: usize,
    pub h: usize,
    pub on: Vec<u8>,
}

impl Mask {
    pub fn full(w: usize, h: usize) -> Mask {
        Mask {
            x: 0,
            y: 0,
            w,
            h,
            on: vec![255; w * h],
        }
    }

    /// Clears a filled circle, exactly the pixels of OpenCV `circle(…, thickness = -1)` (drawing.cpp `Circle`).
    pub fn punch(&mut self, cx: i64, cy: i64, radius: i64) {
        let (mut err, mut dx, mut dy, mut plus, mut minus) =
            (0i64, radius, 0i64, 1i64, (radius << 1) - 1);
        while dx >= dy {
            for (half, off) in [(dx, dy), (dy, dx)] {
                let a = (cx - half).max(self.x as i64);
                let b = (cx + half).min((self.x + self.w) as i64 - 1);
                for y in [cy - off, cy + off] {
                    if a <= b && y >= self.y as i64 && y < (self.y + self.h) as i64 {
                        let o = (y as usize - self.y) * self.w;
                        self.on[o + a as usize - self.x..=o + b as usize - self.x].fill(0);
                    }
                }
            }
            dy += 1;
            err += plus;
            plus += 2;
            if err > 0 {
                err -= minus;
                dx -= 1;
                minus -= 2;
            }
        }
    }
}

const SCALE: f32 = (1.0 / (4.0 * 3.0 * 255.0f64)) as f32;

multiversion! {
    /// Products of the scaled Sobel derivatives of a row; the rows start one pixel before it.
    fn products(a: &[u8], b: &[u8], c: &[u8], t: &mut [f32], xx: &mut [f32], xy: &mut [f32], yy: &mut [f32]) {
        let n = xx.len();
        let (a, b, c) = (&a[..n + 2], &b[..n + 2], &c[..n + 2]);
        let (up, down) = t.split_at_mut(n);
        let (up, down, xy, yy) = (&mut up[..n], &mut down[..n], &mut xy[..n], &mut yy[..n]);
        // OpenCV scales the smoothing kernel: each smoothed row is rounded before the difference (dy), and the
        // difference is exact before the scaled column filter (dx).
        for x in 0..n {
            up[x] = a[x + 1] as f32 * (2.0 * SCALE) + (a[x] as f32 + a[x + 2] as f32) * SCALE;
            down[x] = c[x + 1] as f32 * (2.0 * SCALE) + (c[x] as f32 + c[x + 2] as f32) * SCALE;
        }
        for x in 0..n {
            let d = |r: &[u8]| (r[x + 2] as i32 - r[x] as i32) as f32;
            let dx = d(b) * (2.0 * SCALE) + (d(a) + d(c)) * SCALE;
            let dy = down[x] - up[x];
            xx[x] = dx * dx;
            xy[x] = dx * dy;
            yy[x] = dy * dy;
        }
    }
}

multiversion! {
    /// Sums of three neighbours of a row that starts one pixel before `out`.
    fn sum3(row: &[f32], out: &mut [f64]) {
        let n = out.len();
        let row = &row[..n + 2];
        for x in 0..n {
            out[x] = row[x] as f64 + row[x + 1] as f64 + row[x + 2] as f64;
        }
    }
}

multiversion! {
    /// Smaller eigenvalue of the 3 × 3 box sums, from the sums of three rows of each product.
    fn min_eigen(rows: [[&[f64]; 3]; 3], tmp: &mut [f32], out: &mut [f32]) {
        let n = out.len();
        let rows = rows.map(|p| p.map(|r| &r[..n]));
        let (a, rest) = tmp.split_at_mut(n);
        let (b, c) = rest.split_at_mut(n);
        let c = &mut c[..n];
        for (o, p) in [&mut *a, &mut *b, &mut *c].into_iter().zip(rows) {
            for x in 0..n {
                o[x] = (p[0][x] + p[1][x] + p[2][x]) as f32;
            }
        }
        for x in 0..n {
            let (a, b, c) = (a[x] * 0.5, b[x], c[x] * 0.5);
            out[x] = (a + c) - ((a - c) * (a - c) + b * b).sqrt();
        }
    }
}

const BAND: usize = 24;

/// Up to `max` corners at least `min_distance` apart, best first.
pub fn good_features(
    team: &Team,
    im: &Img,
    mask: &Mask,
    max: usize,
    quality: f64,
    min_distance: f64,
) -> Vec<[f32; 2]> {
    // The eigenvalues are needed one pixel around the mask (local maxima), inside the image.
    let (x0, x1) = (mask.x.saturating_sub(1), (mask.x + mask.w + 1).min(im.w));
    let (y0, y1) = (mask.y.saturating_sub(1), (mask.y + mask.h + 1).min(im.h));
    if x1 <= x0 + 2 || y1 <= y0 + 2 || mask.w == 0 || mask.h == 0 {
        return Vec::new();
    }
    let (w, h) = (x1 - x0, y1 - y0);
    let mut eig = vec![0f32; w * h];
    let bands = h.div_ceil(BAND);
    let slots = Slots::new(&mut eig);
    let peaks = team.map(bands, |b| {
        let (r0, r1) = (y0 + b * BAND, (y0 + (b + 1) * BAND).min(y1));
        // Products of the image rows r0 − 1 … r1, one extra column on each side, summed over three columns.
        let n = w + 2;
        let mut row = [(); 3].map(|()| vec![0f32; n]);
        let mut cov = [(); 3].map(|()| vec![0f64; w * (r1 - r0 + 2)]);
        let mut t = vec![0f32; 3 * n];
        for (k, r) in (r0 as isize - 1..=r1 as isize).enumerate() {
            // Outside the picture the products are mirrored, not recomputed.
            let y = reflect(r, im.h) as isize;
            let x = x0 as isize - 2;
            let [xx, xy, yy] = &mut row;
            products(
                im.from(x, y - 1),
                im.from(x, y),
                im.from(x, y + 1),
                &mut t[..2 * n],
                xx,
                xy,
                yy,
            );
            for (row, p) in row.iter_mut().zip(&mut cov) {
                if x0 == 0 {
                    row[0] = row[1 + reflect(-1, im.w)];
                }
                if x1 == im.w {
                    row[n - 1] = row[1 + reflect(im.w as isize, im.w) - x0];
                }
                sum3(row, &mut p[k * w..(k + 1) * w]);
            }
        }
        let mut peak = f32::NEG_INFINITY;
        for r in r0..r1 {
            let k = r - r0;
            let rows = [0, 1, 2].map(|p| [0, 1, 2].map(|d| &cov[p][(k + d) * w..(k + d + 1) * w]));
            let o = (r - y0) * w;
            // SAFETY: each row belongs to one band.
            let out = unsafe { slots.range(o..o + w) };
            min_eigen(rows, &mut t[..3 * w], out);
            if r >= mask.y && r < mask.y + mask.h {
                let m = &mask.on[(r - mask.y) * mask.w..][..mask.w];
                for (v, &on) in out[mask.x - x0..].iter().zip(m) {
                    if on != 0 && *v > peak {
                        peak = *v;
                    }
                }
            }
        }
        peak
    });
    let peak = peaks.into_iter().fold(f32::NEG_INFINITY, f32::max);
    if peak == f32::NEG_INFINITY {
        return Vec::new();
    }
    let floor = (peak as f64 * quality) as f32;
    let eig = &eig;
    let found = team.map(bands, |b| {
        let mut out: Vec<(f32, u32)> = Vec::new();
        let (r0, r1) = (y0 + b * BAND, (y0 + (b + 1) * BAND).min(y1));
        for y in r0.max(mask.y).max(1)..r1.min(mask.y + mask.h).min(im.h - 1) {
            let m = &mask.on[(y - mask.y) * mask.w..][..mask.w];
            let o = (y - y0) * w;
            let (up, row, down) = (&eig[o - w..o], &eig[o..o + w], &eig[o + w..o + 2 * w]);
            for x in mask.x.max(1)..(mask.x + mask.w).min(im.w - 1) {
                let i = x - x0;
                let v = row[i];
                if !(v > floor) || v == 0.0 || m[x - mask.x] == 0 {
                    continue;
                }
                let near = |r: &[f32]| r[i - 1].max(r[i]).max(r[i + 1]);
                if near(up).max(near(row)).max(near(down)) <= v {
                    out.push((v, (y * im.w + x) as u32));
                }
            }
        }
        out
    });
    let mut cand: Vec<(f32, u32)> = found.concat();
    // Strongest first, then the later address, as OpenCV sorts pointers.
    cand.sort_unstable_by(|a, b| b.0.total_cmp(&a.0).then(b.1.cmp(&a.1)));
    let mut kept: Vec<[f32; 2]> = Vec::with_capacity(max);
    let cell = (min_distance.round_ties_even() as usize).max(1);
    let (gw, gh) = (im.w.div_ceil(cell), im.h.div_ceil(cell));
    let mut grid: Vec<Vec<[f32; 2]>> = vec![Vec::new(); gw * gh];
    let d2 = min_distance * min_distance;
    for (_, at) in cand {
        let (x, y) = (at as usize % im.w, at as usize / im.w);
        let p = [x as f32, y as f32];
        if min_distance >= 1.0 {
            let (cx, cy) = (x / cell, y / cell);
            let close = (cy.saturating_sub(1)..=(cy + 1).min(gh - 1)).any(|yy| {
                (cx.saturating_sub(1)..=(cx + 1).min(gw - 1)).any(|xx| {
                    grid[yy * gw + xx].iter().any(|q| {
                        let (dx, dy) = (p[0] - q[0], p[1] - q[1]);
                        ((dx * dx + dy * dy) as f64) < d2
                    })
                })
            });
            if close {
                continue;
            }
            grid[cy * gw + cx].push(p);
        }
        kept.push(p);
        if kept.len() == max {
            break;
        }
    }
    kept
}
