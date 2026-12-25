//! Planar tracker (`klt-homography@2`, `apps/engine/src/tracking/planar.ts`): features of an anchor frame followed
//! into every frame, a RANSAC homography, and a dense refinement of the reference's own pixels. The frame is used
//! whole where the OpenCV.js tracker cuts out a crop first; the pyramids are made off the chain.
use crate::align::{Hold, Level, Pixels, Smooth, align, smooth};
use crate::corners::{Mask, good_features};
use crate::geometry::{self as g, EdgeOptions, Features, IDENTITY, Modes, Quad, View};
use crate::homography::{H, find_homography};
use crate::image::{Img, lk_pyramid};
use crate::lk::{LkParams, follow_checked};
use crate::multiversion;
use crate::output::Tracked;
use crate::team::Team;
use serde::Deserialize;
use std::sync::Arc;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PlanarConfig {
    pub corners: Quad,
    pub features: Features,
    pub refine_edges: bool,
    pub dense: bool,
    pub klt_level: usize,
    pub max_features: usize,
    pub quality_level: f64,
    pub min_distance: f64,
    pub win_size: usize,
    pub max_level: usize,
    pub fb_max: f64,
    pub ransac_threshold: f64,
    pub min_survival: f64,
}

const LEVELS: usize = 4;
const TEMPLATE_POINTS: [usize; LEVELS] = [8000, 5000, 3000, 1500];
const ITERS: [usize; LEVELS] = [5, 6, 8, 12];
const EDGE: EdgeOptions = EdgeOptions {
    band: 4.0,
    n: 48,
    max_shift: 3.0,
    max_residual: 0.75,
    min_fraction: 0.35,
    min_contrast: 2.0,
};
const EDGE_REF: EdgeOptions = EdgeOptions {
    band: 6.0,
    n: 48,
    max_shift: 6.0,
    max_residual: 1.0,
    min_fraction: 0.35,
    min_contrast: 2.0,
};

fn halvings(im: Img) -> Vec<Img> {
    let mut v = vec![im];
    while v.len() < LEVELS && v[v.len() - 1].w >= 16 && v[v.len() - 1].h >= 16 {
        v.push(v[v.len() - 1].pyr_down());
    }
    v
}

/// A frame as the tracker reads it.
pub struct Frame {
    levels: Vec<Img>,
    smooth: Option<Smooth>,
    hold: Option<Hold>,
}

impl Frame {
    pub fn new(im: Img, dense: bool, hold: Option<Hold>) -> Frame {
        let smooth = dense.then(|| smooth(&im));
        Frame {
            levels: halvings(im),
            smooth,
            hold,
        }
    }
}

struct Anchor {
    /// LK pyramid of the region at the KLT level.
    klt: Vec<Img>,
    /// Features in the region (KLT px) and in the anchor frame (tracking px).
    local: Vec<[f32; 2]>,
    pts: Vec<[f64; 2]>,
    roi: [usize; 4],
    levels: Vec<Option<Level>>,
    /// Reference → anchor.
    h: H,
    seq: usize,
}

struct Measured {
    ok: bool,
    h: H,
    inliers: usize,
    total: usize,
    survival: f64,
    mean_err: f64,
}

struct Last {
    h: H,
    quad: Quad,
    out: Quad,
}

pub struct PlanarTracker {
    cfg: PlanarConfig,
    quad: Quad,
    modes: Modes,
    reference: Option<Arc<Anchor>>,
    anchor: Option<Arc<Anchor>>,
    last: Option<Last>,
    before: Option<H>,
    good: Option<Arc<Frame>>,
    lost_run: usize,
    good_seq: usize,
    since_anchor: usize,
    /// The anchor made from `good` (by its `good_seq`): the frames of a lost run all try the same one.
    fresh: Option<(usize, Option<Arc<Anchor>>)>,
}

multiversion! {
    /// Fixed-point (1/32 px) source positions of a row of the warp.
    fn warp_coords(m: &H, y: f64, xs: &mut [i32], ys: &mut [i32]) {
        let (x0, y0, w0) = (m[1] * y + m[2], m[4] * y + m[5], m[7] * y + m[8]);
        for (i, (x, y)) in xs.iter_mut().zip(ys).enumerate() {
            let c = i as i32 as f64;
            let w = 32.0 / (w0 + m[6] * c);
            // A far or undefined position ends up outside the picture, as OpenCV's saturation puts it.
            let lim = 1e9;
            *x = ((x0 + m[0] * c) * w).max(-lim).min(lim).round_ties_even() as i32;
            *y = ((y0 + m[3] * c) * w).max(-lim).min(lim).round_ties_even() as i32;
        }
    }
}

