//! RANSAC homography: a port of OpenCV 4.12 `findHomography(…, RANSAC, …)` (modules/calib3d/src/fundam.cpp,
//! ptsetreg.cpp and levmarq.cpp, modules/core/src/lapack.cpp, Apache-2.0; licenses/ported/opencv-tracking.md): the same
//! random sequence, sample test, normalised DLT, inlier count, stopping rule and Levenberg–Marquardt refinement.

/// Row-major 3 × 3.
pub type H = [f64; 9];
type P = [f32; 2];

/// Eigenvalues (descending) and eigenvectors (rows) of a symmetric matrix: OpenCV's classical Jacobi.
fn eigen<const N: usize>(mut a: [[f64; N]; N]) -> ([f64; N], [[f64; N]; N]) {
    let mut v = [[0f64; N]; N];
    let mut w = [0f64; N];
    let mut ind_r = [0usize; N];
    let mut ind_c = [0usize; N];
    let row_max = |a: &[[f64; N]; N], k: usize| {
        let mut m = k + 1;
        for i in k + 2..N {
            if a[k][m].abs() < a[k][i].abs() {
                m = i;
            }
        }
        m
    };
    let col_max = |a: &[[f64; N]; N], k: usize| {
        let mut m = 0;
        for i in 1..k {
            if a[m][k].abs() < a[i][k].abs() {
                m = i;
            }
        }
        m
    };
    for k in 0..N {
        v[k][k] = 1.0;
        w[k] = a[k][k];
        if k < N - 1 {
            ind_r[k] = row_max(&a, k);
        }
        if k > 0 {
            ind_c[k] = col_max(&a, k);
        }
    }
    for _ in 0..N * N * 30 {
        let mut k = 0;
        let mut mv = a[0][ind_r[0]].abs();
        for i in 1..N - 1 {
            let val = a[i][ind_r[i]].abs();
            if mv < val {
                (mv, k) = (val, i);
            }
        }
        let mut l = ind_r[k];
        for i in 1..N {
            let val = a[ind_c[i]][i].abs();
            if mv < val {
                (mv, k, l) = (val, ind_c[i], i);
            }
        }
        let p = a[k][l];
        if !(p.abs() > f64::EPSILON) {
            break;
        }
        let y = (w[l] - w[k]) * 0.5;
        let mut t = y.abs() + p.hypot(y);
        let mut s = p.hypot(t);
        let c = t / s;
        s = p / s;
        t = (p / t) * p;
        if y < 0.0 {
            (s, t) = (-s, -t);
        }
        a[k][l] = 0.0;
        w[k] -= t;
        w[l] += t;
        let rot = |a0: f64, b0: f64| (a0 * c - b0 * s, a0 * s + b0 * c);
        for i in 0..k {
            (a[i][k], a[i][l]) = rot(a[i][k], a[i][l]);
        }
        for i in k + 1..l {
            (a[k][i], a[i][l]) = rot(a[k][i], a[i][l]);
        }
        for i in l + 1..N {
            (a[k][i], a[l][i]) = rot(a[k][i], a[l][i]);
        }
        for i in 0..N {
            (v[k][i], v[l][i]) = rot(v[k][i], v[l][i]);
        }
        for idx in [k, l] {
            if idx < N - 1 {
                ind_r[idx] = row_max(&a, idx);
            }
            if idx > 0 {
                ind_c[idx] = col_max(&a, idx);
            }
        }
    }
    for k in 0..N - 1 {
        let mut m = k;
        for i in k + 1..N {
            if w[m] < w[i] {
                m = i;
            }
        }
        if k != m {
            w.swap(m, k);
            v.swap(m, k);
        }
    }
    (w, v)
}

fn scaled(h: H) -> H {
    let s = if h[8].abs() > f32::EPSILON as f64 {
        1.0 / h[8]
    } else {
        1.0
    };
    h.map(|v| v * s)
}

