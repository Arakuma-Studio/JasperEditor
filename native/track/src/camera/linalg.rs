//! Small dense linear algebra of the camera solver (`apps/engine/src/camtrack/core/linalg.ts`, after EffectCraft's
//! `linalg.rs`, licenses/ported/three-d.md): 3-vectors, 3×3 matrices, rotations, the one-sided Jacobi SVD and the
//! cyclic Jacobi eigenvalue method.

pub type V3 = [f64; 3];
pub type M3 = [V3; 3];

pub const I3: M3 = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];

#[inline(always)]
pub fn add(a: V3, b: V3) -> V3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}
#[inline(always)]
pub fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
#[inline(always)]
pub fn scale(a: V3, k: f64) -> V3 {
    [a[0] * k, a[1] * k, a[2] * k]
}
#[inline(always)]
pub fn dot(a: V3, b: V3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
pub fn cross(a: V3, b: V3) -> V3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
pub fn norm(a: V3) -> f64 {
    dot(a, a).sqrt()
}
pub fn normalize(a: V3) -> V3 {
    let n = norm(a);
    if n > 0.0 { scale(a, 1.0 / n) } else { a }
}
#[inline(always)]
pub fn hypot(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}
#[inline(always)]
pub fn mv(m: &M3, v: V3) -> V3 {
    [dot(m[0], v), dot(m[1], v), dot(m[2], v)]
}
/// `mᵀ v`.
#[inline(always)]
pub fn mtv(m: &M3, v: V3) -> V3 {
    std::array::from_fn(|j| m[0][j] * v[0] + m[1][j] * v[1] + m[2][j] * v[2])
}
pub fn mm(a: &M3, b: &M3) -> M3 {
    std::array::from_fn(|i| {
        std::array::from_fn(|j| a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j])
    })
}
pub fn mt(a: &M3) -> M3 {
    std::array::from_fn(|i| std::array::from_fn(|j| a[j][i]))
}
/// `a + k b`.
pub fn madd(a: &M3, b: &M3, k: f64) -> M3 {
    std::array::from_fn(|i| std::array::from_fn(|j| a[i][j] + k * b[i][j]))
}
pub fn mscale(a: &M3, k: f64) -> M3 {
    a.map(|r| scale(r, k))
}
pub fn det3(m: &M3) -> f64 {
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
        - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
        + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
}
pub fn skew(v: V3) -> M3 {
    [[0.0, -v[2], v[1]], [v[2], 0.0, -v[0]], [-v[1], v[0], 0.0]]
}
pub fn col(m: &M3, j: usize) -> V3 {
    [m[0][j], m[1][j], m[2][j]]
}
pub fn from_cols(a: V3, b: V3, c: V3) -> M3 {
    mt(&[a, b, c])
}
pub fn all_finite(m: &M3) -> bool {
    m.iter().flatten().all(|v| v.is_finite())
}
pub fn inv3(m: &M3) -> Option<M3> {
    let d = det3(m);
    // NaN is refused too.
    if d.is_nan() || d.abs() < 1e-300 {
        return None;
    }
    let c =
        |r0: usize, c0: usize, r1: usize, c1: usize| m[r0][c0] * m[r1][c1] - m[r0][c1] * m[r1][c0];
    let adj = [
        [c(1, 1, 2, 2), -c(0, 1, 2, 2), c(0, 1, 1, 2)],
        [-c(1, 0, 2, 2), c(0, 0, 2, 2), -c(0, 0, 1, 2)],
        [c(1, 0, 2, 1), -c(0, 0, 2, 1), c(0, 0, 1, 1)],
    ];
    Some(mscale(&adj, 1.0 / d))
}

/// Rotation matrix of an axis-angle vector (Rodrigues' formula).
pub fn rodrigues(w: V3) -> M3 {
    let th = norm(w);
    let k = skew(w);
    if th < 1e-12 {
        return madd(&I3, &k, 1.0);
    }
    let a = th.sin() / th;
    let b = (1.0 - th.cos()) / (th * th);
    madd(&madd(&I3, &k, a), &mm(&k, &k), b)
}

/// Axis-angle vector of a rotation matrix.
pub fn log_rot(r: &M3) -> V3 {
    let c = ((r[0][0] + r[1][1] + r[2][2] - 1.0) * 0.5).clamp(-1.0, 1.0);
    let th = c.acos();
    let v = [r[2][1] - r[1][2], r[0][2] - r[2][0], r[1][0] - r[0][1]];
    if th < 1e-9 {
        return scale(v, 0.5);
    }
    if std::f64::consts::PI - th < 1e-6 {
        let b = madd(r, &I3, 1.0);
        let j = (1..3).fold(0, |j, a| if b[a][a] > b[j][j] { a } else { j });
        return scale(normalize(col(&b, j)), th);
    }
    scale(v, th / (2.0 * th.sin()))
}

