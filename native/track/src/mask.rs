//! Mask tracker (`mask-klt@1`, `apps/engine/src/tracking/mask.ts`): the motion of the pixels inside an outline from
//! each frame to the next, accumulated.
use crate::corners::good_features;
use crate::geometry::{self as g, IDENTITY, bounds, polygon_mask};
use crate::homography::H;
use crate::image::Img;
use crate::lk::{LkParams, follow_checked};
use crate::motion::{Lcg, Matches, homography, refitted_similarity, translation};
use crate::output::Tracked;
use crate::team::Team;
use serde::Deserialize;

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Method {
    Position,
    PositionRotation,
    PositionScaleRotation,
    Perspective,
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MaskConfig {
    pub polygon: Vec<f64>,
    pub method: Method,
    pub max_features: usize,
    pub quality_level: f64,
    pub min_distance: f64,
    pub win_size: usize,
    pub max_level: usize,
    pub fb_max: f64,
    pub threshold: f64,
}

pub struct MaskTracker {
    cfg: MaskConfig,
    outline: Vec<f64>,
    total: H,
    rng: Lcg,
}

impl MaskTracker {
    pub fn new(cfg: MaskConfig) -> MaskTracker {
        MaskTracker {
            outline: cfg.polygon.clone(),
            cfg,
            total: IDENTITY,
            rng: Lcg(0x5eed),
        }
    }

    fn result(&self, confidence: f64, lost: bool) -> Tracked {
        Tracked {
            values: self.total.to_vec(),
            confidence,
            lost,
        }
    }

    pub fn step(&mut self, team: &Team, prev: Option<&[Img]>, cur: &[Img]) -> Tracked {
        let Some(prev) = prev else {
            return self.result(1.0, false);
        };
        let c = &self.cfg;
        let (w, h) = (cur[0].w, cur[0].h);
        let b = bounds(&self.outline);
        let (x0, y0) = (b[0].floor().max(0.0), b[1].floor().max(0.0));
        let (x1, y1) = (b[2].ceil().min(w as f64), b[3].ceil().min(h as f64));
        if !(x1 - x0 >= 4.0 && y1 - y0 >= 4.0) {
            return self.result(0.0, true);
        }
        let (mask, area) = polygon_mask(
            &self.outline,
            x0 as usize,
            y0 as usize,
            (x1 - x0) as usize,
            (y1 - y0) as usize,
        );
        let distance = c.min_distance.min((area as f64 / 400.0).sqrt()).max(3.0);
        let pts = good_features(
            team,
            &prev[0],
            &mask,
            c.max_features,
            c.quality_level,
            distance,
        );
        if pts.len() < 3 {
            return self.result(0.0, true);
        }
        let o = LkParams {
            win: c.win_size,
            iters: 30,
            eps: 0.01,
        };
        let mut m = Matches::default();
        for (p, hit) in pts.iter().zip(follow_checked(team, prev, cur, &pts, &o)) {
            if let Some((q, back)) = hit
                && back <= c.fb_max
            {
                m.src.push(*p);
                m.dst.push(q);
            }
        }
        let t = c.threshold;
        let rng = &mut self.rng;
        let fit = match c.method {
            Method::Position => {
                translation(&m, t).map(|([x, y], n)| ([1.0, 0.0, x, 0.0, 1.0, y, 0.0, 0.0, 1.0], n))
            }
            Method::PositionRotation => refitted_similarity(team, &m, rng, t, true),
            Method::PositionScaleRotation => refitted_similarity(team, &m, rng, t, false),
            Method::Perspective => {
                homography(&m, t).or_else(|| refitted_similarity(team, &m, rng, t, false))
            }
        };
        let Some((step, inliers)) = fit.filter(|(_, n)| *n >= 3 && n * 3 >= m.src.len()) else {
            return self.result(0.0, true);
        };
        self.total = g::normalize(g::mul(&step, &self.total));
        for p in self.outline.chunks_exact_mut(2) {
            let q = g::apply(&step, p[0], p[1]);
            p.copy_from_slice(&q);
        }
        self.result((inliers as f64 / pts.len() as f64).min(1.0), false)
    }
}