fn mul(a: &H, b: &H) -> H {
    std::array::from_fn(|i| (0..3).map(|k| a[i / 3 * 3 + k] * b[k * 3 + i % 3]).sum())
}

/// Normalised DLT over all the points; `None` for degenerate coordinates.
fn dlt(src: &[P], dst: &[P]) -> Option<H> {
    let n = src.len() as f64;
    let centre = |p: &[P]| {
        let s = p
            .iter()
            .fold([0f64; 2], |s, q| [s[0] + q[0] as f64, s[1] + q[1] as f64]);
        [s[0] / n, s[1] / n]
    };
    let spread = |p: &[P], c: [f64; 2]| {
        p.iter().fold([0f64; 2], |s, q| {
            [
                s[0] + (q[0] as f64 - c[0]).abs(),
                s[1] + (q[1] as f64 - c[1]).abs(),
            ]
        })
    };
    let (cs, cd) = (centre(src), centre(dst));
    let (ss, sd) = (spread(src, cs), spread(dst, cd));
    if ss.iter().chain(&sd).any(|v| *v < f64::EPSILON) {
        return None;
    }
    let (ss, sd) = (ss.map(|v| n / v), sd.map(|v| n / v));
    let mut l = [[0f64; 9]; 9];
    for (m, d) in src.iter().zip(dst) {
        let (x, y) = ((d[0] as f64 - cd[0]) * sd[0], (d[1] as f64 - cd[1]) * sd[1]);
        let (u, v) = ((m[0] as f64 - cs[0]) * ss[0], (m[1] as f64 - cs[1]) * ss[1]);
        let lx = [u, v, 1.0, 0.0, 0.0, 0.0, -x * u, -x * v, -x];
        let ly = [0.0, 0.0, 0.0, u, v, 1.0, -y * u, -y * v, -y];
        for j in 0..9 {
            for k in j..9 {
                l[j][k] += lx[j] * lx[k] + ly[j] * ly[k];
            }
        }
    }
    for j in 0..9 {
        for k in 0..j {
            l[j][k] = l[k][j];
        }
    }
    let (_, v) = eigen(l);
    let back = [
        1.0 / sd[0],
        0.0,
        cd[0],
        0.0,
        1.0 / sd[1],
        cd[1],
        0.0,
        0.0,
        1.0,
    ];
    let to = [
        ss[0],
        0.0,
        -cs[0] * ss[0],
        0.0,
        ss[1],
        -cs[1] * ss[1],
        0.0,
        0.0,
        1.0,
    ];
    Some(scaled(mul(&mul(&back, &v[8]), &to)))
}

fn collinear(p: &[P; 4]) -> bool {
    let i = p[3];
    for j in 0..3 {
        let d1 = [(p[j][0] - i[0]) as f64, (p[j][1] - i[1]) as f64];
        for q in &p[..j] {
            let d2 = [(q[0] - i[0]) as f64, (q[1] - i[1]) as f64];
            let tol = f32::EPSILON as f64 * (d1[0].abs() + d1[1].abs() + d2[0].abs() + d2[1].abs());
            if (d2[0] * d1[1] - d2[1] * d1[0]).abs() <= tol {
                return true;
            }
        }
    }
    false
}

/// The sample is usable: no three points in line with the last, and every triple keeps its orientation.
fn consistent(s: &[P; 4], d: &[P; 4]) -> bool {
    if collinear(s) || collinear(d) {
        return false;
    }
    let det = |p: &[P; 4], t: [usize; 3]| {
        let [a, b, c] = t.map(|i| p[i].map(|v| v as f64));
        a[0] * (b[1] - c[1]) - a[1] * (b[0] - c[0]) + (b[0] * c[1] - b[1] * c[0])
    };
    let flipped = [[0, 1, 2], [1, 2, 3], [0, 2, 3], [0, 1, 3]]
        .iter()
        .filter(|t| det(s, **t) * det(d, **t) < 0.0)
        .count();
    flipped == 0 || flipped == 4
}