/// OpenCV 4.12 `warpPerspective` (INTER_LINEAR | WARP_INVERSE_MAP, BORDER_REPLICATE; modules/imgproc/src/imgwarp.cpp,
/// Apache-2.0; licenses/ported/opencv-tracking.md): 1/32 px positions, 10-bit weights.
fn warp(team: &Team, src: &Img, m: &H, w: usize, h: usize) -> Img {
    let mut out = Img::new(w, h);
    let rows: Vec<*mut u8> = (0..h).map(|y| out.row_mut(y).as_mut_ptr()).collect();
    struct Rows(Vec<*mut u8>);
    // SAFETY: each row is written by one task.
    unsafe impl Sync for Rows {}
    let rows = Rows(rows);
    let rows = &rows;
    let (sw, sh) = (src.w as i32, src.h as i32);
    team.blocks(h, 16, |_, r| {
        let (mut xs, mut ys) = (vec![0i32; w], vec![0i32; w]);
        for y in r {
            warp_coords(m, y as f64, &mut xs, &mut ys);
            // SAFETY: the row holds `w` pixels.
            let row = unsafe { std::slice::from_raw_parts_mut(rows.0[y], w) };
            for ((o, x), y) in row.iter_mut().zip(&xs).zip(&ys) {
                let (ax, ay) = ((x & 31) as u32, (y & 31) as u32);
                let (xi, yi) = (x >> 5, y >> 5);
                let px = if xi >= 0 && yi >= 0 && xi < sw - 1 && yi < sh - 1 {
                    let p = src.from(xi as isize, yi as isize);
                    let q = &p[src.stride..src.stride + 2];
                    [p[0], p[1], q[0], q[1]]
                } else {
                    let at = |x: i32, y: i32| {
                        src.row(y.clamp(0, sh - 1) as usize)[x.clamp(0, sw - 1) as usize]
                    };
                    [
                        at(xi, yi),
                        at(xi + 1, yi),
                        at(xi, yi + 1),
                        at(xi + 1, yi + 1),
                    ]
                };
                let [a, b, c, d] = px.map(|v| v as u32);
                let v = (a * (32 - ax) + b * ax) * (32 - ay) + (c * (32 - ax) + d * ax) * ay;
                *o = ((v + 512) >> 10) as u8;
            }
        }
    });
    out.mirror();
    out
}

impl PlanarTracker {
    pub fn new(cfg: PlanarConfig) -> PlanarTracker {
        PlanarTracker {
            quad: cfg.corners,
            cfg,
            modes: [None; 4],
            reference: None,
            anchor: None,
            last: None,
            before: None,
            good: None,
            lost_run: 0,
            good_seq: 0,
            since_anchor: 0,
            fresh: None,
        }
    }

