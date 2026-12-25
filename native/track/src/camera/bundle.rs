//! Sparse bundle adjustment (`apps/engine/src/camtrack/core/bundle.ts`, after EffectCraft's `bundle.rs`,
//! licenses/ported/three-d.md): Levenberg–Marquardt over cameras and points, the points eliminated by the Schur
//! complement (Triggs et al., "Bundle Adjustment — A Modern Synthesis", §6). Residuals are reprojection errors in
//! pixels with a Huber loss; rotations update multiplicatively, focal lengths in log space.
//!
//! The work is split by points, by cameras (block rows of the reduced system) and by blocks of rows of its
//! factorisation. Every split has a fixed size, so the sums are the same for any number of threads.
use super::linalg::*;
use super::views::{P2, Pose};
use crate::multiversion;
use crate::team::Slots;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

/// Radial lens distortion `p_d = p (1 + k1 ρ² + k2 ρ⁴)`, ρ = distance from the principal point / `radius`.
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
pub struct Distortion {
    pub k1: f64,
    pub k2: f64,
    pub radius: f64,
}
impl Distortion {
    fn factor(&self, p: P2) -> f64 {
        let r2 = (p[0] * p[0] + p[1] * p[1]) / (self.radius * self.radius);
        1.0 + self.k1 * r2 + self.k2 * r2 * r2
    }
    /// Ideal → distorted (pixels relative to the principal point).
    #[inline(always)]
    fn distort(&self, p: P2) -> P2 {
        if self.radius <= 0.0 {
            return p;
        }
        let k = self.factor(p);
        [p[0] * k, p[1] * k]
    }
    /// Distorted → ideal (fixed-point iteration).
    pub fn undistort(&self, q: P2) -> P2 {
        if self.radius <= 0.0 || (self.k1 == 0.0 && self.k2 == 0.0) {
            return q;
        }
        let mut p = q;
        for _ in 0..30 {
            let k = self.factor(p);
            if k.abs() < 1e-6 {
                break;
            }
            p = [q[0] / k, q[1] / k];
        }
        p
    }
    /// `d distort / d p` and `d distort / d (k1, k2)` (rows x, y).
    fn jacobian(&self, p: P2) -> ([P2; 2], [P2; 2]) {
        if self.radius <= 0.0 {
            return ([[1.0, 0.0], [0.0, 1.0]], [[0.0; 2]; 2]);
        }
        let rr = self.radius * self.radius;
        let r2 = (p[0] * p[0] + p[1] * p[1]) / rr;
        let d = 1.0 + self.k1 * r2 + self.k2 * r2 * r2;
        let g = (self.k1 + 2.0 * self.k2 * r2) * 2.0 / rr;
        (
            [
                [d + p[0] * g * p[0], p[0] * g * p[1]],
                [p[1] * g * p[0], d + p[1] * g * p[1]],
            ],
            [[p[0] * r2, p[0] * r2 * r2], [p[1] * r2, p[1] * r2 * r2]],
        )
    }
}

#[derive(Clone, Copy)]
pub struct Cam {
    pub pose: Pose,
    pub f: f64,
    pub dist: Distortion,
}
impl Cam {
    /// Residual (pixels) of one observation; `None` behind the camera.
    #[inline(always)]
    pub fn residual(&self, x: V3, uv: P2) -> Option<P2> {
        let p = self.pose.to_cam(x);
        if p[2] <= 1e-9 {
            return None;
        }
        let q = self
            .dist
            .distort([self.f * p[0] / p[2], self.f * p[1] / p[2]]);
        Some([q[0] - uv[0], q[1] - uv[1]])
    }
    /// Length of the residual.
    pub fn error(&self, x: V3, uv: P2) -> Option<f64> {
        self.residual(x, uv).map(|r| hypot(r[0], r[1]))
    }
}

