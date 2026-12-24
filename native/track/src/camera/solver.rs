//! The camera solve (`apps/engine/src/camtrack/core/solver.ts`, after EffectCraft's `solver.rs`,
//! licenses/ported/three-d.md): keyframes by parallax; a two-view start (essential matrix, or a homography for flat
//! scenes) grown over the keyframes; bundle adjustment; the other frames resected; the focal length fixed, searched
//! or free per frame; tripod pans as pure rotations; radial distortion solved jointly.
//!
//! What is independent runs in parallel: the starts of a reconstruction, the focal lengths of the scan, the frames
//! resected from the same points. The golden-section search evaluates the lengths its next steps could ask for ahead
//! of time. None of it changes the result.
use super::bundle::{Cam, Distortion, Focal, Obs, Options, adjust};
use super::linalg::*;
use super::views::*;
use crate::decode::{Failure, fail};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// One feature track: positions (frame pixels) on consecutive frames from `start`.
#[derive(Clone, Serialize, Deserialize)]
pub struct Track {
    pub id: u32,
    pub start: usize,
    pub pts: Vec<P2>,
}

/// The tracked features of a clip; the same file as the engine's cache.
#[derive(Clone, Serialize, Deserialize)]
pub struct Tracks {
    pub size: P2,
    pub frames: usize,
    /// Image pixels per analysis pixel: the tracking noise scale.
    pub factor: f64,
    pub detailed: bool,
    pub tracks: Vec<Track>,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Shot {
    Fixed,
    Variable,
    Specify,
}
#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    Auto,
    Typical,
    Flat,
    Tripod,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub shot: Shot,
    /// Horizontal angle of view (degrees) for `specify`.
    pub hfov: f64,
    pub method: Method,
    pub detailed: bool,
    pub lens_distortion: bool,
}

/// World → camera rotation (axis-angle), centre and focal length (pixels) of a frame.
#[derive(Clone, Copy, Serialize)]
pub struct SolvedFrame {
    rot: V3,
    center: V3,
    focal: f64,
    solved: bool,
}
#[derive(Serialize)]
pub struct SolvedPoint {
    id: u32,
    pos: V3,
    error: f64,
    first: usize,
    last: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Solve {
    size: P2,
    shot: Shot,
    method_used: Method,
    average_error: f64,
    frames: Vec<SolvedFrame>,
    points: Vec<SolvedPoint>,
    distortion: Option<Distortion>,
}

pub type Progress<'a> = &'a (dyn Fn(f64, &str) + Sync);

fn unsolvable(why: &str) -> Failure {
    fail("CAMTRACK_FAILED", why)
}
const NO_PARALLAX: &str = "the camera could not be solved (not enough parallax or features)";

/// The upper median of `v`, which is sorted.
fn median(v: &mut [f64]) -> Option<f64> {
    v.sort_by(f64::total_cmp);
    v.get(v.len() / 2).copied()
}

/// Keyframes tried as the second view.
const SECOND: usize = 5;

/// Tracks in solver form: pixels relative to the principal point.
struct Data {
    n: usize,
    w: f64,
    tracks: Vec<Track>,
    /// Per frame: (track index, position).
    by_frame: Vec<Vec<(u32, P2)>>,
    noise: f64,
    /// Homographies from the first keyframe to the next ones, which no focal length changes.
    flat: Vec<Option<(M3, Vec<bool>)>>,
}
impl Data {
    fn new(t: &Tracks, deleted: &[u32]) -> Data {
        let c = t.size.map(|v| v * 0.5);
        let deleted: HashSet<u32> = deleted.iter().copied().collect();
        let mut by_frame = vec![vec![]; t.frames];
        let mut tracks: Vec<Track> = vec![];
        for tr in t
            .tracks
            .iter()
            .filter(|t| !deleted.contains(&t.id) && t.pts.len() >= 3)
        {
            let pts: Vec<P2> = tr.pts.iter().map(|p| [p[0] - c[0], p[1] - c[1]]).collect();
            for (p, frame) in pts.iter().zip(by_frame.iter_mut().skip(tr.start)) {
                frame.push((tracks.len() as u32, *p));
            }
            tracks.push(Track {
                id: tr.id,
                start: tr.start,
                pts,
            });
        }
        Data {
            n: t.frames,
            w: t.size[0],
            tracks,
            by_frame,
            noise: f64::max(0.5, 0.5 * t.factor),
            flat: vec![],
        }
    }
    fn at(&self, ti: u32, k: usize) -> Option<P2> {
        let t = &self.tracks[ti as usize];
        k.checked_sub(t.start).and_then(|i| t.pts.get(i)).copied()
    }
    fn inlier(&self) -> f64 {
        4.0 * self.noise
    }
    fn shared(&self, a: usize, b: usize) -> Vec<(u32, P2, P2)> {
        self.by_frame[a]
            .iter()
            .filter_map(|(ti, p)| self.at(*ti, b).map(|q| (*ti, *p, q)))
            .collect()
    }
    fn fit_flat(&mut self, kfs: &[usize]) {
        let fit = |b: &usize| {
            let px = Pairs::new(self.shared(kfs[0], *b).iter().map(|(_, p, q)| (*p, *q)));
            ransac_homography(&px, 2.0 * self.noise, 500, pair_seed(kfs[0], *b, 31))
        };
        self.flat = kfs[1..].par_iter().take(SECOND).map(fit).collect();
    }
}

/// Keyframes by parallax (1.5 % of the width), survival (< 70 %), 12 frames, or < 24 shared features.
fn keyframes(d: &Data) -> Vec<usize> {
    let usable = |k: &usize| d.by_frame[*k].len() >= 8;
    let Some(first) = (0..d.n).find(usable) else {
        return vec![];
    };
    let mut kf = vec![first];
    let mut last = first;
    let mut j = first + 1;
    while j < d.n {
        let mut disp: Vec<f64> = d
            .shared(last, j)
            .iter()
            .map(|(_, p, q)| hypot(q[0] - p[0], q[1] - p[1]))
            .collect();
        if disp.len() < 24 && j > last + 1 {
            last = j - 1;
            kf.push(last);
            continue;
        }
        let med = median(&mut disp).unwrap_or(0.0);
        let ratio = disp.len() as f64 / d.by_frame[last].len().max(1) as f64;
        if med > 0.015 * d.w || ratio < 0.7 || disp.len() < 24 || j - last >= 12 {
            last = j;
            kf.push(j);
        }
        j += 1;
    }
    if let Some(k) = (0..d.n).rev().find(usable)
        && last < k
    {
        kf.push(k);
    }
    kf
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    General,
    Tripod,
}
#[derive(Clone, Copy)]
struct Cfg {
    kind: Kind,
    per_frame_f: bool,
    distortion: bool,
}
const F_PRIOR: f64 = 30.0;
fn focal_mode(cfg: &Cfg, frames: usize) -> Focal {
    if cfg.per_frame_f && frames > 2 {
        Focal::PerCamera(F_PRIOR)
    } else {
        Focal::Fixed
    }
}

/// A (partial) reconstruction.
#[derive(Clone)]
struct Recon {
    /// Solved cameras by frame, and their frames in the order they were solved.
    cams: Vec<Option<Cam>>,
    order: Vec<usize>,
    /// By track index.
    pts: Vec<Option<V3>>,
    /// (track index, frame).
    outliers: HashSet<(u32, u32)>,
}
impl Recon {
    fn new(d: &Data) -> Recon {
        Recon {
            cams: vec![None; d.n],
            order: vec![],
            pts: vec![None; d.tracks.len()],
            outliers: HashSet::new(),
        }
    }
    fn set(&mut self, k: usize, c: Cam) {
        if self.cams[k].replace(c).is_none() {
            self.order.push(k);
        }
    }
    fn cam(&self, k: usize) -> Cam {
        self.cams[k].expect("a solved frame")
    }
    fn frames(&self) -> Vec<usize> {
        (0..self.cams.len())
            .filter(|k| self.cams[*k].is_some())
            .collect()
    }
    fn is_outlier(&self, ti: u32, k: usize) -> bool {
        !self.outliers.is_empty() && self.outliers.contains(&(ti, k as u32))
    }
    fn found(&self) -> usize {
        self.pts.iter().flatten().count()
    }

