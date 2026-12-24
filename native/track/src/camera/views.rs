//! Two-view geometry of the camera solver (`apps/engine/src/camtrack/core/geometry.ts`, after EffectCraft's
//! `geometry.rs` and `fit.rs`, licenses/ported/three-d.md), from Hartley & Zisserman, *Multiple View Geometry*, and
//! Ma et al., *An Invitation to 3-D Vision*. Image points are normalised `x = (u − c) / f`; a camera is `(R, C)` with
//! `X_cam = R (X − C)`.
use super::linalg::*;
use crate::multiversion;
use rayon::prelude::*;

pub type P2 = [f64; 2];

/// A deterministic xorshift generator (RANSAC samples).
pub struct Rng(u32);
impl Rng {
    pub fn new(seed: u32) -> Rng {
        Rng(if seed == 0 { 0x9e3779b9 } else { seed })
    }
    fn below(&mut self, n: usize) -> usize {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        x as usize % n.max(1)
    }
    /// Distinct indices below `n`; `None` when they do not turn up.
    pub fn sample<const K: usize>(&mut self, n: usize) -> Option<[usize; K]> {
        let mut out = [usize::MAX; K];
        let mut len = 0;
        for _ in 0..1000 {
            let c = self.below(n);
            if !out[..len].contains(&c) {
                out[len] = c;
                len += 1;
                if len == K {
                    return Some(out);
                }
            }
        }
        None
    }
}

/// Correspondences, one array per coordinate.
#[derive(Default, Clone)]
pub struct Pairs {
    pub a: [Vec<f64>; 2],
    pub b: [Vec<f64>; 2],
}
impl Pairs {
    pub fn new(pairs: impl Iterator<Item = (P2, P2)>) -> Pairs {
        let mut o = Pairs::default();
        pairs.for_each(|(p, q)| o.push(p, q));
        o
    }
    pub fn push(&mut self, p: P2, q: P2) {
        for k in 0..2 {
            self.a[k].push(p[k]);
            self.b[k].push(q[k]);
        }
    }
    pub fn len(&self) -> usize {
        self.a[0].len()
    }
    pub fn get(&self, i: usize) -> (P2, P2) {
        ([self.a[0][i], self.a[1][i]], [self.b[0][i], self.b[1][i]])
    }
    pub fn iter(&self) -> impl Iterator<Item = (P2, P2)> {
        (0..self.len()).map(|i| self.get(i))
    }
    pub fn pick(&self, idx: &[usize]) -> Pairs {
        Pairs::new(idx.iter().map(|i| self.get(*i)))
    }
    pub fn keep(&self, on: &[bool]) -> Pairs {
        Pairs::new(self.iter().zip(on).filter(|(_, on)| **on).map(|(p, _)| p))
    }
}

fn centroid(p: &[Vec<f64>; 2]) -> P2 {
    let n = p[0].len().max(1) as f64;
    [0, 1].map(|k| p[k].iter().sum::<f64>() / n)
}
/// Hartley normalisation: centroid to the origin, mean distance √2. The scale and the centroid.
fn normalizer(p: &[Vec<f64>; 2]) -> (f64, P2) {
    let c = centroid(p);
    let n = p[0].len().max(1) as f64;
    let d = p[0]
        .iter()
        .zip(&p[1])
        .map(|(x, y)| hypot(x - c[0], y - c[1]))
        .sum::<f64>()
        / n;
    (
        if d > 1e-12 {
            std::f64::consts::SQRT_2 / d
        } else {
            1.0
        },
        c,
    )
}
fn norm_matrix((s, c): (f64, P2)) -> M3 {
    [[s, 0.0, -s * c[0]], [0.0, s, -s * c[1]], [0.0, 0.0, 1.0]]
}

/// Which two-view matrix the 8-point method makes.
#[derive(Clone, Copy, PartialEq)]
pub enum Epipolar {
    Essential,
    Fundamental,
}