/// Camera `cam` sees point `pt` at `uv` (pixels relative to the principal point).
#[derive(Clone, Copy)]
pub struct Obs {
    pub cam: u32,
    pub pt: u32,
    pub uv: P2,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Focal {
    Fixed,
    Shared,
    /// One per camera, with a smoothness prior.
    PerCamera(f64),
}

#[derive(Clone, Copy)]
pub struct Options {
    pub focal: Focal,
    pub fix_points: bool,
    pub fix_centers: bool,
    /// Hold the first camera (gauge).
    pub fix_first: bool,
    /// Huber threshold (pixels).
    pub huber: f64,
    pub max_iter: usize,
    pub distortion: bool,
}

const BEHIND: f64 = 1e6;
/// Points per task.
const POINTS: usize = 32;
/// Observations from which a problem is worth the pool.
const LARGE: usize = 6000;
/// A camera's own unknowns: rotation, centre, focal length.
const OWN: usize = 7;
/// Unknowns shared by all cameras: focal length, k1, k2.
const GLOBALS: usize = 3;

fn each(n: usize, parallel: bool, f: impl Fn(usize) + Sync + Send) {
    if parallel {
        (0..n).into_par_iter().for_each(f)
    } else {
        (0..n).for_each(f)
    }
}
fn collect<T: Send>(n: usize, parallel: bool, f: impl Fn(usize) -> T + Sync + Send) -> Vec<T> {
    if parallel {
        (0..n).into_par_iter().map(f).collect()
    } else {
        (0..n).map(f).collect()
    }
}

multiversion! {
    /// `row[i] −= y · w[i]` for the 3-vectors `w`.
    fn eliminate(row: &mut [f64], y: &V3, wx: &[f64], wy: &[f64], wz: &[f64]) {
        let n = row.len();
        let (wx, wy, wz) = (&wx[..n], &wy[..n], &wz[..n]);
        for i in 0..n {
            row[i] -= y[0] * wx[i] + y[1] * wy[i] + y[2] * wz[i];
        }
    }
}

/// Columns factored at a time.
const PANEL: usize = 32;

multiversion! {
    /// `row −= Σ l[k] · panel[k]`, four rows of the panel at a time.
    fn update(row: &mut [f64], l: &[f64], panel: &[f64], stride: usize) {
        let n = row.len();
        let mut k = 0;
        while k + 4 <= l.len() {
            let [a, b, c, d] = [0, 1, 2, 3].map(|i| &panel[(k + i) * stride..][..n]);
            for i in 0..n {
                row[i] -= l[k] * a[i] + l[k + 1] * b[i] + (l[k + 2] * c[i] + l[k + 3] * d[i]);
            }
            k += 4;
        }
        while k < l.len() {
            let a = &panel[k * stride..][..n];
            for i in 0..n {
                row[i] -= l[k] * a[i];
            }
            k += 1;
        }
    }
}

/// Solves `A x = b` for a symmetric positive definite `A` given by its lower triangle (`n × n`, row-major): blocked
/// Cholesky. `a` is overwritten; `b` becomes `x`.
fn cholesky_solve(a: &mut [f64], n: usize, b: &mut [f64], parallel: bool) -> bool {
    let mut panel = vec![0.0; PANEL * n];
    let mut at = 0;
    while at < n {
        let end = (at + PANEL).min(n);
        let (top, below) = a.split_at_mut(end * n);
        for j in at..end {
            for k in at..=j {
                let mut s = top[j * n + k];
                for i in at..k {
                    s -= top[j * n + i] * top[k * n + i];
                }
                if k < j {
                    top[j * n + k] = s / top[k * n + k];
                } else if s > 0.0 && s.is_finite() {
                    top[j * n + j] = s.sqrt();
                } else {
                    return false;
                }
            }
        }
        let rest = n - end;
        let top = &*top;
        let parallel = parallel && rest > 128;
        let solve = |row: &mut [f64]| {
            for k in at..end {
                let mut s = row[k];
                for i in at..k {
                    s -= row[i] * top[k * n + i];
                }
                row[k] = s / top[k * n + k];
            }
        };
        if parallel {
            below.par_chunks_mut(n).with_min_len(8).for_each(solve)
        } else {
            below.chunks_mut(n).for_each(solve)
        }
        for (r, row) in below.chunks(n).enumerate() {
            for k in at..end {
                panel[(k - at) * rest + r] = row[k];
            }
        }
        let trailing = |(r, row): (usize, &mut [f64])| {
            let (l, row) = row.split_at_mut(end);
            update(&mut row[..=r], &l[at..], &panel, rest);
        };
        if parallel {
            below
                .par_chunks_mut(n)
                .enumerate()
                .with_min_len(4)
                .for_each(trailing);
        } else {
            below.chunks_mut(n).enumerate().for_each(trailing);
        }
        at = end;
    }
    for i in 0..n {
        let mut s = b[i];
        for k in 0..i {
            s -= a[i * n + k] * b[k];
        }
        b[i] = s / a[i * n + i];
    }
    for i in (0..n).rev() {
        b[i] /= a[i * n + i];
        let x = b[i];
        for k in 0..i {
            b[k] -= a[i * n + k] * x;
        }
    }
    b.iter().all(|v| v.is_finite())
}

/// Normal equations of one point: `V` (upper triangle xx xy xz yy yz zz), the right side, and the coupling with the
/// global unknowns.
#[derive(Clone, Copy, Default)]
struct PointSystem {
    v: [f64; 6],
    b: V3,
    g: [V3; GLOBALS],
}

/// Normal equations of the cameras over a block of points.
#[derive(Clone)]
struct CamSystem {
    own: Vec<([[f64; OWN]; OWN], [f64; OWN], [[f64; OWN]; GLOBALS])>,
    globals: ([[f64; GLOBALS]; GLOBALS], [f64; GLOBALS]),
}

/// Unknowns: per camera its rotation, centre and focal length (those that are free), then the global ones.
struct Layout {
    start: Vec<usize>,
    len: Vec<usize>,
    pose: usize,
    per_camera: bool,
    globals: usize,
    n: usize,
}
impl Layout {
    fn new(cams: usize, o: &Options) -> Layout {
        let pose = if o.fix_centers { 3 } else { 6 };
        let per_camera = matches!(o.focal, Focal::PerCamera(_));
        let len: Vec<usize> = (0..cams)
            .map(|i| if o.fix_first && i == 0 { 0 } else { pose } + per_camera as usize)
            .collect();
        let mut n = 0;
        let mut start = vec![];
        for l in &len {
            start.push(n);
            n += l;
        }
        let globals = (o.focal == Focal::Shared) as usize + if o.distortion { 2 } else { 0 };
        Layout {
            start,
            len,
            pose,
            per_camera,
            globals,
            n: n + globals,
        }
    }
    /// The focal unknown of a camera.
    fn focal(&self, i: usize) -> usize {
        self.start[i] + self.len[i] - 1
    }
}

struct Problem<'a> {
    obs: Vec<Obs>,
    /// Observations of point `j`: `first[j]..first[j + 1]`, by camera.
    first: Vec<usize>,
    /// Observations by camera.
    by_cam: Vec<Vec<u32>>,
    /// Where the coupling block of an observation starts.
    at: Vec<usize>,
    l: Layout,
    o: &'a Options,
    parallel: bool,
}