    fn adjust(&mut self, d: &Data, frames: &[usize], cfg: &Cfg, focal: Focal, iters: usize) {
        let mut cams: Vec<Cam> = frames.iter().map(|k| self.cam(*k)).collect();
        let mut index = vec![u32::MAX; d.tracks.len()];
        let (mut pts, mut ids, mut obs) = (vec![], vec![], vec![]);
        for (ci, k) in frames.iter().enumerate() {
            for (ti, uv) in &d.by_frame[*k] {
                let Some(x) = self.pts[*ti as usize] else {
                    continue;
                };
                if self.is_outlier(*ti, *k) {
                    continue;
                }
                let pt = &mut index[*ti as usize];
                if *pt == u32::MAX {
                    *pt = pts.len() as u32;
                    pts.push(x);
                    ids.push(*ti);
                }
                obs.push(Obs {
                    cam: ci as u32,
                    pt: *pt,
                    uv: *uv,
                });
            }
        }
        if obs.is_empty() {
            return;
        }
        let o = Options {
            focal,
            fix_points: false,
            fix_centers: cfg.kind == Kind::Tripod,
            fix_first: true,
            huber: d.noise,
            max_iter: iters,
            distortion: cfg.distortion,
        };
        adjust(&mut cams, &mut pts, &obs, &o);
        for (k, c) in frames.iter().zip(cams) {
            self.set(*k, c);
        }
        for (ti, x) in ids.iter().zip(pts) {
            self.pts[*ti as usize] = Some(x);
        }
    }

    /// Observations further off than the threshold become outliers; points seen fewer than two times go.
    fn reject(&mut self, d: &Data) {
        let thr2 = d.inlier().powi(2);
        let mut count = vec![0u32; d.tracks.len()];
        for k in &self.order {
            let c = self.cams[*k].expect("in order");
            for (ti, uv) in &d.by_frame[*k] {
                let Some(x) = self.pts[*ti as usize] else {
                    continue;
                };
                if !self.outliers.is_empty() && self.outliers.contains(&(*ti, *k as u32)) {
                    continue;
                }
                if c.residual(x, *uv)
                    .is_some_and(|r| r[0] * r[0] + r[1] * r[1] <= thr2)
                {
                    count[*ti as usize] += 1;
                } else {
                    self.outliers.insert((*ti, *k as u32));
                }
            }
        }
        for (x, n) in self.pts.iter_mut().zip(count) {
            if n < 2 {
                *x = None;
            }
        }
    }