/// Normalised 8-point method: `bᵀ E a = 0`, with the essential constraint or rank 2.
pub fn eight_point(p: &Pairs, kind: Epipolar) -> Option<M3> {
    if p.len() < 8 {
        return None;
    }
    let (t1, t2) = (norm_matrix(normalizer(&p.a)), norm_matrix(normalizer(&p.b)));
    let rows: Vec<[f64; 9]> = p
        .iter()
        .map(|(x, y)| {
            let (px, py) = (t1[0][0] * x[0] + t1[0][2], t1[1][1] * x[1] + t1[1][2]);
            let (qx, qy) = (t2[0][0] * y[0] + t2[0][2], t2[1][1] * y[1] + t2[1][2]);
            [qx * px, qx * py, qx, qy * px, qy * py, qy, px, py, 1.0]
        })
        .collect();
    let e = null_vector(&rows);
    let en = [[e[0], e[1], e[2]], [e[3], e[4], e[5]], [e[6], e[7], e[8]]];
    match kind {
        Epipolar::Essential => {
            let (u, s, v) = svd3(&mm(&mt(&t2), &mm(&en, &t1)));
            let m = (s[0] + s[1]) * 0.5;
            (m > 0.0 && m.is_finite()).then(|| mm(&u.map(|r| [r[0], r[1], 0.0]), &mt(&v)))
        }
        Epipolar::Fundamental => {
            let (u, s, v) = svd3(&en);
            let f = mm(&u.map(|r| [r[0] * s[0], r[1] * s[1], 0.0]), &mt(&v));
            Some(mm(&mt(&t2), &mm(&f, &t1))).filter(all_finite)
        }
    }
}

multiversion! {
    /// Squared Sampson distances to `bᵀ E a = 0` (H&Z §11.4.3).
    fn sampson(e: &M3, ax: &[f64], ay: &[f64], bx: &[f64], by: &[f64], out: &mut [f64]) {
        let n = out.len();
        let (ax, ay, bx, by) = (&ax[..n], &ay[..n], &bx[..n], &by[..n]);
        for i in 0..n {
            let ex = [0, 1, 2].map(|r| e[r][0] * ax[i] + e[r][1] * ay[i] + e[r][2]);
            let et = [0, 1].map(|c| e[0][c] * bx[i] + e[1][c] * by[i] + e[2][c]);
            let num = bx[i] * ex[0] + by[i] * ex[1] + ex[2];
            let den = ex[0] * ex[0] + ex[1] * ex[1] + et[0] * et[0] + et[1] * et[1];
            out[i] = if den < 1e-300 { f64::INFINITY } else { num * num / den };
        }
    }
}
fn sampson2(e: &M3, p: &Pairs) -> Vec<f64> {
    let mut out = vec![0.0; p.len()];
    sampson(e, &p.a[0], &p.a[1], &p.b[0], &p.b[1], &mut out);
    out
}

/// Count and error sum of the distances below `t2`.
fn tally(d: &[f64], t2: f64) -> (usize, f64) {
    d.iter()
        .filter(|d| **d < t2)
        .fold((0, 0.0), |(c, e), d| (c + 1, e + d))
}

/// Samples per parallel round of a RANSAC; the outcome is that of trying them one by one.
const ROUND: usize = 24;

/// Tries samples until enough were tried for the best one: `accept` gets the results in sample order and returns
/// the new number of samples to try, or `None` to stop.
fn ransac<const K: usize, T: Send>(
    n: usize,
    rng: &mut Rng,
    max: usize,
    fit: impl Fn([usize; K]) -> Option<T> + Sync,
    mut accept: impl FnMut(usize, T) -> Option<usize>,
) {
    let mut limit = max;
    let mut done = 0;
    while done < limit {
        let samples: Vec<Option<[usize; K]>> = (0..ROUND.min(limit - done))
            .map(|_| rng.sample(n))
            .collect();
        let fits: Vec<Option<T>> = samples.par_iter().map(|s| s.and_then(&fit)).collect();
        for f in fits {
            if done >= limit {
                return;
            }
            if let Some(f) = f {
                match accept(done, f) {
                    Some(l) => limit = limit.min(l),
                    None => return,
                }
            }
            done += 1;
        }
    }
}

/// Samples needed for 99 % confidence at an inlier share `good` of whole samples.
fn needed(good: f64) -> f64 {
    (0.01f64.ln() / (1.0 - good).max(1e-12).ln()).ceil()
}