/// Coupling of the camera unknowns with the points: a 3-vector per unknown and observation.
struct Coupling([Vec<f64>; 3]);

impl Problem<'_> {
    fn blocks(&self) -> usize {
        (self.first.len() - 1).div_ceil(POINTS)
    }
    fn points(&self, block: usize) -> std::ops::Range<usize> {
        block * POINTS..((block + 1) * POINTS).min(self.first.len() - 1)
    }

    /// Total robust cost.
    fn cost(&self, cams: &[Cam], pts: &[V3]) -> f64 {
        let k = self.o.huber;
        let part = |b: usize| {
            let r = self.points(b);
            let mut c = 0.0;
            for ob in &self.obs[self.first[r.start]..self.first[r.end]] {
                c += match cams[ob.cam as usize].residual(pts[ob.pt as usize], ob.uv) {
                    Some(r) => {
                        let e2 = r[0] * r[0] + r[1] * r[1];
                        if e2 <= k * k {
                            e2
                        } else {
                            2.0 * k * e2.sqrt() - k * k
                        }
                    }
                    None => BEHIND,
                };
            }
            c
        };
        let mut c: f64 = collect(self.blocks(), self.parallel, part).iter().sum();
        if let Focal::PerCamera(prior) = self.o.focal {
            for w in cams.windows(2) {
                c += (prior * (w[0].f.ln() - w[1].f.ln())).powi(2);
            }
        }
        c
    }

    /// The normal equations at the current estimate.
    fn assemble(
        &self,
        cams: &[Cam],
        pts: &[V3],
        points: &mut [PointSystem],
        w: &mut Coupling,
    ) -> CamSystem {
        let (l, o) = (&self.l, self.o);
        let zero = CamSystem {
            own: vec![([[0.0; OWN]; OWN], [0.0; OWN], [[0.0; OWN]; GLOBALS]); cams.len()],
            globals: Default::default(),
        };
        let systems = Slots::new(points);
        let [wx, wy, wz] = &mut w.0;
        let (wx, wy, wz) = (Slots::new(wx), Slots::new(wy), Slots::new(wz));
        let part = |block: usize| {
            let mut sys = zero.clone();
            for j in self.points(block) {
                let mut ps = PointSystem::default();
                for (ob, at) in self.obs[self.first[j]..self.first[j + 1]]
                    .iter()
                    .zip(&self.at[self.first[j]..])
                {
                    let ci = ob.cam as usize;
                    let c = &cams[ci];
                    let len = l.len[ci];
                    // SAFETY: every observation has its own range.
                    let [wx, wy, wz] = [&wx, &wy, &wz].map(|w| unsafe { w.range(*at..*at + len) });
                    let xc = c.pose.to_cam(pts[j]);
                    if xc[2] <= 1e-9 {
                        wx.fill(0.0);
                        wy.fill(0.0);
                        wz.fill(0.0);
                        continue;
                    }
                    let iz = 1.0 / xc[2];
                    let p0 = [c.f * xc[0] * iz, c.f * xc[1] * iz];
                    let pd = c.dist.distort(p0);
                    let r = [pd[0] - ob.uv[0], pd[1] - ob.uv[1]];
                    let e = hypot(r[0], r[1]);
                    let wt = if e <= o.huber { 1.0 } else { o.huber / e };
                    let a0 = [
                        [c.f * iz, 0.0, -c.f * xc[0] * iz * iz],
                        [0.0, c.f * iz, -c.f * xc[1] * iz * iz],
                    ];
                    let (dj, dk) = c.dist.jacobian(p0);
                    let a = dj.map(|d| [0, 1, 2].map(|k| d[0] * a0[0][k] + d[1] * a0[1][k]));
                    let p = dj.map(|d| d[0] * p0[0] + d[1] * p0[1]);
                    // Camera-side Jacobian, x and y rows.
                    let mut jc = [[0.0; OWN]; 2];
                    for (row, a) in jc.iter_mut().zip(&a) {
                        let mut n = 0;
                        if len >= l.pose {
                            row[..3].copy_from_slice(&cross(xc, *a));
                            n = 3;
                            if !o.fix_centers {
                                row[3..6].copy_from_slice(&scale(mtv(&c.pose.r, *a), -1.0));
                                n = 6;
                            }
                        }
                        debug_assert!(n + l.per_camera as usize == len);
                    }
                    if l.per_camera {
                        jc[0][len - 1] = p[0];
                        jc[1][len - 1] = p[1];
                    }
                    let mut jg = [[0.0; 2]; GLOBALS];
                    let mut g = 0;
                    if o.focal == Focal::Shared {
                        jg[0] = p;
                        g = 1;
                    }
                    if o.distortion {
                        jg[g] = [dk[0][0], dk[1][0]];
                        jg[g + 1] = [dk[0][1], dk[1][1]];
                    }
                    let jg = &jg[..l.globals];
                    let (m, b, mg) = &mut sys.own[ci];
                    for i in 0..len {
                        let (x, y) = (wt * jc[0][i], wt * jc[1][i]);
                        b[i] -= x * r[0] + y * r[1];
                        for k in 0..=i {
                            m[i][k] += x * jc[0][k] + y * jc[1][k];
                        }
                        for (row, q) in mg.iter_mut().zip(jg) {
                            row[i] += x * q[0] + y * q[1];
                        }
                    }
                    for (i, q) in jg.iter().enumerate() {
                        sys.globals.1[i] -= wt * (q[0] * r[0] + q[1] * r[1]);
                        for (k, h) in jg.iter().enumerate() {
                            sys.globals.0[i][k] += wt * (q[0] * h[0] + q[1] * h[1]);
                        }
                    }
                    if o.fix_points {
                        continue;
                    }
                    let jx = a.map(|a| mtv(&c.pose.r, a));
                    let (jx, wj) = (jx, jx.map(|r| scale(r, wt)));
                    for k in 0..3 {
                        ps.b[k] -= wj[0][k] * r[0] + wj[1][k] * r[1];
                    }
                    let v = |a: usize, b: usize| wj[0][a] * jx[0][b] + wj[1][a] * jx[1][b];
                    for (s, d) in
                        ps.v.iter_mut()
                            .zip([v(0, 0), v(0, 1), v(0, 2), v(1, 1), v(1, 2), v(2, 2)])
                    {
                        *s += d;
                    }
                    for i in 0..len {
                        wx[i] = jc[0][i] * wj[0][0] + jc[1][i] * wj[1][0];
                        wy[i] = jc[0][i] * wj[0][1] + jc[1][i] * wj[1][1];
                        wz[i] = jc[0][i] * wj[0][2] + jc[1][i] * wj[1][2];
                    }
                    for (s, q) in ps.g.iter_mut().zip(jg) {
                        *s = add(*s, add(scale(wj[0], q[0]), scale(wj[1], q[1])));
                    }
                }
                // SAFETY: every point has its own slot.
                unsafe { *systems.get(j) = ps };
            }
            sys
        };
        let mut sum = zero.clone();
        for s in collect(self.blocks(), self.parallel, part) {
            for (t, s) in sum.own.iter_mut().zip(&s.own) {
                let t =
                    t.0.as_flattened_mut()
                        .iter_mut()
                        .chain(&mut t.1)
                        .chain(t.2.as_flattened_mut());
                let s =
                    s.0.as_flattened()
                        .iter()
                        .chain(&s.1)
                        .chain(s.2.as_flattened());
                t.zip(s).for_each(|(t, s)| *t += s);
            }
            let t = sum
                .globals
                .0
                .as_flattened_mut()
                .iter_mut()
                .chain(&mut sum.globals.1);
            t.zip(s.globals.0.as_flattened().iter().chain(&s.globals.1))
                .for_each(|(t, s)| *t += s);
        }
        if let Focal::PerCamera(k) = o.focal {
            for i in 1..cams.len() {
                let r = k * (cams[i - 1].f.ln() - cams[i].f.ln());
                for (c, g) in [(i - 1, k), (i, -k)] {
                    let f = l.len[c] - 1;
                    sum.own[c].0[f][f] += k * k;
                    sum.own[c].1[f] -= g * r;
                }
            }
        }
        sum
    }

    /// The reduced camera system (lower triangle, row-major) with damping `lambda`, and its right side.
    fn reduce(
        &self,
        sys: &CamSystem,
        vinv: &[Option<M3>],
        points: &[PointSystem],
        w: &Coupling,
        lambda: f64,
        s: &mut [f64],
        rhs: &mut [f64],
    ) {
        let l = &self.l;
        let n = l.n;
        let cams = l.start.len();
        let first_global = n - l.globals;
        let diag = |i: usize| (0..l.len[i]).map(move |k| sys.own[i].0[k][k]);
        let sum: f64 = (0..cams)
            .flat_map(diag)
            .chain((0..l.globals).map(|i| sys.globals.0[i][i]))
            .sum();
        let floor = 1e-6 * f64::max(1e-12, sum / n.max(1) as f64);
        let damped = |d: f64| d + lambda * d.max(floor);
        let [wx, wy, wz] = &w.0;
        let rows = Slots::new(s);
        let right = Slots::new(rhs);
        let camera = |ci: usize| {
            let (start, len) = (l.start[ci], l.len[ci]);
            if len == 0 {
                return;
            }
            // SAFETY: every camera has its own rows.
            let (rows, right) = unsafe {
                (
                    rows.range(start * n..(start + len) * n),
                    right.range(start..start + len),
                )
            };
            let (own, b, _) = &sys.own[ci];
            for i in 0..len {
                let row = &mut rows[i * n..(i + 1) * n];
                row.fill(0.0);
                row[start..start + len].copy_from_slice(&own[i][..len]);
                right[i] += b[i];
            }
            if let Focal::PerCamera(k) = self.o.focal
                && ci > 0
            {
                rows[(len - 1) * n + l.focal(ci - 1)] -= k * k;
            }
            for i in 0..len {
                let d = &mut rows[i * n + start + i];
                *d = damped(*d);
            }
            for &q in &self.by_cam[ci] {
                let q = q as usize;
                let j = self.obs[q].pt as usize;
                let Some(vi) = &vinv[j] else { continue };
                let vb = mv(vi, points[j].b);
                let y: [V3; OWN] = std::array::from_fn(|i| {
                    if i < len {
                        mv(
                            vi,
                            [wx[self.at[q] + i], wy[self.at[q] + i], wz[self.at[q] + i]],
                        )
                    } else {
                        [0.0; 3]
                    }
                });
                for i in 0..len {
                    let a = self.at[q] + i;
                    right[i] -= wx[a] * vb[0] + wy[a] * vb[1] + wz[a] * vb[2];
                }
                // Runs of neighbouring cameras are runs of columns.
                let mut p = self.first[j];
                while p <= q {
                    let from = p;
                    let col = l.start[self.obs[p].cam as usize];
                    while p < q && self.obs[p + 1].cam == self.obs[p].cam + 1 {
                        p += 1;
                    }
                    let cells = self.at[from]..self.at[p] + l.len[self.obs[p].cam as usize];
                    if !cells.is_empty() {
                        for i in 0..len {
                            let row = &mut rows[i * n + col..][..cells.len()];
                            eliminate(
                                row,
                                &y[i],
                                &wx[cells.clone()],
                                &wy[cells.clone()],
                                &wz[cells.clone()],
                            );
                        }
                    }
                    p += 1;
                }
            }
        };
        each(cams, self.parallel, camera);
        for g in 0..l.globals {
            let i = first_global + g;
            // SAFETY: the camera tasks are done.
            let (row, right) = unsafe { (rows.range(i * n..(i + 1) * n), right.get(i)) };
            row.fill(0.0);
            for c in 0..cams {
                row[l.start[c]..l.start[c] + l.len[c]]
                    .copy_from_slice(&sys.own[c].2[g][..l.len[c]]);
            }
            row[first_global..].copy_from_slice(&sys.globals.0[g][..l.globals]);
            row[i] = damped(row[i]);
            *right += sys.globals.1[g];
            for (j, vi) in vinv.iter().enumerate() {
                let Some(vi) = vi else { continue };
                let ps = &points[j];
                let y = mv(vi, ps.g[g]);
                *right -= dot(ps.g[g], mv(vi, ps.b));
                for q in self.first[j]..self.first[j + 1] {
                    let c = self.obs[q].cam as usize;
                    let cells = self.at[q]..self.at[q] + l.len[c];
                    let row = &mut row[l.start[c]..][..cells.len()];
                    eliminate(row, &y, &wx[cells.clone()], &wy[cells.clone()], &wz[cells]);
                }
                for h in 0..l.globals {
                    row[first_global + h] -= dot(y, ps.g[h]);
                }
            }
        }
    }
}