    fn triangulate(&mut self, d: &Data, kind: Kind, min_angle: f64, check: f64) {
        let mut seen: Vec<Vec<(usize, P2)>> = vec![vec![]; d.tracks.len()];
        for k in self.frames() {
            for (ti, uv) in &d.by_frame[k] {
                if self.pts[*ti as usize].is_none() {
                    seen[*ti as usize].push((k, *uv));
                }
            }
        }
        let thr2 = (d.inlier() * check).powi(2);
        let this = &*self;
        let locate = |views: &Vec<(usize, P2)>| {
            if views.len() < 2 {
                return None;
            }
            let views: Vec<(Cam, P2)> = views.iter().map(|(k, uv)| (this.cam(*k), *uv)).collect();
            let ideal = views.iter().map(|(c, uv)| (c.pose, uv.map(|v| v / c.f)));
            let x = match kind {
                Kind::Tripod => normalize(ideal.fold([0.0; 3], |s, (p, x)| {
                    add(s, normalize(mtv(&p.r, [x[0], x[1], 1.0])))
                })),
                Kind::General => {
                    let x = triangulate(ideal)?;
                    if ray_angle(views[0].0.pose.c, views[views.len() - 1].0.pose.c, x) < min_angle
                    {
                        return None;
                    }
                    x
                }
            };
            let near = |(c, uv): &(Cam, P2)| {
                c.residual(x, *uv)
                    .is_some_and(|r| r[0] * r[0] + r[1] * r[1] <= thr2)
            };
            views.iter().all(near).then_some(x)
        };
        let found: Vec<Option<V3>> = seen.par_iter().with_min_len(64).map(locate).collect();
        for (p, x) in self.pts.iter_mut().zip(found) {
            *p = p.or(x);
        }
    }

    /// The camera of frame `k` resected from the points, starting at `init`, and the observations it leaves out.
    fn resect(&self, d: &Data, k: usize, init: Cam, cfg: &Cfg) -> Option<(Cam, Vec<u32>)> {
        let (mut pts, mut obs, mut ids) = (vec![], vec![], vec![]);
        for (ti, uv) in &d.by_frame[k] {
            if let Some(x) = self.pts[*ti as usize] {
                obs.push(Obs {
                    cam: 0,
                    pt: pts.len() as u32,
                    uv: *uv,
                });
                pts.push(x);
                ids.push(*ti);
            }
        }
        if obs.len() < 6 {
            return None;
        }
        let thr2 = d.inlier().powi(2);
        let fit = |c: Cam, obs: &[Obs], pts: &mut [V3], huber: f64| {
            let mut c = [c];
            let focal = if cfg.per_frame_f {
                Focal::PerCamera(0.0)
            } else {
                Focal::Fixed
            };
            let fix_centers = cfg.kind == Kind::Tripod;
            let o = Options {
                focal,
                fix_points: true,
                fix_centers,
                fix_first: false,
                huber,
                max_iter: 40,
                distortion: false,
            };
            adjust(&mut c, pts, obs, &o);
            c[0]
        };
        let near = |c: &Cam, pts: &[V3], o: &Obs| {
            c.residual(pts[o.pt as usize], o.uv)
                .is_some_and(|r| r[0] * r[0] + r[1] * r[1] <= thr2)
        };
        let nearest = self
            .order
            .iter()
            .min_by_key(|kk| kk.abs_diff(k))
            .map(|kk| self.cam(*kk));
        let mut best: Option<(usize, Cam)> = None;
        for start in std::iter::once(init).chain(nearest) {
            if best.is_some_and(|b| b.0 as f64 >= 0.8 * obs.len() as f64) {
                break;
            }
            let c = fit(start, &obs, &mut pts, d.inlier() * 4.0);
            let c = fit(c, &obs, &mut pts, d.noise);
            let n = obs.iter().filter(|o| near(&c, &pts, o)).count();
            if best.is_none_or(|b| n > b.0) {
                best = Some((n, c));
            }
        }
        let (n, c) = best?;
        if n < 6 || (n as f64) < 0.5 * obs.len() as f64 {
            return None;
        }
        let keep: Vec<Obs> = obs.iter().filter(|o| near(&c, &pts, o)).copied().collect();
        let c = fit(c, &keep, &mut pts, d.noise);
        let out = obs
            .iter()
            .zip(&ids)
            .filter(|(o, _)| !near(&c, &pts, o))
            .map(|(_, ti)| *ti)
            .collect();
        Some((c, out))
    }

    /// Resects frames independently of each other; each gets its camera when that worked.
    fn resect_all(
        &mut self,
        d: &Data,
        frames: &[usize],
        cfg: &Cfg,
        start: impl Fn(&Recon, usize) -> Option<Cam> + Sync,
    ) {
        let this = &*self;
        let one = |k: &usize| {
            start(this, *k)
                .and_then(|c| this.resect(d, *k, c, cfg))
                .map(|r| r.0)
        };
        let found: Vec<Option<Cam>> = frames.par_iter().map(one).collect();
        for (k, c) in frames.iter().zip(found) {
            if let Some(c) = c {
                self.set(*k, c);
            }
        }
    }