/// Marks the points within √`t2` of their image; returns how many there are.
fn inliers(h: &H, src: &[P], dst: &[P], t2: f32, mask: &mut [bool]) -> usize {
    let f = h.map(|v| v as f32);
    let mut n = 0;
    for ((m, d), on) in src.iter().zip(dst).zip(mask) {
        let w = 1.0 / (f[6] * m[0] + f[7] * m[1] + f[8]);
        let dx = (f[0] * m[0] + f[1] * m[1] + f[2]) * w - d[0];
        let dy = (f[3] * m[0] + f[4] * m[1] + f[5]) * w - d[1];
        *on = dx * dx + dy * dy <= t2;
        n += *on as usize;
    }
    n
}

/// Residuals' squared norm, largest residual, JᵀJ and Jᵀr of the reprojection error.
fn normal(h: &H, src: &[P], dst: &[P], jac: bool) -> (f64, f64, [[f64; 9]; 9], [f64; 9]) {
    let mut a = [[0f64; 9]; 9];
    let mut v = [0f64; 9];
    let (mut s, mut top) = (0f64, 0f64);
    for (m, d) in src.iter().zip(dst) {
        let (x, y) = (m[0] as f64, m[1] as f64);
        let w = h[6] * x + h[7] * y + h[8];
        let w = if w.abs() > f64::EPSILON { 1.0 / w } else { 0.0 };
        let xi = (h[0] * x + h[1] * y + h[2]) * w;
        let yi = (h[3] * x + h[4] * y + h[5]) * w;
        let r = [xi - d[0] as f64, yi - d[1] as f64];
        s += r[0] * r[0] + r[1] * r[1];
        top = top.max(r[0].abs()).max(r[1].abs());
        if jac {
            let j0 = [
                x * w,
                y * w,
                w,
                0.0,
                0.0,
                0.0,
                -x * w * xi,
                -y * w * xi,
                -w * xi,
            ];
            let j1 = [
                0.0,
                0.0,
                0.0,
                x * w,
                y * w,
                w,
                -x * w * yi,
                -y * w * yi,
                -w * yi,
            ];
            for i in 0..9 {
                v[i] += j0[i] * r[0] + j1[i] * r[1];
                for k in 0..9 {
                    a[i][k] += j0[i] * j0[k] + j1[i] * j1[k];
                }
            }
        }
    }
    (s, top, a, v)
}

/// Pseudo-inverse of a symmetric matrix through its eigenvalues (OpenCV `DECOMP_EIG`).
fn pinv(a: [[f64; 9]; 9]) -> [[f64; 9]; 9] {
    let (w, v) = eigen(a);
    let floor = w.iter().sum::<f64>() * f64::EPSILON * 2.0;
    let mut o = [[0f64; 9]; 9];
    for (l, e) in w.iter().zip(&v) {
        if l.abs() > floor {
            for i in 0..9 {
                for k in 0..9 {
                    o[i][k] += e[i] * e[k] / l;
                }
            }
        }
    }
    o
}