/// `u vᵀ` with the last column of `u` flipped if that makes it a rotation.
fn proper(u: &M3, v: &M3) -> M3 {
    let r = mm(u, &mt(v));
    if det3(&r) < 0.0 {
        mm(&u.map(|row| [row[0], row[1], -row[2]]), &mt(v))
    } else {
        r
    }
}
/// The rotation closest to `m` (Frobenius norm).
pub fn nearest_rotation(m: &M3) -> M3 {
    let (u, _, v) = svd3(m);
    proper(&u, &v)
}
/// Spherical interpolation between two rotations.
pub fn slerp_rot(a: &M3, b: &M3, t: f64) -> M3 {
    let d = log_rot(&mm(b, &mt(a)));
    mm(&rodrigues(scale(d, t)), a)
}

/// One-sided Jacobi SVD of the columns `u` (each `R` long): on return `u` = U, with the singular values and the
/// columns of V, sorted descending. A column that is numerically zero is left alone.
fn svd<const R: usize, const N: usize>(u: &mut [[f64; R]; N]) -> ([f64; N], [[f64; N]; N]) {
    let mut v = [[0.0; N]; N];
    for (i, c) in v.iter_mut().enumerate() {
        c[i] = 1.0;
    }
    let tiny = 1e-30 * u.iter().flatten().map(|x| x * x).sum::<f64>();
    fn rotate<const K: usize>(a: &mut [f64; K], b: &mut [f64; K], c: f64, s: f64) {
        for (x, y) in a.iter_mut().zip(b) {
            (*x, *y) = (c * *x - s * *y, s * *x + c * *y);
        }
    }
    for _ in 0..60 {
        let mut off = 0f64;
        for p in 0..N {
            for q in p + 1..N {
                let (a, b) = u.split_at_mut(q);
                let (a, b) = (&mut a[p], &mut b[0]);
                let (mut alpha, mut beta, mut gamma) = (0.0, 0.0, 0.0);
                for (x, y) in a.iter().zip(&*b) {
                    alpha += x * x;
                    beta += y * y;
                    gamma += x * y;
                }
                if gamma == 0.0 || alpha <= tiny || beta <= tiny {
                    continue;
                }
                let c0 = gamma.abs() / f64::max(1e-300, (alpha * beta).sqrt());
                off = off.max(c0);
                if c0 < 1e-15 {
                    continue;
                }
                let zeta = (beta - alpha) / (2.0 * gamma);
                let t = if zeta == 0.0 {
                    1.0
                } else {
                    zeta.signum() / (zeta.abs() + (1.0 + zeta * zeta).sqrt())
                };
                let c = 1.0 / (1.0 + t * t).sqrt();
                let s = c * t;
                rotate(a, b, c, s);
                let (a, b) = v.split_at_mut(q);
                rotate(&mut a[p], &mut b[0], c, s);
            }
        }
        if off < 1e-15 {
            break;
        }
    }
    let mut s: [f64; N] = std::array::from_fn(|j| u[j].iter().map(|x| x * x).sum::<f64>().sqrt());
    for (c, s) in u.iter_mut().zip(&s) {
        if *s > 1e-300 {
            c.iter_mut().for_each(|x| *x /= s);
        }
    }
    let mut order: [usize; N] = std::array::from_fn(|i| i);
    order.sort_by(|a, b| s[*b].total_cmp(&s[*a]));
    *u = order.map(|j| u[j]);
    s = order.map(|j| s[j]);
    (s, order.map(|j| v[j]))
}

/// `m = U diag(s) Vᵀ`, `s` descending.
pub fn svd3(m: &M3) -> (M3, V3, M3) {
    let mut u = mt(m);
    let (s, v) = svd(&mut u);
    if s[2] < 1e-300 {
        u[2] = cross(u[0], u[1]);
    }
    (mt(&u), s, mt(&v))
}

/// The unit `x` minimising |A x| for the rows `a`: the right singular vector of the smallest singular value.
pub fn null_vector(a: &[[f64; 9]]) -> [f64; 9] {
    // Tall systems: |A x| = |R x| for A = Q R, so the (much cheaper) SVD of the triangle has the same V.
    let mut u = if a.len() > 9 {
        householder_r(a)
    } else {
        std::array::from_fn(|j| std::array::from_fn(|i| a.get(i).map_or(0.0, |r| r[j])))
    };
    svd::<9, 9>(&mut u).1[8]
}