    fn make_anchor(&self, team: &Team, f: &Frame, h: &H) -> Option<Anchor> {
        let c = &self.cfg;
        let im = &f.levels[0];
        let k = c.klt_level;
        let ks = (1usize << k) as f64;
        let quad = g::quad_apply(h, &self.quad);
        let r = g::feature_roi(&quad, c.features, c.win_size as f64 * ks + 8.0, im.w, im.h)?;
        // On the pyramid's grid, so level px stay exact multiples.
        let (x, y) = (r[0] / 8 * 8, r[1] / 8 * 8);
        let roi = [x, y, r[0] + r[2] - x, r[1] + r[3] - y];
        let side = (0..4).fold(f64::INFINITY, |m, k| {
            let j = (k + 1) % 4;
            m.min((quad[2 * j] - quad[2 * k]).hypot(quad[2 * j + 1] - quad[2 * k + 1]))
        });
        let mut lv = halvings(im.crop(x, y, roi[2], roi[3]));
        let mask = |l: usize, inset: f64| {
            let m = &lv[l];
            let s = (1usize << l) as f64;
            let mut on = g::feature_mask(
                &quad.map(|v| v / s),
                x as f64 / s,
                y as f64 / s,
                m.w,
                m.h,
                c.features,
                inset,
            );
            if let Some(hold) = &f.hold {
                for (i, o) in on.iter_mut().enumerate() {
                    if *o != 0
                        && hold.covers(
                            x as f64 + s * (i % m.w) as f64,
                            y as f64 + s * (i / m.w) as f64,
                        )
                    {
                        *o = 0;
                    }
                }
            }
            on
        };
        let k = k.min(lv.len() - 1);
        let inset = (c.win_size as f64 / 2.0).min(f64::max(2.0, 0.12 * side / ks));
        let on = Mask {
            x: 0,
            y: 0,
            w: lv[k].w,
            h: lv[k].h,
            on: mask(k, inset),
        };
        let local = good_features(
            team,
            &lv[k],
            &on,
            c.max_features,
            c.quality_level,
            c.min_distance,
        );
        if local.len() < 8 {
            return None;
        }
        let levels = if c.dense {
            team.map(lv.len(), |l| {
                let m = &lv[l];
                let s = (1usize << l) as f64;
                let px: Vec<f32> = if l == 0 {
                    smooth(m)
                        .px
                        .iter()
                        .map(|v| *v as f32 * (1.0 / 256.0))
                        .collect()
                } else {
                    (0..m.h)
                        .flat_map(|y| m.row(y).iter().map(|v| *v as f32))
                        .collect()
                };
                Level::build(
                    &px,
                    m.w,
                    m.h,
                    [x as f64 / s, y as f64 / s],
                    l as u32,
                    &mask(l, 2.0),
                    TEMPLATE_POINTS[l],
                )
            })
        } else {
            vec![]
        };
        let pts = local
            .iter()
            .map(|p| [x as f64 + ks * p[0] as f64, y as f64 + ks * p[1] as f64])
            .collect();
        let klt = lk_pyramid(lv.swap_remove(k), c.win_size, c.max_level);
        Some(Anchor {
            klt,
            local,
            pts,
            roi,
            levels,
            h: *h,
            seq: self.good_seq,
        })
    }

    fn measure(&self, team: &Team, a: &Anchor, pred: &H, f: &Frame) -> Measured {
        let c = &self.cfg;
        let fail = |count: usize, total: usize| Measured {
            ok: false,
            h: *pred,
            inliers: 0,
            total,
            survival: if total > 0 {
                count as f64 / total as f64
            } else {
                0.0
            },
            mean_err: 0.0,
        };
        let ks = (1usize << c.klt_level) as f64;
        let level = if c.klt_level < f.levels.len() {
            c.klt_level
        } else {
            0
        };
        let ls = (1usize << level) as f64;
        // Region (KLT px) → anchor → frame as predicted → frame at the pyramid level.
        let u = [
            ks,
            0.0,
            a.roi[0] as f64,
            0.0,
            ks,
            a.roi[1] as f64,
            0.0,
            0.0,
            1.0,
        ];
        let to_frame = g::mul(&g::mul(pred, &g::inv(&a.h)), &u);
        let m = g::mul(
            &[1.0 / ls, 0.0, 0.0, 0.0, 1.0 / ls, 0.0, 0.0, 0.0, 1.0],
            &to_frame,
        );
        if !g::finite(&m) || !g::finite(&to_frame) {
            return fail(0, a.pts.len());
        }
        let (w, h) = (f.levels[0].w as f64, f.levels[0].h as f64);
        let held = |x: f64, y: f64| f.hold.as_ref().is_some_and(|m| m.covers(x, y));
        let eligible: Vec<bool> = a
            .local
            .iter()
            .map(|p| {
                let q = g::apply(&to_frame, p[0] as f64, p[1] as f64);
                q[0] >= 0.0
                    && q[1] >= 0.0
                    && q[0] <= w - 1.0
                    && q[1] <= h - 1.0
                    && !held(q[0], q[1])
            })
            .collect();
        let total = eligible.iter().filter(|v| **v).count();
        if total < 8 {
            return fail(0, total.max(1));
        }
        let (kw, kh) = (a.klt[0].w, a.klt[0].h);
        let warped = lk_pyramid(
            warp(team, &f.levels[level], &m, kw, kh),
            c.win_size,
            c.max_level,
        );
        let o = LkParams {
            win: c.win_size,
            iters: 20,
            eps: 0.03,
        };
        let r = c.win_size as f64 * ks / 2.0;
        let (mut src, mut dst) = (vec![], vec![]);
        for (i, hit) in follow_checked(team, &a.klt, &warped, &a.local, &o)
            .into_iter()
            .enumerate()
        {
            let Some((p, back)) = hit.filter(|_| eligible[i]) else {
                continue;
            };
            let (x, y) = (p[0] as f64, p[1] as f64);
            if !(x >= 0.0 && y >= 0.0 && x <= (kw - 1) as f64 && y <= (kh - 1) as f64)
                || back > c.fb_max
            {
                continue;
            }
            let q = g::apply(&to_frame, x, y);
            // The window must not touch the hold-out.
            if f.hold.is_some()
                && [(0.0, 0.0), (-r, -r), (r, -r), (-r, r), (r, r)]
                    .iter()
                    .any(|(dx, dy)| held(q[0] + dx, q[1] + dy))
            {
                continue;
            }
            src.push(a.pts[i]);
            dst.push(q);
        }
        if src.len() < 8 {
            return fail(src.len(), total);
        }
        let single = |v: &[[f64; 2]]| {
            v.iter()
                .map(|p| p.map(|c| c as f32))
                .collect::<Vec<[f32; 2]>>()
        };
        let found = find_homography(
            &single(&src),
            &single(&dst),
            c.ransac_threshold * ks,
            2000,
            0.995,
        )
        .map(|(h, on)| (g::normalize(h), on))
        .filter(|(h, _)| g::finite(h));
        let Some((haf, on)) = found else {
            return fail(src.len(), total);
        };
        let (mut inliers, mut err) = (0, 0.0);
        for ((s, d), _) in src.iter().zip(&dst).zip(&on).filter(|(_, on)| **on) {
            let q = g::apply(&haf, s[0], s[1]);
            err += (q[0] - d[0]).hypot(q[1] - d[1]);
            inliers += 1;
        }
        Measured {
            ok: inliers >= 8,
            h: g::mul(&haf, &a.h),
            inliers,
            total,
            survival: src.len() as f64 / total as f64,
            mean_err: if inliers > 0 {
                err / inliers as f64 / ks
            } else {
                0.0
            },
        }
    }