/// RANSAC essential matrix (inliers: Sampson distance below `thr`), refitted on its inliers.
pub fn ransac_essential(
    p: &Pairs,
    thr: f64,
    iterations: usize,
    seed: u32,
) -> Option<(M3, Vec<bool>)> {
    let n = p.len();
    if n < 8 {
        return None;
    }
    let t2 = thr * thr;
    let mut rng = Rng::new(seed.wrapping_add(1).wrapping_mul(0x9e3779b1) | 1);
    let mut best: Option<(usize, f64, M3)> = None;
    let fit = |idx: [usize; 8]| {
        let e = eight_point(&p.pick(&idx), Epipolar::Essential)?;
        let (c, err) = tally(&sampson2(&e, p), t2);
        Some((c, err, e))
    };
    ransac(n, &mut rng, iterations, fit, |_, (c, err, e)| {
        if best
            .as_ref()
            .is_some_and(|b| c < b.0 || (c == b.0 && err >= b.1))
        {
            return Some(iterations);
        }
        best = Some((c, err, e));
        let good = (c as f64 / n as f64).powi(8);
        Some(if good > 1e-9 {
            needed(good).max(30.0) as usize
        } else {
            iterations
        })
    });
    let mut e = best?.2;
    let inliers = |e: &M3| {
        sampson2(e, p)
            .iter()
            .map(|d| *d < t2)
            .collect::<Vec<bool>>()
    };
    for _ in 0..2 {
        let Some(e2) = eight_point(&p.keep(&inliers(&e)), Epipolar::Essential) else {
            break;
        };
        e = e2;
    }
    let on = inliers(&e);
    Some((e, on))
}

/// Inliers of the best RANSAC fundamental matrix (all when there are too few matches to tell).
pub fn epipolar_inliers(p: &Pairs, thr: f64, seed: u32) -> Vec<bool> {
    let n = p.len();
    if n < 16 {
        return vec![true; n];
    }
    let t2 = thr * thr;
    let mut rng = Rng::new(seed | 1);
    let mut best: Option<(usize, Vec<bool>)> = None;
    let fit = |idx: [usize; 8]| {
        let f = eight_point(&p.pick(&idx), Epipolar::Fundamental)?;
        let on: Vec<bool> = sampson2(&f, p).iter().map(|d| *d < t2).collect();
        Some((on.iter().filter(|v| **v).count(), on))
    };
    ransac(n, &mut rng, 200, fit, |_, (c, on)| {
        if best.as_ref().is_some_and(|b| c <= b.0) {
            return Some(200);
        }
        best = Some((c, on));
        let good = (c as f64 / n as f64).powi(8);
        Some(if good > 1e-9 {
            needed(good).max(20.0) as usize
        } else {
            200
        })
    });
    let Some((_, on)) = best else {
        return vec![true; n];
    };
    match eight_point(&p.keep(&on), Epipolar::Fundamental) {
        Some(f) => sampson2(&f, p).iter().map(|d| *d < t2).collect(),
        None => on,
    }
}

/// The four `(R, t)` with `x2 ~ R x1 + t` (|t| = 1) of an essential matrix (H&Z Result 9.19).
pub fn decompose_essential(e: &M3) -> [(M3, V3); 4] {
    let (u, _, v) = svd3(e);
    let positive = |m: M3| {
        if det3(&m) < 0.0 {
            m.map(|r| [r[0], r[1], -r[2]])
        } else {
            m
        }
    };
    let (u, v) = (positive(u), positive(v));
    let w = [[0.0, -1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]];
    let r1 = mm(&u, &mm(&w, &mt(&v)));
    let r2 = mm(&u, &mm(&mt(&w), &mt(&v)));
    let t = col(&u, 2);
    [(r1, t), (r1, scale(t, -1.0)), (r2, t), (r2, scale(t, -1.0))]
}

/// A camera `(R, C)`.
#[derive(Clone, Copy)]
pub struct Pose {
    pub r: M3,
    pub c: V3,
}
impl Pose {
    pub const IDENTITY: Pose = Pose { r: I3, c: [0.0; 3] };
    /// From `x_cam = R X + t`.
    pub fn from_rt(r: M3, t: V3) -> Pose {
        Pose {
            r,
            c: scale(mtv(&r, t), -1.0),
        }
    }
    pub fn to_cam(self, x: V3) -> V3 {
        mv(&self.r, sub(x, self.c))
    }
}

/// Linear (DLT) triangulation from normalised observations (H&Z §12.2).
pub fn triangulate(views: impl Iterator<Item = (Pose, P2)>) -> Option<V3> {
    let mut ata = [[0.0; 4]; 4];
    for (p, x) in views {
        let t = scale(mv(&p.r, p.c), -1.0);
        let rows: [[f64; 4]; 3] = std::array::from_fn(|i| [p.r[i][0], p.r[i][1], p.r[i][2], t[i]]);
        for k in 0..2 {
            let a: [f64; 4] = std::array::from_fn(|j| x[k] * rows[2][j] - rows[k][j]);
            let n = f64::max(1e-300, a.iter().map(|v| v * v).sum::<f64>().sqrt());
            for i in 0..4 {
                for j in 0..4 {
                    ata[i][j] += a[i] * a[j] / (n * n);
                }
            }
        }
    }
    let h = sym_eigen(&ata).1[0];
    if h[3].abs() < 1e-12 {
        return None;
    }
    let x = [h[0] / h[3], h[1] / h[3], h[2] / h[3]];
    x.iter().all(|v| v.is_finite()).then_some(x)
}