/// Columns of the triangle `R` of the QR decomposition of tall `a` (Householder reflections).
fn householder_r(rows: &[[f64; 9]]) -> [[f64; 9]; 9] {
    let m = rows.len();
    let mut a: [Vec<f64>; 9] = std::array::from_fn(|j| rows.iter().map(|r| r[j]).collect());
    for k in 0..9 {
        let (left, right) = a.split_at_mut(k + 1);
        let x = &mut left[k];
        let s: f64 = x[k..].iter().map(|v| v * v).sum();
        let norm = s.sqrt();
        if norm < 1e-300 {
            continue;
        }
        let alpha = if x[k] > 0.0 { -norm } else { norm };
        // v = x − alpha e1, kept below the diagonal (v0 apart).
        let v0 = x[k] - alpha;
        let vv = s - x[k] * x[k] + v0 * v0;
        if vv < 1e-300 {
            continue;
        }
        for y in right {
            let d = v0 * y[k]
                + x[k + 1..m]
                    .iter()
                    .zip(&y[k + 1..m])
                    .map(|(p, q)| p * q)
                    .sum::<f64>();
            let f = 2.0 * d / vv;
            y[k] -= f * v0;
            for (q, p) in y[k + 1..m].iter_mut().zip(&x[k + 1..m]) {
                *q -= f * p;
            }
        }
        x[k] = alpha;
    }
    std::array::from_fn(|j| std::array::from_fn(|i| if i <= j { a[j][i] } else { 0.0 }))
}

/// Eigenvalues (ascending) and unit eigenvectors of a symmetric matrix (cyclic Jacobi).
pub fn sym_eigen<const N: usize>(src: &[[f64; N]; N]) -> ([f64; N], [[f64; N]; N]) {
    let mut a = *src;
    // Rows are the eigenvectors.
    let mut v = [[0.0; N]; N];
    for (i, r) in v.iter_mut().enumerate() {
        r[i] = 1.0;
    }
    for _ in 0..100 {
        let mut off = 0.0;
        for p in 0..N {
            for q in p + 1..N {
                off += a[p][q] * a[p][q];
            }
        }
        if off < 1e-30 {
            break;
        }
        for p in 0..N {
            for q in p + 1..N {
                let apq = a[p][q];
                if apq.abs() < 1e-300 {
                    continue;
                }
                let theta = (a[q][q] - a[p][p]) / (2.0 * apq);
                let t = if theta == 0.0 {
                    1.0
                } else {
                    theta.signum() / (theta.abs() + (theta * theta + 1.0).sqrt())
                };
                let c = 1.0 / (t * t + 1.0).sqrt();
                let s = t * c;
                for r in a.iter_mut() {
                    (r[p], r[q]) = (c * r[p] - s * r[q], s * r[p] + c * r[q]);
                }
                for m in [&mut a, &mut v] {
                    let (x, y) = (m[p], m[q]);
                    for k in 0..N {
                        m[p][k] = c * x[k] - s * y[k];
                        m[q][k] = s * x[k] + c * y[k];
                    }
                }
            }
        }
    }
    let mut order: [usize; N] = std::array::from_fn(|i| i);
    order.sort_by(|x, y| a[*x][*x].total_cmp(&a[*y][*y]));
    (order.map(|j| a[j][j]), order.map(|j| v[j]))
}

/// Covariance of points about their centroid, which is returned too.
pub fn covariance(p: &[V3]) -> (V3, M3) {
    let k = 1.0 / p.len() as f64;
    let c = scale(p.iter().fold([0.0; 3], |s, q| add(s, *q)), k);
    let mut cov = [[0.0; 3]; 3];
    for q in p {
        let d = sub(*q, c);
        for i in 0..3 {
            for j in 0..3 {
                cov[i][j] += d[i] * d[j] * k;
            }
        }
    }
    (c, cov)
}

/// The rotation `R` minimising Σ |b − R a|² over unit rays (orthogonal Procrustes / Kabsch).
pub fn procrustes(a: &[V3], b: &[V3]) -> Option<M3> {
    if a.len() < 2 {
        return None;
    }
    let mut m = [[0.0; 3]; 3];
    for (a, b) in a.iter().zip(b) {
        for i in 0..3 {
            for j in 0..3 {
                m[i][j] += b[i] * a[j];
            }
        }
    }
    Some(nearest_rotation(&m))
}