    /// The anchor's template aligned to the frame from `h` (reference → frame), and a confidence.
    fn dense(&self, team: &Team, a: &Anchor, h: &H, f: &Frame, start: usize) -> Option<(H, f64)> {
        let fin = a.levels.iter().flatten().next()?;
        let h0 = g::mul(h, &g::inv(&a.h));
        if !g::finite(&h0) {
            return None;
        }
        let images: Vec<Pixels> = std::iter::once(Pixels::Smooth(f.smooth.as_ref()?))
            .chain(f.levels[1..].iter().map(Pixels::Grey))
            .collect();
        let r = align(
            team,
            &a.levels,
            &images,
            &h0,
            start,
            &ITERS,
            f.hold.as_ref(),
        )?;
        let share = r.inliers as f64 / r.visible as f64;
        if r.zncc < 0.5 || share < 0.25 {
            return None;
        }
        let out = g::mul(&r.h, &a.h);
        let in_frame = (2.0 * r.visible as f64 / fin.len() as f64).min(1.0);
        g::finite(&out).then(|| {
            (
                out,
                (r.zncc * share.sqrt() * (in_frame + 0.25).min(1.0)).clamp(0.0, 1.0),
            )
        })
    }

    /// Convex, about the size of the last quad, and near the prediction.
    fn plausible(&self, quad: &Quad, pred: &H) -> bool {
        let Some(last) = &self.last else { return false };
        let (area, before) = (g::quad_area(quad).abs(), g::quad_area(&last.quad).abs());
        let b = g::bounds(&last.quad);
        let diag = (b[2] - b[0]).hypot(b[3] - b[1]);
        g::quad_is_convex(quad)
            && area >= 0.5 * before
            && area <= 2.0 * before
            && g::quad_distance(quad, &g::quad_apply(pred, &self.quad)) <= 0.35 * diag + 20.0
    }

    pub fn reference(&mut self, team: &Team, f: Arc<Frame>) -> Result<Tracked, String> {
        if self.cfg.refine_edges {
            let v = View { im: &f.levels[0] };
            self.modes = g::choose_modes(v, &self.quad, &EDGE_REF);
            self.quad = g::refine_edges(v, &self.quad, &self.modes, &EDGE_REF);
        }
        let a = self.make_anchor(team, &f, &IDENTITY).ok_or(
			"Not enough texture to track in the reference region (try tracking the surroundings, or a larger region)",
		)?;
        self.good_seq += 1;
        let a = Arc::new(Anchor {
            seq: self.good_seq,
            ..a
        });
        self.reference = Some(a.clone());
        self.anchor = Some(a);
        self.last = Some(Last {
            h: IDENTITY,
            quad: self.quad,
            out: self.quad,
        });
        self.good = Some(f);
        Ok(Tracked {
            values: self.quad.to_vec(),
            confidence: 1.0,
            lost: false,
        })
    }