/// Angle (degrees) between the rays from two camera centres to `x`.
pub fn ray_angle(a: V3, b: V3, x: V3) -> f64 {
    dot(normalize(sub(x, a)), normalize(sub(x, b)))
        .clamp(-1.0, 1.0)
        .acos()
        * 180.0
        / std::f64::consts::PI
}

/// Squared reprojection error (normalised units), `None` behind the camera.
pub fn reproj2(pose: &Pose, x: V3, o: P2) -> Option<f64> {
    let c = pose.to_cam(x);
    if c[2] <= 1e-9 {
        return None;
    }
    let (u, v) = (c[0] / c[2] - o[0], c[1] / c[2] - o[1]);
    Some(u * u + v * v)
}

/// The essential decomposition with the most points in front of both cameras.
pub fn select_pose(cands: &[(M3, V3)], p: &Pairs) -> Option<Pose> {
    let mut best: Option<(usize, Pose)> = None;
    for (r, t) in cands {
        let p2 = Pose::from_rt(*r, *t);
        let front = |(a, b): (P2, P2)| {
            triangulate([(Pose::IDENTITY, a), (p2, b)].into_iter())
                .is_some_and(|x| x[2] > 0.0 && p2.to_cam(x)[2] > 0.0)
        };
        let c = p.iter().filter(|m| front(*m)).count();
        if best.as_ref().is_none_or(|b| c > b.0) {
            best = Some((c, p2));
        }
    }
    best.map(|b| b.1)
}

/// Poses `(R, t/d)` of a calibrated planar homography `H ~ R + t nᵀ / d` (Ma et al. §5.3.3) that put the plane in
/// front of the first camera.
pub fn decompose_homography(h: &M3, p: &Pairs) -> Vec<(M3, V3)> {
    let (_, s, _) = svd3(h);
    if s[1] <= 1e-12 {
        return vec![];
    }
    let mut hn = mscale(h, 1.0 / s[1]);
    let pos = p
        .iter()
        .filter(|(a, b)| dot([b[0], b[1], 1.0], mv(&hn, [a[0], a[1], 1.0])) > 0.0)
        .count();
    if pos * 2 < p.len() {
        hn = mscale(&hn, -1.0);
    }
    let (vals, vecs) = sym_eigen(&mm(&mt(&hn), &hn));
    let [v3, v2, v1] = vecs;
    let s1 = vals[2].max(1.0);
    let s3 = vals[0].clamp(0.0, 1.0);
    if s1 - s3 < 1e-10 {
        return vec![(nearest_rotation(&hn), [0.0; 3])];
    }
    let k = (s1 - s3).sqrt();
    let (a1, a3) = ((1.0 - s3).sqrt(), (s1 - 1.0).sqrt());
    let mut out = vec![];
    for u in [
        scale(add(scale(v1, a1), scale(v3, a3)), 1.0 / k),
        scale(sub(scale(v1, a1), scale(v3, a3)), 1.0 / k),
    ] {
        let uu = from_cols(v2, u, cross(v2, u));
        let (hv2, hu) = (mv(&hn, v2), mv(&hn, u));
        let ww = from_cols(hv2, hu, cross(hv2, hu));
        let r = mm(&ww, &mt(&uu));
        let n = cross(v2, u);
        let t = mv(&madd(&hn, &r, -1.0), n);
        for sgn in [1.0, -1.0] {
            let n2 = scale(n, sgn);
            let front = p
                .iter()
                .filter(|(a, _)| dot(n2, [a[0], a[1], 1.0]) > 0.0)
                .count();
            if front * 2 >= p.len() {
                out.push((r, scale(t, sgn)));
            }
        }
    }
    out
}

