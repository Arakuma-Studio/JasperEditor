//! Feature tracking of the camera solver (`apps/engine/src/camtrack/features.ts`, after EffectCraft's `features.rs`,
//! licenses/ported/three-d.md): corners followed frame to frame by Lucas–Kanade with a forward–backward check, the
//! matches of each step checked against a RANSAC fundamental matrix, new corners where features were lost.
use super::solver::{Track, Tracks};
use super::views::{P2, Pairs, epipolar_inliers};
use crate::corners::{Mask, good_features};
use crate::geometry::js_round;
use crate::image::Img;
use crate::lk::{LkParams, follow_checked};
use crate::team::Team;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FeatureConfig {
    /// Analysis size (pixels).
    pub width: usize,
    pub height: usize,
    /// Display pixels per analysis pixel.
    pub factor: f64,
    /// Features kept alive.
    target: usize,
    min_distance: f64,
    quality_level: f64,
    pub win_size: usize,
    pub max_level: usize,
    /// Forward–backward error limit (analysis px).
    fb_max: f64,
    /// Epipolar (Sampson) inlier distance (analysis px).
    epipolar: f64,
}

/// Distance kept from the picture's edge.
const BORDER: f32 = 3.0;

pub struct FeatureTracker {
    cfg: FeatureConfig,
    pts: Vec<[f32; 2]>,
    /// Track of each live feature.
    ids: Vec<u32>,
    pub tracks: Vec<Track>,
    pub frames: usize,
}

impl FeatureTracker {
    pub fn new(cfg: FeatureConfig) -> FeatureTracker {
        FeatureTracker {
            cfg,
            pts: vec![],
            ids: vec![],
            tracks: vec![],
            frames: 0,
        }
    }
    pub fn live(&self) -> usize {
        self.pts.len()
    }

    fn inside(&self, p: [f32; 2]) -> bool {
        let (w, h) = (
            self.cfg.width as f32 - BORDER,
            self.cfg.height as f32 - BORDER,
        );
        p[0] >= BORDER && p[1] >= BORDER && p[0] < w && p[1] < h
    }
    fn to_display(&self, p: [f32; 2]) -> P2 {
        p.map(|v| (v as f64 + 0.5) * self.cfg.factor - 0.5)
    }

    fn follow(&mut self, team: &Team, prev: &[Img], cur: &[Img]) {
        let o = LkParams {
            win: self.cfg.win_size,
            iters: 30,
            eps: 0.01,
        };
        let (mut pairs, mut kept) = (Pairs::default(), vec![]);
        for (i, hit) in follow_checked(team, prev, cur, &self.pts, &o)
            .into_iter()
            .enumerate()
        {
            let Some((q, back)) = hit else { continue };
            if self.inside(q) && back <= self.cfg.fb_max {
                pairs.push(self.pts[i].map(|v| v as f64), q.map(|v| v as f64));
                kept.push((self.ids[i], q));
            }
        }
        let seed = (self.frames as u64).wrapping_mul(2654435761) as u32;
        let on = epipolar_inliers(&pairs, self.cfg.epipolar, seed);
        (self.ids, self.pts) = kept
            .into_iter()
            .zip(on)
            .filter(|(_, on)| *on)
            .map(|(k, _)| k)
            .unzip();
        for (id, p) in self.ids.iter().zip(&self.pts) {
            let q = self.to_display(*p);
            self.tracks[*id as usize].pts.push(q);
        }
    }

    fn detect(&mut self, team: &Team, im: &Img) {
        let c = &self.cfg;
        let want = c.target.saturating_sub(self.pts.len());
        if (want as f64) < c.target as f64 * 0.1 {
            return;
        }
        let mut mask = Mask::full(im.w, im.h);
        for p in &self.pts {
            mask.punch(
                js_round(p[0] as f64) as i64,
                js_round(p[1] as f64) as i64,
                c.min_distance as i64,
            );
        }
        for p in good_features(team, im, &mask, want, c.quality_level, c.min_distance) {
            if self.inside(p) {
                let id = self.tracks.len() as u32;
                self.tracks.push(Track {
                    id,
                    start: self.frames,
                    pts: vec![self.to_display(p)],
                });
                self.pts.push(p);
                self.ids.push(id);
            }
        }
    }

    /// Feeds the next frame (its LK pyramid) after `prev`.
    pub fn push(&mut self, team: &Team, prev: Option<&[Img]>, cur: &[Img]) {
        if let Some(prev) = prev {
            self.follow(team, prev, cur);
        }
        self.detect(team, &cur[0]);
        self.frames += 1;
    }

    /// The tracks of three frames or more (display px).
    pub fn result(self, display: P2, detailed: bool) -> Tracks {
        let tracks = self
            .tracks
            .into_iter()
            .filter(|t| t.pts.len() >= 3)
            .collect();
        Tracks {
            size: display,
            frames: self.frames,
            factor: self.cfg.factor,
            detailed,
            tracks,
        }
    }
}