    fn set_anchor(&mut self, a: Arc<Anchor>) {
        self.anchor = Some(a);
        self.since_anchor = 0;
    }

    pub fn track(&mut self, team: &Team, f: Arc<Frame>) -> Tracked {
        let (last_h, last_out) = self
            .last
            .as_ref()
            .map(|l| (l.h, l.out))
            .expect("reference first");
        let reference = self.reference.clone().expect("reference first");
        let mut anchor = self.anchor.clone().expect("reference first");
        let pred = match &self.before {
            Some(b) if self.lost_run == 0 => g::mul(&g::mul(&last_h, &g::inv(b)), &last_h),
            _ => last_h,
        };
        let away = !Arc::ptr_eq(&anchor, &reference);
        let mut r = self.measure(team, &anchor, &pred, &f);
        if away {
            self.since_anchor += 1;
            if !r.ok || self.since_anchor.is_multiple_of(8) {
                let back = self.measure(team, &reference, &pred, &f);
                if back.ok
                    && back.survival >= 0.5
                    && (!r.ok || back.inliers as f64 >= 0.8 * r.inliers as f64)
                {
                    anchor = reference.clone();
                    self.set_anchor(anchor.clone());
                    r = back;
                }
            }
        }
        if (!r.ok || r.survival < self.cfg.min_survival) && anchor.seq != self.good_seq {
            if self
                .fresh
                .as_ref()
                .is_none_or(|(seq, _)| *seq != self.good_seq)
            {
                let good = self.good.clone().expect("reference first");
                let a = self.make_anchor(team, &good, &last_h).map(Arc::new);
                self.fresh = Some((self.good_seq, a));
            }
            if let Some(fresh) = self.fresh.as_ref().and_then(|(_, a)| a.clone()) {
                let r2 = self.measure(team, &fresh, &pred, &f);
                if r2.ok && (!r.ok || r2.inliers > r.inliers) {
                    anchor = fresh;
                    self.set_anchor(anchor.clone());
                    r = r2;
                }
            }
        }
        let klt_quad = g::quad_apply(&r.h, &self.quad);
        let klt_ok = r.ok
            && r.inliers as f64 >= f64::max(8.0, 0.08 * r.total as f64)
            && self.plausible(&klt_quad, &pred);
        let mut out = klt_ok.then(|| {
            (
                r.h,
                g::planar_confidence(r.inliers, r.total, r.mean_err, self.cfg.ransac_threshold),
            )
        });
        if self.cfg.dense {
            let (from, start) = if klt_ok { (r.h, 2) } else { (pred, LEVELS - 1) };
            let mut d = self.dense(team, &reference, &from, &f, start);
            if d.is_none() && !Arc::ptr_eq(&anchor, &reference) {
                d = self.dense(team, &anchor, &from, &f, start);
            }
            if let Some((h, confidence)) = d {
                let q = g::quad_apply(&h, &self.quad);
                let b = g::bounds(&q);
                let diag = (b[2] - b[0]).hypot(b[3] - b[1]);
                let agrees = if klt_ok {
                    g::quad_distance(&q, &klt_quad) <= 0.05 * diag + 4.0
                } else {
                    confidence >= 0.45 && self.plausible(&q, &pred)
                };
                if agrees {
                    out = Some((h, confidence));
                }
            }
        }
        let Some((h, confidence)) = out else {
            self.lost_run += 1;
            return Tracked {
                values: last_out.to_vec(),
                confidence: 0.0,
                lost: true,
            };
        };
        let quad = g::quad_apply(&h, &self.quad);
        let mut shown = quad;
        if self.cfg.refine_edges && self.modes.iter().any(|m| m.is_some()) {
            shown = g::refine_edges(View { im: &f.levels[0] }, &quad, &self.modes, &EDGE);
        }
        self.before = (self.lost_run == 0).then_some(last_h);
        self.last = Some(Last {
            h,
            quad,
            out: shown,
        });
        self.lost_run = 0;
        self.good_seq += 1;
        self.good = Some(f);
        Tracked {
            values: shown.to_vec(),
            confidence,
            lost: false,
        }
    }
}