/// OpenCV's Levenberg–Marquardt on the nine elements (`LMSolver`, 10 iterations).
fn refine(h: H, src: &[P], dst: &[P]) -> H {
    const ITERS: usize = 10;
    let eps = f32::EPSILON as f64;
    let dot = |a: &[f64; 9], b: &[f64; 9]| a.iter().zip(b).map(|(x, y)| x * y).sum::<f64>();
    let mut x = h;
    let (mut s, mut top, mut a, mut v) = normal(&x, src, dst, true);
    let d0: [f64; 9] = std::array::from_fn(|i| a[i][i]);
    let (mut lambda, mut lc) = (1f64, 0.75f64);
    for iter in 1.. {
        let mut ap = a;
        for i in 0..9 {
            ap[i][i] += lambda * d0[i];
        }
        let inv = pinv(ap);
        let d: [f64; 9] = std::array::from_fn(|i| dot(&inv[i], &v));
        let xd: H = std::array::from_fn(|i| x[i] - d[i]);
        let sd = normal(&xd, src, dst, false).0;
        let ds: f64 = (0..9).map(|i| d[i] * (2.0 * v[i] - dot(&a[i], &d))).sum();
        let r = (s - sd) / if ds.abs() > f64::EPSILON { ds } else { 1.0 };
        if r > 0.75 {
            lambda *= 0.5;
            if lambda < lc {
                lambda = 0.0;
            }
        } else if r < 0.25 {
            let t = dot(&d, &v);
            let mut nu =
                ((sd - s) / if t.abs() > f64::EPSILON { t } else { 1.0 } + 2.0).clamp(2.0, 10.0);
            if lambda == 0.0 {
                let inv = pinv(a);
                lc = 1.0 / (0..9).fold(f64::EPSILON, |m, i| m.max(inv[i][i].abs()));
                lambda = lc;
                nu *= 0.5;
            }
            lambda *= nu;
        }
        if sd < s {
            x = xd;
            (s, top, a, v) = normal(&x, src, dst, true);
        }
        if iter >= ITERS || d.iter().fold(0f64, |m, v| m.max(v.abs())) < eps || top < eps {
            break;
        }
    }
    x
}

fn update_iters(confidence: f64, outliers: f64, max: usize) -> usize {
    let num = (1.0 - confidence).max(f64::MIN_POSITIVE);
    let denom = 1.0 - (1.0 - outliers).powi(4);
    if denom < f64::MIN_POSITIVE {
        return 0;
    }
    let (num, denom) = (num.ln(), denom.ln());
    if denom >= 0.0 || -num >= max as f64 * -denom {
        max
    } else {
        (num / denom).round_ties_even() as usize
    }
}

/// Homography `src → dst` and its inliers.
pub fn find_homography(
    src: &[P],
    dst: &[P],
    threshold: f64,
    max_iters: usize,
    confidence: f64,
) -> Option<(H, Vec<bool>)> {
    let n = src.len();
    if n < 4 {
        return None;
    }
    let t2 = (threshold * threshold) as f32;
    if n == 4 {
        return dlt(src, dst).map(|h| (h, vec![true; 4]));
    }
    let mut state = u64::MAX;
    let mut uniform = || {
        state = (state as u32 as u64)
            .wrapping_mul(4164903690)
            .wrapping_add(state >> 32);
        (state as u32 % n as u32) as usize
    };
    let mut best: Option<Vec<bool>> = None;
    let mut good = 0;
    let mut mask = vec![false; n];
    let mut iters = max_iters.max(1);
    let mut it = 0;
    while it < iters {
        let mut sample = None;
        for _ in 0..10_000 {
            let mut idx = [0usize; 4];
            for i in 0..4 {
                idx[i] = uniform();
                while idx[..i].contains(&idx[i]) {
                    idx[i] = uniform();
                }
            }
            let (s, d) = (idx.map(|i| src[i]), idx.map(|i| dst[i]));
            if consistent(&s, &d) {
                sample = Some((s, d));
                break;
            }
        }
        let Some((s, d)) = sample else { break };
        it += 1;
        let Some(h) = dlt(&s, &d) else { continue };
        let c = inliers(&h, src, dst, t2, &mut mask);
        if c > good.max(3) {
            good = c;
            best = Some(mask.clone());
            iters = update_iters(confidence, (n - c) as f64 / n as f64, iters);
        }
    }
    let mut on = best?;
    let pick = |p: &[P]| {
        p.iter()
            .zip(&on)
            .filter(|(_, k)| **k)
            .map(|(q, _)| *q)
            .collect::<Vec<P>>()
    };
    let (s, d) = (pick(src), pick(dst));
    let h = scaled(refine(dlt(&s, &d)?, &s, &d));
    inliers(&h, src, dst, t2, &mut on);
    Some((h, on))
}
