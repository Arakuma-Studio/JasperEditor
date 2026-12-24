//! Warp Stabilizer analysis (`warp-klt@1`, `apps/engine/src/tracking/warp.ts`): features followed frame to frame, and
//! three models of the motion between consecutive frames. Following the features is a chain; the models of a frame
//! only need its matches, so they are fitted off the chain.
use crate::corners::{Mask, good_features};
use crate::geometry::{IDENTITY, js_round};
use crate::image::Img;
use crate::lk::{LkParams, follow_checked};
use crate::motion::{Lcg, Matches, SAMPLES, homography, ransac_similarity, translation};
use crate::output::Tracked;
use crate::team::Team;
use serde::Deserialize;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct WarpConfig {
    pub max_features: usize,
    pub quality_level: f64,
    pub min_distance: f64,
    pub win_size: usize,
    pub max_level: usize,
    pub fb_max: f64,
    pub threshold: f64,
}

pub struct WarpTracker {
    cfg: WarpConfig,
    pts: Vec<[f32; 2]>,
    ids: Vec<u32>,
    next_id: u32,
    rng: Lcg,
}

/// What the models of one frame are fitted to.
pub struct WarpFrame {
    matches: Matches,
    seed: u32,
    threshold: f64,
    pts: Vec<[f32; 2]>,
    ids: Vec<u32>,
    reference: bool,
}

impl WarpTracker {
    pub fn new(cfg: WarpConfig) -> WarpTracker {
        WarpTracker {
            cfg,
            pts: vec![],
            ids: vec![],
            next_id: 0,
            rng: Lcg(0x5eed),
        }
    }

    fn replenish(&mut self, team: &Team, im: &Img) {
        let c = &self.cfg;
        let want = c.max_features - self.ids.len().min(c.max_features);
        if (want as f64) < c.max_features as f64 * 0.1 {
            return;
        }
        let mut mask = Mask::full(im.w, im.h);
        let r = js_round(c.min_distance).max(2.0) as i64;
        for p in &self.pts {
            mask.punch(
                js_round(p[0] as f64) as i64,
                js_round(p[1] as f64) as i64,
                r,
            );
        }
        for p in good_features(team, im, &mask, want, c.quality_level, c.min_distance) {
            self.pts.push(p);
            self.ids.push(self.next_id);
            self.next_id += 1;
        }
    }

    pub fn step(&mut self, team: &Team, prev: Option<&[Img]>, cur: &[Img]) -> WarpFrame {
        let mut matches = Matches::default();
        if let Some(prev) = prev {
            let (w, h) = (cur[0].w as f32, cur[0].h as f32);
            let o = LkParams {
                win: self.cfg.win_size,
                iters: 30,
                eps: 0.01,
            };
            let hits = follow_checked(team, prev, cur, &self.pts, &o);
            let mut ids = vec![];
            for ((p, id), hit) in self.pts.iter().zip(&self.ids).zip(hits) {
                let Some((q, back)) = hit else { continue };
                if back <= self.cfg.fb_max
                    && q[0] >= 0.0
                    && q[1] >= 0.0
                    && q[0] <= w - 1.0
                    && q[1] <= h - 1.0
                {
                    matches.src.push(*p);
                    matches.dst.push(q);
                    ids.push(*id);
                }
            }
            self.pts = matches.dst.clone();
            self.ids = ids;
        }
        let seed = self.rng.0;
        if matches.src.len() >= 3 {
            for _ in 0..2 * SAMPLES {
                self.rng.below(1);
            }
        }
        self.replenish(team, &cur[0]);
        WarpFrame {
            matches,
            seed,
            threshold: self.cfg.threshold,
            pts: self.pts.clone(),
            ids: self.ids.clone(),
            reference: prev.is_none(),
        }
    }
}

impl WarpFrame {
    /// tx, ty, a, b, stx, sty, h0 … h7, inliers, features, n, (id, x, y) × n.
    pub fn fit(self) -> Tracked {
        let m = &self.matches;
        let n = m.src.len();
        let (mut t, mut s, mut h, mut inliers) = ([0.0; 2], IDENTITY, IDENTITY, 0);
        if !self.reference {
            t = translation(m, self.threshold * 1.5).map_or([0.0; 2], |v| v.0);
            let sim = if n < 3 {
                None
            } else {
                ransac_similarity(None, m, &mut Lcg(self.seed), self.threshold * 1.5, false)
            };
            s = [1.0, 0.0, t[0], 0.0, 1.0, t[1], 0.0, 0.0, 1.0];
            if let Some((v, on)) = sim {
                (s, inliers) = (v, on.len());
            }
            h = s;
            if let Some((v, on)) = homography(m, self.threshold) {
                (h, inliers) = (v, on);
            }
        }
        let mut values = vec![t[0], t[1], s[0], s[3], s[2], s[5]];
        values.extend(&h[..8]);
        values.extend([inliers as f64, n as f64, self.ids.len() as f64]);
        for (id, p) in self.ids.iter().zip(&self.pts) {
            values.extend([*id as f64, p[0] as f64, p[1] as f64]);
        }
        Tracked {
            values,
            confidence: if n > 0 {
                inliers as f64 / n as f64
            } else {
                0.0
            },
            lost: n < 8,
        }
    }
}
