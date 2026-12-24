//! Robust fits of the motion between two sets of matched points, shared by the mask and Warp Stabilizer trackers
//! (`apps/engine/src/tracking/mask.ts`, `warp.ts`).
use crate::geometry::{finite, normalize};
use crate::homography::{H, find_homography};
use crate::multiversion;
use crate::team::Team;

/// Matched points: `src[i]` moved to `dst[i]`.
#[derive(Default)]
pub struct Matches {
    pub src: Vec<[f32; 2]>,
    pub dst: Vec<[f32; 2]>,
}

/// The trackers' linear congruential generator.
pub struct Lcg(pub u32);
impl Lcg {
    pub fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_mul(1103515245).wrapping_add(12345);
        (self.0 as u64 % n as u64) as usize
    }
}

pub const SAMPLES: usize = 300;
const BLOCK: usize = 25;

/// Least-squares similarity (Umeyama); `rigid` keeps the scale at 1.
fn similarity(m: &Matches, idx: &[u32], rigid: bool) -> Option<H> {
    let n = idx.len();
    if n < 2 {
        return None;
    }
    let at = |i: u32| {
        (
            m.src[i as usize].map(|v| v as f64),
            m.dst[i as usize].map(|v| v as f64),
        )
    };
    let mut c = [0f64; 4];
    for &i in idx {
        let (s, d) = at(i);
        c = [c[0] + s[0], c[1] + s[1], c[2] + d[0], c[3] + d[1]];
    }
    let [mx, my, nx, ny] = c.map(|v| v / n as f64);
    let (mut a, mut b, mut ss) = (0f64, 0f64, 0f64);
    for &i in idx {
        let (s, d) = at(i);
        let (px, py, qx, qy) = (s[0] - mx, s[1] - my, d[0] - nx, d[1] - ny);
        a += px * qx + py * qy;
        b += px * qy - py * qx;
        ss += px * px + py * py;
    }
    let r = a.hypot(b);
    if ss < 1e-9 || r < 1e-12 {
        return None;
    }
    let k = if rigid { 1.0 / r } else { 1.0 / ss };
    let (c, s) = (a * k, b * k);
    Some([
        c,
        -s,
        nx - (c * mx - s * my),
        s,
        c,
        ny - (s * mx + c * my),
        0.0,
        0.0,
        1.0,
    ])
}

multiversion! {
    /// Points within √`t2` of where an affine map puts them.
    fn count(h: &H, sx: &[f64], sy: &[f64], dx: &[f64], dy: &[f64], t2: f64) -> usize {
        let n = sx.len();
        let (sy, dx, dy) = (&sy[..n], &dx[..n], &dy[..n]);
        let mut c = 0u64;
        for i in 0..n {
            let x = h[0] * sx[i] + h[1] * sy[i] + h[2] - dx[i];
            let y = h[3] * sx[i] + h[4] * sy[i] + h[5] - dy[i];
            c += (x * x + y * y <= t2) as u64;
        }
        c as usize
    }
}

fn within(m: &Matches, h: &H, t2: f64) -> Vec<u32> {
    (0..m.src.len() as u32)
        .filter(|&i| {
            let (s, d) = (
                m.src[i as usize].map(|v| v as f64),
                m.dst[i as usize].map(|v| v as f64),
            );
            let x = h[0] * s[0] + h[1] * s[1] + h[2] - d[0];
            let y = h[3] * s[0] + h[4] * s[1] + h[5] - d[1];
            x * x + y * y <= t2
        })
        .collect()
}