fn moved(c: &Cam, i: usize, l: &Layout, o: &Options, d: &[f64]) -> Cam {
    let mut c = *c;
    let s = l.start[i];
    if l.len[i] >= l.pose {
        c.pose.r = mm(&rodrigues([d[s], d[s + 1], d[s + 2]]), &c.pose.r);
        if !o.fix_centers {
            c.pose.c = add(c.pose.c, [d[s + 3], d[s + 4], d[s + 5]]);
        }
    }
    if l.per_camera {
        c.f *= d[l.focal(i)].clamp(-0.5, 0.5).exp();
    }
    let mut g = l.n - l.globals;
    if o.focal == Focal::Shared {
        c.f *= d[g].clamp(-0.5, 0.5).exp();
        g += 1;
    }
    if o.distortion {
        c.dist.k1 += d[g].clamp(-0.2, 0.2);
        c.dist.k2 += d[g + 1].clamp(-0.2, 0.2);
    }
    c
}

/// Runs Levenberg–Marquardt; `cams` and `pts` are updated in place. The observations of a point must be in camera
/// order.
pub fn adjust(cams: &mut [Cam], pts: &mut [V3], obs: &[Obs], o: &Options) {
    let l = Layout::new(cams.len(), o);
    let n = l.n;
    if n == 0 && o.fix_points {
        return;
    }
    let mut first = vec![0usize; pts.len() + 1];
    obs.iter().for_each(|ob| first[ob.pt as usize + 1] += 1);
    (0..pts.len()).for_each(|j| first[j + 1] += first[j]);
    let mut fill = first.clone();
    let mut sorted = obs.to_vec();
    for ob in obs {
        let q = &mut fill[ob.pt as usize];
        sorted[*q] = *ob;
        *q += 1;
    }
    let mut by_cam = vec![vec![]; cams.len()];
    let mut at = vec![];
    let mut cells = 0;
    for (q, ob) in sorted.iter().enumerate() {
        by_cam[ob.cam as usize].push(q as u32);
        at.push(cells);
        cells += l.len[ob.cam as usize];
    }
    let p = Problem {
        obs: sorted,
        first,
        by_cam,
        at,
        l,
        o,
        parallel: obs.len() >= LARGE,
    };
    let mut w = Coupling(std::array::from_fn(|_| vec![0.0; cells]));
    let mut points = vec![PointSystem::default(); pts.len()];
    let mut s = vec![0.0; n * n];
    let mut cur = p.cost(cams, pts);
    let mut lambda = 1e-4;
    for _ in 0..o.max_iter {
        let sys = p.assemble(cams, pts, &mut points, &mut w);
        let mut accepted = false;
        for _ in 0..12 {
            let damp = |ps: &PointSystem| {
                let [xx, xy, xz, yy, yz, zz] = ps.v;
                let floor = 1e-6 * f64::max((xx + yy + zz) / 3.0, 1e-12);
                let d = |v: f64| v + lambda * v.max(floor) + 1e-12;
                inv3(&[[d(xx), xy, xz], [xy, d(yy), yz], [xz, yz, d(zz)]])
            };
            let vinv: Vec<Option<M3>> = points
                .iter()
                .map(|ps| if o.fix_points { None } else { damp(ps) })
                .collect();
            let mut d = vec![0.0; n];
            if n > 0 {
                p.reduce(&sys, &vinv, &points, &w, lambda, &mut s, &mut d);
                if !cholesky_solve(&mut s, n, &mut d, p.parallel) {
                    lambda *= 10.0;
                    continue;
                }
            }
            let new_cams: Vec<Cam> = cams
                .iter()
                .enumerate()
                .map(|(i, c)| moved(c, i, &p.l, o, &d))
                .collect();
            let mut new_pts = pts.to_vec();
            let slots = Slots::new(&mut new_pts);
            let globals = &d[n - p.l.globals..];
            let back = |block: usize| {
                for j in p.points(block) {
                    let Some(vi) = &vinv[j] else { continue };
                    let mut b = points[j].b;
                    for q in p.first[j]..p.first[j + 1] {
                        let c = p.obs[q].cam as usize;
                        let x = &d[p.l.start[c]..][..p.l.len[c]];
                        for (k, w) in w.0.iter().enumerate() {
                            b[k] -= x.iter().zip(&w[p.at[q]..]).map(|(x, w)| x * w).sum::<f64>();
                        }
                    }
                    for (g, x) in points[j].g.iter().zip(globals) {
                        b = sub(b, scale(*g, *x));
                    }
                    // SAFETY: every point has its own slot.
                    let x = unsafe { slots.get(j) };
                    *x = add(*x, mv(vi, b));
                }
            };
            if !o.fix_points {
                each(p.blocks(), p.parallel, back);
            }
            let cost = p.cost(&new_cams, &new_pts);
            if cost.is_finite() && cost < cur {
                cams.copy_from_slice(&new_cams);
                pts.copy_from_slice(&new_pts);
                let gain = cur - cost;
                cur = cost;
                lambda = f64::max(1e-9, lambda / 3.0);
                accepted = gain > 1e-6 * f64::max(cur, 1e-12);
                break;
            }
            lambda *= 4.0;
        }
        if !accepted {
            break;
        }
    }
}