/// Solves an 8×8 system (Gauss–Jordan with partial pivoting); `None` when singular.
fn solve8(a: &[[f64; 8]; 8], b: &[f64; 8]) -> Option<[f64; 8]> {
    let mut m: [[f64; 9]; 8] =
        std::array::from_fn(|i| std::array::from_fn(|j| if j < 8 { a[i][j] } else { b[i] }));
    for c in 0..8 {
        let p = (c + 1..8).fold(c, |p, r| if m[r][c].abs() > m[p][c].abs() { r } else { p });
        if m[p][c].abs() < 1e-14 {
            return None;
        }
        m.swap(c, p);
        let pivot = m[c];
        for (r, row) in m.iter_mut().enumerate() {
            let f = row[c] / pivot[c];
            if r != c && f != 0.0 {
                for k in c..9 {
                    row[k] -= f * pivot[k];
                }
            }
        }
    }
    let x: [f64; 8] = std::array::from_fn(|i| m[i][8] / m[i][i]);
    x.iter().all(|v| v.is_finite()).then_some(x)
}

/// Least-squares homography `a → b` (normalised DLT, h33 = 1).
fn homography_ls(p: &Pairs) -> Option<M3> {
    if p.len() < 4 {
        return None;
    }
    let ((ks, cs), (kd, cd)) = (normalizer(&p.a), normalizer(&p.b));
    let (mut a, mut b) = ([[0.0; 8]; 8], [0.0; 8]);
    for (s, d) in p.iter() {
        let (x, y) = ((s[0] - cs[0]) * ks, (s[1] - cs[1]) * ks);
        let (u, v) = ((d[0] - cd[0]) * kd, (d[1] - cd[1]) * kd);
        for (r, t) in [
            ([x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y], u),
            ([0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y], v),
        ] {
            for i in 0..8 {
                b[i] += r[i] * t;
                for j in 0..8 {
                    a[i][j] += r[i] * r[j];
                }
            }
        }
    }
    let h = solve8(&a, &b)?;
    let hn = [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1.0]];
    let back = [
        [1.0 / kd, 0.0, cd[0]],
        [0.0, 1.0 / kd, cd[1]],
        [0.0, 0.0, 1.0],
    ];
    let m = mm(&back, &mm(&hn, &norm_matrix((ks, cs))));
    if m[2][2].abs() < 1e-12 {
        return None;
    }
    Some(mscale(&m, 1.0 / m[2][2])).filter(all_finite)
}

multiversion! {
    /// Squared distances of the points of `b` from where `h` puts those of `a`.
    fn transfer(h: &M3, ax: &[f64], ay: &[f64], bx: &[f64], by: &[f64], out: &mut [f64]) {
        let n = out.len();
        let (ax, ay, bx, by) = (&ax[..n], &ay[..n], &bx[..n], &by[..n]);
        for i in 0..n {
            let [u, v, w] = [0, 1, 2].map(|r| h[r][0] * ax[i] + h[r][1] * ay[i] + h[r][2]);
            let (dx, dy) = (u / w - bx[i], v / w - by[i]);
            out[i] = dx * dx + dy * dy;
        }
    }
}

/// RANSAC homography (inliers: transfer distance below `thr`), refitted on its inliers.
pub fn ransac_homography(
    p: &Pairs,
    thr: f64,
    iterations: usize,
    seed: u32,
) -> Option<(M3, Vec<bool>)> {
    let n = p.len();
    if n < 4 {
        return None;
    }
    let t2 = thr * thr;
    let distances = |h: &M3| {
        let mut out = vec![0.0; n];
        transfer(h, &p.a[0], &p.a[1], &p.b[0], &p.b[1], &mut out);
        out
    };
    let mut rng = Rng::new(seed.wrapping_add(7).wrapping_mul(0x9e3779b1) | 1);
    let mut best: Option<(usize, f64, M3)> = None;
    let fit = |idx: [usize; 4]| {
        let h = homography_ls(&p.pick(&idx))?;
        let (c, e) = tally(&distances(&h), t2);
        Some((c, e, h))
    };
    ransac(n, &mut rng, iterations, fit, |it, (c, e, h)| {
        if best
            .as_ref()
            .is_some_and(|b| c < b.0 || (c == b.0 && e >= b.1))
        {
            return Some(iterations);
        }
        best = Some((c, e, h));
        let good = (c as f64 / n as f64).powi(4);
        if good >= 1.0 {
            return None;
        }
        Some(if good > 1e-9 {
            needed(good).max((it + 1) as f64) as usize
        } else {
            iterations
        })
    });
    let mut h = best?.2;
    let inliers = |h: &M3| distances(h).iter().map(|d| *d < t2).collect::<Vec<bool>>();
    let mut on = inliers(&h);
    for _ in 0..2 {
        let q = p.keep(&on);
        if q.len() < 4 {
            break;
        }
        if let Some(r) = homography_ls(&q) {
            h = r;
        }
        on = inliers(&h);
    }
    Some((h, on))
}