/// Best of `SAMPLES` two-point similarities: its inliers. The first of the best wins, whatever thread found it.
pub fn consensus(
    team: Option<&Team>,
    m: &Matches,
    rng: &mut Lcg,
    threshold: f64,
    rigid: bool,
) -> Vec<u32> {
    let n = m.src.len();
    let pairs: Vec<[u32; 2]> = (0..SAMPLES)
        .map(|_| {
            let (i, j) = (rng.below(n), rng.below(n));
            [i as u32, if i == j { (i + 1) % n } else { j } as u32]
        })
        .collect();
    let col = |p: &[[f32; 2]], k: usize| p.iter().map(|q| q[k] as f64).collect::<Vec<f64>>();
    let (sx, sy, dx, dy) = (
        col(&m.src, 0),
        col(&m.src, 1),
        col(&m.dst, 0),
        col(&m.dst, 1),
    );
    let t2 = threshold * threshold;
    let part = |b: usize| {
        let mut best = (0, 0);
        for k in b * BLOCK..(b + 1) * BLOCK {
            if let Some(h) = similarity(m, &pairs[k], rigid) {
                let c = count(&h, &sx, &sy, &dx, &dy, t2);
                if c > best.0 {
                    best = (c, k);
                }
            }
        }
        best
    };
    let blocks = SAMPLES / BLOCK;
    let parts: Vec<(usize, usize)> = match team {
        Some(t) => t.map(blocks, part),
        None => (0..blocks).map(part).collect(),
    };
    let (c, k) = parts
        .into_iter()
        .fold((0, 0), |a, b| if b.0 > a.0 { b } else { a });
    if c == 0 {
        return Vec::new();
    }
    similarity(m, &pairs[k], rigid).map_or(Vec::new(), |h| within(m, &h, t2))
}

/// RANSAC similarity: the fit to the best sample's inliers, and those inliers.
pub fn ransac_similarity(
    team: Option<&Team>,
    m: &Matches,
    rng: &mut Lcg,
    threshold: f64,
    rigid: bool,
) -> Option<(H, Vec<u32>)> {
    if m.src.is_empty() {
        for _ in 0..2 * SAMPLES {
            rng.below(1);
        }
        return None;
    }
    let best = consensus(team, m, rng, threshold, rigid);
    if best.len() < 3 {
        return None;
    }
    similarity(m, &best, rigid).map(|h| (h, best))
}

/// The similarity refitted once more on the points near the first fit (the mask tracker's).
pub fn refitted_similarity(
    team: &Team,
    m: &Matches,
    rng: &mut Lcg,
    threshold: f64,
    rigid: bool,
) -> Option<(H, usize)> {
    let (h, best) = ransac_similarity(Some(team), m, rng, threshold, rigid)?;
    let near = within(m, &h, threshold * threshold);
    similarity(m, if near.len() >= 3 { &near } else { &best }, rigid).map(|h| (h, near.len()))
}

fn median(v: &[f64]) -> f64 {
    let mut s = v.to_vec();
    s.sort_by(f64::total_cmp);
    let m = s.len() / 2;
    if s.len() % 2 == 1 {
        s[m]
    } else {
        (s[m - 1] + s[m]) / 2.0
    }
}

/// Median translation, its inliers' mean, and how many there are (the plain median when fewer than 3).
pub fn translation(m: &Matches, threshold: f64) -> Option<([f64; 2], usize)> {
    if m.src.len() < 3 {
        return None;
    }
    let d = |k: usize| {
        m.src
            .iter()
            .zip(&m.dst)
            .map(|(s, d)| d[k] as f64 - s[k] as f64)
            .collect::<Vec<f64>>()
    };
    let (dx, dy) = (d(0), d(1));
    let t = [median(&dx), median(&dy)];
    let near: Vec<usize> = (0..dx.len())
        .filter(|&i| (dx[i] - t[0]).hypot(dy[i] - t[1]) <= threshold)
        .collect();
    if near.len() < 3 {
        return Some((t, near.len()));
    }
    let mean = |v: &[f64]| near.iter().map(|&i| v[i]).sum::<f64>() / near.len() as f64;
    Some(([mean(&dx), mean(&dy)], near.len()))
}

/// RANSAC homography with at least 8 inliers.
pub fn homography(m: &Matches, threshold: f64) -> Option<(H, usize)> {
    if m.src.len() < 8 {
        return None;
    }
    let (h, on) = find_homography(&m.src, &m.dst, threshold, 2000, 0.995)?;
    let h = normalize(h);
    let n = on.iter().filter(|v| **v).count();
    (finite(&h) && n >= 8).then_some((h, n))
}