    /// Reprojection errors (`None`: no point, or behind the camera) of every observation not left out.
    fn errors(&self, d: &Data, outliers: bool) -> impl Iterator<Item = Option<f64>> {
        self.order.iter().flat_map(move |k| {
            let c = self.cam(*k);
            let kept = d.by_frame[*k]
                .iter()
                .filter(move |(ti, _)| outliers || !self.is_outlier(*ti, *k));
            kept.map(move |(ti, uv)| self.pts[*ti as usize].and_then(|x| c.error(x, *uv)))
        })
    }
    /// Mean reprojection error truncated at the inlier threshold (a missing point counts as the threshold).
    fn score(&self, d: &Data) -> f64 {
        let thr = d.inlier();
        let (s, n) = self.errors(d, true).fold((0.0, 0), |(s, n), e| {
            (s + e.map_or(thr, |e| e.min(thr)), n + 1)
        });
        if n > 0 { s / n as f64 } else { f64::INFINITY }
    }
}

/// Starting camera for frame `k` from the solved ones (interpolated / extrapolated).
fn predict(r: &Recon, k: usize) -> Option<Cam> {
    let mut before = (0..k).rev().filter(|i| r.cams[*i].is_some());
    let mut after = (k + 1..r.cams.len()).filter(|i| r.cams[*i].is_some());
    // Beyond `a`, continuing the motion from `b` to `a`.
    let onward = |ka: usize, kb: usize| {
        let (a, b) = (r.cam(ka), r.cam(kb));
        let t = f64::min(2.0, k.abs_diff(ka) as f64 / ka.abs_diff(kb) as f64);
        let turn = log_rot(&mm(&a.pose.r, &mt(&b.pose.r)));
        let pose = Pose {
            r: mm(&rodrigues(scale(turn, t)), &a.pose.r),
            c: add(a.pose.c, scale(sub(a.pose.c, b.pose.c), t)),
        };
        Cam { pose, ..a }
    };
    match (before.next(), after.next()) {
        (Some(ka), Some(kb)) => {
            let (a, b) = (r.cam(ka), r.cam(kb));
            let t = (k - ka) as f64 / (kb - ka) as f64;
            let pose = Pose {
                r: slerp_rot(&a.pose.r, &b.pose.r, t),
                c: add(scale(a.pose.c, 1.0 - t), scale(b.pose.c, t)),
            };
            Some(Cam {
                pose,
                f: a.f * (b.f / a.f).powf(t),
                dist: a.dist,
            })
        }
        (Some(a), None) => Some(before.next().map_or_else(|| r.cam(a), |b| onward(a, b))),
        (None, Some(a)) => Some(after.next().map_or_else(|| r.cam(a), |b| onward(a, b))),
        (None, None) => None,
    }
}

#[derive(Clone)]
struct Init {
    pose: Pose,
    pts: Vec<(u32, V3)>,
}

fn pair_seed(a: usize, b: usize, k: usize) -> u32 {
    (a * k + b) as u32
}

/// Two-view starts from keyframes 0 and `j` at focal length `f`: from the essential matrix, or from a homography.
fn init_pair(d: &Data, kfs: &[usize], j: usize, f: f64, flat: bool) -> Vec<Init> {
    let (a, b) = (kfs[0], kfs[j]);
    let sh = d.shared(a, b);
    if sh.len() < 12 {
        return vec![];
    }
    let x = Pairs::new(
        sh.iter()
            .map(|(_, p, q)| (p.map(|v| v / f), q.map(|v| v / f))),
    );
    let mut cands: Vec<Pose> = vec![];
    if flat {
        if let Some((h, on)) = &d.flat[j - 1] {
            let hn = [
                [h[0][0], h[0][1], h[0][2] / f],
                [h[1][0], h[1][1], h[1][2] / f],
                [h[2][0] * f, h[2][1] * f, h[2][2]],
            ];
            let found = decompose_homography(&hn, &x.keep(on));
            cands.extend(
                found
                    .iter()
                    .filter(|(_, t)| norm(*t) > 1e-6)
                    .map(|(r, t)| Pose::from_rt(*r, normalize(*t))),
            );
        }
    } else if let Some((e, on)) =
        ransac_essential(&x, 2.0 * d.noise / f, 400, pair_seed(a, b, 7919))
    {
        cands.extend(select_pose(&decompose_essential(&e), &x.keep(&on)));
    }
    let thr2 = (d.inlier() / f).powi(2);
    let start = |pose: Pose| {
        let point = |((ti, _, _), (p, q)): (&(u32, P2, P2), (P2, P2))| {
            let x = triangulate([(Pose::IDENTITY, p), (pose, q)].into_iter())?;
            let near = |c: &Pose, o: P2| reproj2(c, x, o).is_some_and(|e| e < thr2);
            (near(&Pose::IDENTITY, p) && near(&pose, q) && ray_angle([0.0; 3], pose.c, x) > 0.3)
                .then_some((*ti, x))
        };
        let pts: Vec<(u32, V3)> = sh.iter().zip(x.iter()).filter_map(point).collect();
        (pts.len() >= 10 && pts.len() * 3 >= sh.len()).then_some(Init { pose, pts })
    };
    cands.into_iter().filter_map(start).collect()
}

/// Grows a reconstruction over the keyframes from the first and the `j`-th.
fn grow(d: &Data, kfs: &[usize], j: usize, init: &Init, f: f64, cfg: &Cfg) -> Option<Recon> {
    let mut r = Recon::new(d);
    r.set(
        kfs[0],
        Cam {
            pose: Pose::IDENTITY,
            f,
            dist: Distortion::default(),
        },
    );
    r.set(
        kfs[j],
        Cam {
            pose: init.pose,
            f,
            dist: Distortion::default(),
        },
    );
    for (ti, x) in &init.pts {
        r.pts[*ti as usize] = Some(*x);
    }
    let inner = |r: &mut Recon, frames: &[usize]| {
        r.adjust(d, frames, cfg, focal_mode(cfg, frames.len()), 10);
        r.reject(d);
    };
    inner(&mut r, &[kfs[0], kfs[j]]);
    for (done, k) in (1..).zip(kfs[1..j].iter().chain(&kfs[j + 1..])) {
        let start = predict(&r, *k)?;
        let Some((c, out)) = r.resect(d, *k, start, cfg) else {
            break;
        };
        r.outliers.extend(out.into_iter().map(|ti| (ti, *k as u32)));
        r.set(*k, c);
        r.triangulate(d, cfg.kind, 1.0, 1.0);
        let frames = r.frames();
        if done % 3 == 0 || frames.len() <= 6 {
            inner(&mut r, &frames);
        }
    }
    let frames = r.frames();
    inner(&mut r, &frames);
    (r.order.len() >= 2 && r.found() >= 8).then_some(r)
}

/// Tripod reconstruction over keyframes at focal length `f`.
fn grow_tripod(d: &Data, kfs: &[usize], f: f64, cfg: &Cfg) -> Option<Recon> {
    let mut r = Recon::new(d);
    let cam = |m: M3| Cam {
        pose: Pose { r: m, c: [0.0; 3] },
        f,
        dist: Distortion::default(),
    };
    r.set(kfs[0], cam(I3));
    let ray = |p: P2| normalize([p[0] / f, p[1] / f, 1.0]);
    for w in kfs.windows(2) {
        let sh = d.shared(w[0], w[1]);
        if sh.len() < 6 {
            break;
        }
        let ra: Vec<V3> = sh.iter().map(|s| ray(s.1)).collect();
        let rb: Vec<V3> = sh.iter().map(|s| ray(s.2)).collect();
        let mut rel = procrustes(&ra, &rb)?;
        let errs: Vec<f64> = ra
            .iter()
            .zip(&rb)
            .map(|(a, b)| norm(sub(*b, mv(&rel, *a))))
            .collect();
        let limit = f64::max(
            median(&mut errs.clone()).unwrap_or(0.0) * 3.0,
            d.inlier() / f,
        );
        let (ia, ib): (Vec<V3>, Vec<V3>) = ra
            .iter()
            .zip(&rb)
            .zip(&errs)
            .filter(|(_, e)| **e <= limit)
            .map(|((a, b), _)| (*a, *b))
            .unzip();
        if ia.len() >= 4 {
            rel = procrustes(&ia, &ib).unwrap_or(rel);
        }
        let before = r.cam(w[0]).pose.r;
        r.set(w[1], cam(mm(&rel, &before)));
    }
    r.triangulate(d, Kind::Tripod, 0.0, 20.0);
    let frames = r.frames();
    let focal = focal_mode(cfg, frames.len());
    r.adjust(d, &frames, cfg, focal, 15);
    r.reject(d);
    r.triangulate(d, Kind::Tripod, 0.0, 1.0);
    r.adjust(d, &frames, cfg, focal, 15);
    (r.order.len() >= 2 && r.found() >= 8).then_some(r)
}

/// Focal length (pixels) of a horizontal angle of view.
fn focal_of(w: f64, hfov: f64) -> f64 {
    w * 0.5 / (hfov.clamp(1.0, 170.0).to_radians() * 0.5).tan()
}

struct Attempt {
    recon: Recon,
    err: f64,
    method: Method,
}
impl Attempt {
    fn new(d: &Data, recon: Recon, kfs: &[usize], method: Method) -> Attempt {
        let cover = recon.order.len() as f64 / kfs.len() as f64;
        Attempt {
            err: recon.score(d) / cover.max(0.05),
            recon,
            method,
        }
    }
}

/// The starts worth growing: (second keyframe, start, from a homography).
fn init_candidates(d: &Data, kfs: &[usize], f: f64, method: Method) -> Vec<(usize, Init, bool)> {
    let ways: Vec<(usize, bool)> = (1..kfs.len().min(SECOND + 1))
        .flat_map(|j| [(j, false), (j, true)])
        .filter(|(_, flat)| {
            if *flat {
                method != Method::Typical
            } else {
                method != Method::Flat
            }
        })
        .collect();
    let mut starts: Vec<Vec<Init>> = ways
        .par_iter()
        .map(|(j, flat)| init_pair(d, kfs, *j, f, *flat))
        .collect();
    let mut best: Option<(f64, usize, usize)> = None;
    for (w, inits) in starts.iter().enumerate() {
        for (i, c) in inits.iter().enumerate() {
            let mut angles: Vec<f64> = c
                .pts
                .iter()
                .map(|(_, x)| ray_angle([0.0; 3], c.pose.c, *x))
                .collect();
            let score = c.pts.len() as f64 * median(&mut angles).unwrap_or(0.0).min(4.0);
            if best.is_none_or(|b| score > b.0) {
                best = Some((score, w, i));
            }
        }
    }
    let Some((_, w, i)) = best else { return vec![] };
    let (j, flat) = ways[w];
    let mut out = vec![(j, starts[w][i].clone(), flat)];
    if matches!(method, Method::Auto | Method::Flat)
        && let Some(w) = ways.iter().position(|v| *v == (j, true))
    {
        for c in std::mem::take(&mut starts[w]) {
            let apart = |(_, o, _): &(usize, Init, bool)| {
                norm(log_rot(&mm(&o.pose.r, &mt(&c.pose.r)))) > 1e-3
                    || norm(sub(o.pose.c, c.pose.c)) > 1e-3
            };
            if out.iter().all(apart) {
                out.push((j, c, true));
            }
        }
    }
    out
}

fn general(d: &Data, kfs: &[usize], f: f64, method: Method, cfg: &Cfg) -> Option<Attempt> {
    let attempt = |(j, init, flat): &(usize, Init, bool)| {
        let r = grow(d, kfs, *j, init, f, cfg)?;
        r.errors(d, false).flatten().next()?;
        Some(Attempt::new(
            d,
            r,
            kfs,
            if *flat { Method::Flat } else { Method::Typical },
        ))
    };
    let all: Vec<Option<Attempt>> = init_candidates(d, kfs, f, method)
        .par_iter()
        .map(attempt)
        .collect();
    all.into_iter()
        .flatten()
        .reduce(|best, a| if a.err < best.err { a } else { best })
}

fn tripod(d: &Data, kfs: &[usize], f: f64, cfg: &Cfg) -> Option<Attempt> {
    grow_tripod(d, kfs, f, cfg).map(|r| Attempt::new(d, r, kfs, Method::Tripod))
}

/// A golden-section bracket with its two inner points.
#[derive(Clone, Copy)]
struct Bracket {
    lo: f64,
    hi: f64,
    x: [f64; 2],
}
impl Bracket {
    const GOLDEN: f64 = 0.61803398875;
    fn new(lo: f64, hi: f64) -> Bracket {
        let d = Bracket::GOLDEN * (hi - lo);
        Bracket {
            lo,
            hi,
            x: [hi - d, lo + d],
        }
    }
    /// The part left of the second inner point, or right of the first; one inner point is new.
    fn part(&self, left: bool) -> Bracket {
        if left {
            Bracket {
                x: [Bracket::new(self.lo, self.x[1]).x[0], self.x[0]],
                lo: self.lo,
                hi: self.x[1],
            }
        } else {
            Bracket {
                x: [self.x[1], Bracket::new(self.x[0], self.hi).x[1]],
                lo: self.x[0],
                hi: self.hi,
            }
        }
    }
}

/// The focal length minimising `evaluate`: a log-spaced angle-of-view scan, then golden-section refinement.
fn search_focal(w: f64, evaluate: impl Fn(f64) -> f64 + Sync) -> f64 {
    const FOVS: [f64; 14] = [
        8.0, 12.0, 16.0, 20.0, 25.0, 30.0, 36.0, 43.0, 51.0, 60.0, 70.0, 82.0, 96.0, 112.0,
    ];
    const STEPS: usize = 7;
    let fs = FOVS.map(|a| focal_of(w, a));
    let errs: Vec<f64> = fs.par_iter().map(|f| evaluate(*f)).collect();
    let i = (0..fs.len()).fold(5, |i, k| if errs[k] < errs[i] { k } else { i });
    let (a, b) = (
        fs[(i + 1).min(fs.len() - 1)].ln(),
        fs[i.saturating_sub(1)].ln(),
    );
    // Steps whose points are evaluated ahead, on every branch the search can take.
    let ahead = match rayon::current_num_threads() {
        0..=3 => 0,
        4..=11 => 1,
        _ => 2,
    };
    let mut known: HashMap<u64, f64> = HashMap::new();
    let mut errors = |b: &Bracket, steps: usize| {
        let missing = |known: &HashMap<u64, f64>, x: &f64| !known.contains_key(&x.to_bits());
        if b.x.iter().any(|x| missing(&known, x)) {
            let mut level = vec![*b];
            let mut todo = b.x.to_vec();
            for _ in 0..ahead.min(steps) {
                level = level
                    .iter()
                    .flat_map(|b| [b.part(true), b.part(false)])
                    .collect();
                todo.extend(level.iter().flat_map(|b| b.x));
            }
            todo.retain(|x| missing(&known, x));
            todo.sort_by(f64::total_cmp);
            todo.dedup();
            let e: Vec<f64> = todo.par_iter().map(|x| evaluate(x.exp())).collect();
            known.extend(todo.iter().map(|x| x.to_bits()).zip(e));
        }
        b.x.map(|x| known[&x.to_bits()])
    };
    let mut b = Bracket::new(a.min(b), a.max(b));
    let mut e = errors(&b, STEPS);
    for k in 0..STEPS {
        b = b.part(e[0] < e[1]);
        e = errors(&b, STEPS - 1 - k);
    }
    let (x, e) = if e[0] < e[1] {
        (b.x[0], e[0])
    } else {
        (b.x[1], e[1])
    };
    if e <= errs[i] { x.exp() } else { fs[i] }
}

struct Core {
    d: Data,
    r: Recon,
    method: Method,
    cfg: Cfg,
    focal: Focal,
    /// The solved keyframes.
    kfs: Vec<usize>,
}

/// Frames up to which all cameras are adjusted together.
const TOGETHER: usize = 160;

/// Solves the camera of a tracked clip.
pub fn solve_camera(
    t: &Tracks,
    s: &Settings,
    deleted: &[u32],
    progress: Progress,
) -> Result<Solve, Failure> {
    if !s.lens_distortion {
        let c = solve_core(t, s, deleted, progress)?;
        return finish(&c.d, t, s, &c.r, c.method, c.cfg.kind, None);
    }
    let mut dist = Distortion {
        k1: 0.0,
        k2: 0.0,
        radius: 0.5 * hypot(t.size[0], t.size[1]),
    };
    let mut out = None;
    for pass in 0..2 {
        let report = |f: f64, stage: &str| progress(pass as f64 * 0.5 + f * 0.45, stage);
        let c = if pass == 0 {
            solve_core(t, s, deleted, &report)?
        } else {
            let centre = t.size.map(|v| v * 0.5);
            let ideal = |p: &P2| {
                let q = dist.undistort([p[0] - centre[0], p[1] - centre[1]]);
                [q[0] + centre[0], q[1] + centre[1]]
            };
            let mut flat = t.clone();
            flat.tracks
                .iter_mut()
                .for_each(|t| t.pts.iter_mut().for_each(|p| *p = ideal(p)));
            solve_core(&flat, s, deleted, &report)?
        };
        let mut d = Data::new(t, deleted);
        d.noise = c.d.noise;
        let mut r = c.r;
        r.cams.iter_mut().flatten().for_each(|c| c.dist = dist);
        let cfg = Cfg {
            distortion: true,
            ..c.cfg
        };
        let all = r.frames();
        let frames = if all.len() <= TOGETHER {
            all.clone()
        } else {
            c.kfs
        };
        if frames.len() < 2 {
            return Err(unsolvable(NO_PARALLAX));
        }
        r.outliers.clear();
        r.adjust(&d, &frames, &cfg, c.focal, 30);
        r.outliers.clear();
        r.reject(&d);
        r.adjust(&d, &frames, &cfg, c.focal, 30);
        dist = r.cam(frames[0]).dist;
        r.cams.iter_mut().flatten().for_each(|c| c.dist = dist);
        if frames.len() < all.len() {
            let rest: Vec<usize> = all
                .iter()
                .filter(|k| !frames.contains(k))
                .copied()
                .collect();
            r.resect_all(
                &d,
                &rest,
                &Cfg {
                    distortion: false,
                    ..cfg
                },
                |r, k| r.cams[k],
            );
            r.reject(&d);
        }
        out = Some(finish(&d, t, s, &r, c.method, cfg.kind, Some(dist))?);
    }
    out.ok_or_else(|| unsolvable("the camera could not be solved"))
}

fn solve_core(
    t: &Tracks,
    s: &Settings,
    deleted: &[u32],
    progress: Progress,
) -> Result<Core, Failure> {
    let mut d = Data::new(t, deleted);
    if d.n < 2 {
        return Err(unsolvable("the clip must be at least two frames long"));
    }
    let kfs = keyframes(&d);
    if kfs.len() < 2 {
        return Err(unsolvable(
            "not enough features were tracked to solve the camera",
        ));
    }
    let fixed =
        (s.shot == Shot::Specify).then(|| focal_of(d.w, if s.hfov > 0.0 { s.hfov } else { 40.0 }));
    let variable = s.shot == Shot::Variable;
    let gcfg = Cfg {
        kind: Kind::General,
        per_frame_f: variable,
        distortion: false,
    };
    let tcfg = Cfg {
        kind: Kind::Tripod,
        ..gcfg
    };
    let mini = &kfs[..kfs.len().min(10)];
    progress(0.05, "Solving camera (general)");
    let mut general_fit: Option<(Attempt, f64)> = None;
    if s.method != Method::Tripod {
        d.fit_flat(&kfs);
        let error = |f: f64| general(&d, mini, f, s.method, &gcfg).map_or(f64::INFINITY, |a| a.err);
        let f = fixed.unwrap_or_else(|| search_focal(d.w, error));
        general_fit = general(&d, &kfs, f, s.method, &gcfg).map(|a| (a, f));
    }
    progress(0.35, "Solving camera (tripod check)");
    let error = |f: f64, cfg: &Cfg| tripod(&d, mini, f, cfg).map_or(f64::INFINITY, |a| a.err);
    let plausible = match &general_fit {
        Some((a, f)) if s.method == Method::Auto => {
            error(
                *f,
                &Cfg {
                    per_frame_f: false,
                    ..tcfg
                },
            ) <= 3.0 * a.err + d.noise
        }
        _ => matches!(s.method, Method::Auto | Method::Tripod),
    };
    let tripod_fit = plausible
        .then(|| {
            tripod(
                &d,
                &kfs,
                fixed.unwrap_or_else(|| search_focal(d.w, |f| error(f, &tcfg))),
                &tcfg,
            )
        })
        .flatten();
    let att = match (general_fit, tripod_fit) {
        (Some((g, _)), Some(t)) => {
            let centres: Vec<V3> = g.recon.cams.iter().flatten().map(|c| c.pose.c).collect();
            let base = centres
                .iter()
                .flat_map(|a| centres.iter().map(move |b| norm(sub(*a, *b))))
                .fold(0.0, f64::max);
            let mut depth: Vec<f64> = g
                .recon
                .pts
                .iter()
                .flatten()
                .map(|x| norm(sub(*x, centres[0])))
                .collect();
            let med = median(&mut depth).unwrap_or(1.0);
            let same = t.err <= f64::max(g.err * 1.25, g.err + 0.05 * d.noise) || base / med < 0.01;
            if same { t } else { g }
        }
        (Some((g, _)), None) => g,
        (None, Some(t)) => t,
        (None, None) => return Err(unsolvable(NO_PARALLAX)),
    };
    let kind = if att.method == Method::Tripod {
        Kind::Tripod
    } else {
        Kind::General
    };
    let cfg = Cfg {
        kind,
        per_frame_f: variable,
        distortion: false,
    };
    let mut r = att.recon;
    let focal = match fixed {
        Some(_) => Focal::Fixed,
        None if variable => Focal::PerCamera(F_PRIOR),
        None => Focal::Shared,
    };
    progress(0.55, "Adjusting keyframes");
    let kf_frames = r.frames();
    r.adjust(&d, &kf_frames, &cfg, focal, 40);
    r.reject(&d);
    let mut res: Vec<f64> = r.errors(&d, false).flatten().collect();
    if res.len() > 20 {
        let sigma = median(&mut res).unwrap_or(0.0) / 1.1774;
        d.noise = d.noise.min(f64::max(0.05 * t.factor.max(1.0), 1.5 * sigma));
        r.outliers.clear();
        r.reject(&d);
    }
    r.triangulate(&d, kind, 1.0, 1.0);
    r.adjust(&d, &kf_frames, &cfg, focal, 40);
    r.reject(&d);
    r.adjust(&d, &kf_frames, &cfg, focal, 20);
    progress(0.75, "Solving every frame");
    let distance = |k: usize| kf_frames.iter().map(|c| c.abs_diff(k)).min();
    let mut todo: Vec<usize> = (0..d.n).filter(|k| r.cams[*k].is_none()).collect();
    todo.sort_by_key(|k| distance(*k));
    r.resect_all(&d, &todo, &cfg, predict);
    progress(0.9, "Final adjustment");
    r.triangulate(&d, kind, 1.0, 1.0);
    let all = r.frames();
    r.reject(&d);
    if all.len() <= TOGETHER {
        r.adjust(&d, &all, &cfg, focal, 25);
    } else {
        let rest: Vec<usize> = all.into_iter().filter(|k| !kf_frames.contains(k)).collect();
        r.resect_all(&d, &rest, &cfg, |r, k| r.cams[k]);
    }
    r.reject(&d);
    let method = match (kind, s.method) {
        (Kind::Tripod, _) => Method::Tripod,
        (_, Method::Auto) if flatness(&r.pts) < 0.08 => Method::Flat,
        (_, Method::Auto) => Method::Typical,
        (_, m) => m,
    };
    progress(1.0, "Solved");
    Ok(Core {
        d,
        r,
        method,
        cfg,
        focal,
        kfs: kf_frames,
    })
}

/// Thickness of a point cloud: √(smallest / middle eigenvalue of its covariance).
fn flatness(pts: &[Option<V3>]) -> f64 {
    let p: Vec<V3> = pts.iter().flatten().copied().collect();
    if p.len() < 3 {
        return 1.0;
    }
    let (vals, _) = sym_eigen(&covariance(&p).1);
    (vals[0].max(0.0) / vals[1].max(1e-300)).sqrt()
}

/// The solve in its canonical frame (first solved camera at the origin looking along +z, median depth 1): per-frame
/// cameras (unsolved ones interpolated), points and errors.
fn finish(
    d: &Data,
    t: &Tracks,
    s: &Settings,
    r: &Recon,
    method: Method,
    kind: Kind,
    distortion: Option<Distortion>,
) -> Result<Solve, Failure> {
    let solved = r.frames();
    let Some(k0) = solved.first() else {
        return Err(unsolvable(
            "the camera could not be solved (no frame was solved)",
        ));
    };
    let c0 = r.cam(*k0).pose;
    let mut depths: Vec<f64> = d.by_frame[*k0]
        .iter()
        .filter_map(|(ti, _)| r.pts[*ti as usize])
        .map(|x| c0.to_cam(x)[2])
        .filter(|z| *z > 0.0)
        .collect();
    let sc = match kind {
        Kind::Tripod => 1.0,
        Kind::General => median(&mut depths).filter(|z| *z > 1e-12).unwrap_or(1.0),
    };
    let to_world = |x: V3| scale(c0.to_cam(x), 1.0 / sc);
    let r0 = mt(&c0.r);
    let frame = |k: usize| {
        let c = r.cam(k);
        SolvedFrame {
            rot: log_rot(&mm(&c.pose.r, &r0)),
            center: to_world(c.pose.c),
            focal: c.f,
            solved: true,
        }
    };
    let frames = (0..d.n)
        .map(|k| {
            let next = solved.partition_point(|s| *s < k);
            match (
                next.checked_sub(1).map(|i| solved[i]),
                solved.get(next).copied(),
            ) {
                (_, Some(b)) if b == k => frame(k),
                (Some(a), Some(b)) => {
                    let t = (k - a) as f64 / (b - a) as f64;
                    let (fa, fb) = (frame(a), frame(b));
                    SolvedFrame {
                        rot: log_rot(&slerp_rot(&rodrigues(fa.rot), &rodrigues(fb.rot), t)),
                        center: add(scale(fa.center, 1.0 - t), scale(fb.center, t)),
                        focal: fa.focal + (fb.focal - fa.focal) * t,
                        solved: false,
                    }
                }
                (a, b) => SolvedFrame {
                    solved: false,
                    ..frame(a.or(b).expect("a solved frame"))
                },
            }
        })
        .collect();
    let mut points = vec![];
    let (mut sum, mut seen) = (0.0, 0usize);
    for (ti, x) in r.pts.iter().enumerate() {
        let Some(x) = x else { continue };
        let t = &d.tracks[ti];
        let error = |(i, uv): (usize, &P2)| {
            let k = t.start + i;
            let c = r.cams.get(k)?.filter(|_| !r.is_outlier(ti as u32, k))?;
            c.error(*x, *uv)
        };
        let (e, n) = t
            .pts
            .iter()
            .enumerate()
            .filter_map(error)
            .fold((0.0, 0usize), |(s, n), e| (s + e, n + 1));
        if n < 2 {
            continue;
        }
        sum += e;
        seen += n;
        points.push(SolvedPoint {
            id: t.id,
            pos: to_world(*x),
            error: e / n as f64,
            first: t.start,
            last: t.start + t.pts.len() - 1,
        });
    }
    Ok(Solve {
        size: t.size,
        shot: s.shot,
        method_used: method,
        average_error: if seen > 0 { sum / seen as f64 } else { 0.0 },
        frames,
        points,
        distortion,
    })
}
