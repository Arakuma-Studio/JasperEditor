//! Point tracker (`template@1`, `apps/engine/src/tracking/point.ts`): normalised cross-correlation of the reference
//! patch around the predicted position, then Lucas–Kanade from the reference frame. The correlation is a port of
//! OpenCV 4.12 `matchTemplate` TM_CCOEFF_NORMED (modules/imgproc/src/templmatch.cpp, Apache-2.0;
//! licenses/ported/opencv-tracking.md) with exact integer sums instead of a Fourier transform.
use crate::decode::{Failure, fail};
use crate::geometry::js_round;
use crate::image::{Img, lk_pyramid};
use crate::lk::{LkParams, MAX_WIN, follow};
use crate::multiversion;
use crate::output::Tracked;
use crate::team::Team;
use serde::Deserialize;

#[derive(Deserialize, Clone)]
pub struct PointConfig {
    pub point: [f64; 2],
    pub patch: usize,
    pub search: f64,
    #[serde(rename = "minScore")]
    pub min_score: f64,
}

struct Template {
    side: usize,
    px: Vec<i16>,
    mean: f64,
    norm: f64,
}

pub struct PointTracker {
    cfg: PointConfig,
    patch: usize,
    half: i64,
    template: Option<Template>,
    /// Picture around the reference point and its corner, for the refinement.
    around: Option<(Vec<Img>, [f64; 2])>,
    offset: [f64; 2],
    last: [f64; 2],
    prev: Option<[f64; 2]>,
    lost_run: usize,
}

multiversion! {
    /// Σ I·T, Σ I and Σ I² of one row of the template at every column.
    fn accumulate(row: &[u8], t: &[i16], cross: &mut [i64], tmp: &mut [i32]) {
        let n = cross.len();
        let tmp = &mut tmp[..n];
        tmp.fill(0);
        for (k, &v) in t.iter().enumerate() {
            let v = v as i32;
            for (o, &p) in tmp.iter_mut().zip(&row[k..k + n]) {
                *o += p as i32 * v;
            }
        }
        for (o, &v) in cross.iter_mut().zip(tmp.iter()) {
            *o += v as i64;
        }
    }
}

impl Template {
    fn new(im: &Img, x: usize, y: usize, side: usize) -> Template {
        let px: Vec<i16> = (y..y + side)
            .flat_map(|r| im.row(r)[x..x + side].iter().map(|v| *v as i16))
            .collect();
        let n = px.len() as f64;
        let mean = px.iter().map(|v| *v as f64).sum::<f64>() / n;
        let var = px.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / n - mean * mean;
        Template {
            side,
            px,
            mean,
            norm: var.max(0.0).sqrt() * n.sqrt(),
        }
    }

    /// Scores of the template at every position inside the rectangle: width, height, values.
    fn scores(
        &self,
        team: &Team,
        im: &Img,
        x0: usize,
        y0: usize,
        w: usize,
        h: usize,
    ) -> (usize, usize, Vec<f32>) {
        let s = self.side;
        let (rw, rh) = (w - s + 1, h - s + 1);
        if self.norm * self.norm / ((s * s) as f64) < f64::EPSILON {
            return (rw, rh, vec![1.0; rw * rh]);
        }
        let inv_area = 1.0 / (s * s) as f64;
        let rows = team.map(rh, |r| {
            let mut cross = vec![0i64; rw];
            let mut tmp = vec![0i32; rw];
            let (mut sum, mut sq) = (vec![0u32; w + 1], vec![0u64; w + 1]);
            for k in 0..s {
                let row = &im.row(y0 + r + k)[x0..x0 + w];
                accumulate(row, &self.px[k * s..(k + 1) * s], &mut cross, &mut tmp);
                let (mut a, mut b) = (0u32, 0u64);
                for (x, &v) in row.iter().enumerate() {
                    a += v as u32;
                    b += v as u64 * v as u64;
                    sum[x + 1] += a;
                    sq[x + 1] += b;
                }
            }
            (0..rw)
                .map(|x| {
                    let t = (sum[x + s] - sum[x]) as f64;
                    let square = (sq[x + s] - sq[x]) as f64;
                    let num = cross[x] as f64 - t * self.mean;
                    let spread = (square - t * t * inv_area).max(0.0);
                    let den = if spread <= (10.0 * f32::EPSILON as f64 * square).min(0.5) {
                        0.0
                    } else {
                        spread.sqrt() * self.norm
                    };
                    (if num.abs() < den {
                        num / den
                    } else if num.abs() < den * 1.125 {
                        num.signum()
                    } else {
                        0.0
                    }) as f32
                })
                .collect::<Vec<f32>>()
        });
        (rw, rh, rows.concat())
    }
}

/// Top left corner of the square of half side `half` around `p`, when it lies inside the picture.
fn square(im: &Img, p: [f64; 2], half: i64) -> Option<[usize; 2]> {
    let (x, y) = (js_round(p[0]) as i64 - half, js_round(p[1]) as i64 - half);
    let s = 2 * half + 1;
    (x >= 0 && y >= 0 && x + s <= im.w as i64 && y + s <= im.h as i64)
        .then_some([x as usize, y as usize])
}

impl PointTracker {
    pub fn new(cfg: PointConfig) -> Result<PointTracker, Failure> {
        let patch = (cfg.patch | 1).max(5);
        if patch > MAX_WIN {
            return Err(fail(
                "VALIDATION_FAILED",
                format!("The patch is larger than {MAX_WIN} px"),
            ));
        }
        Ok(PointTracker {
            patch,
            half: (patch as i64 - 1) / 2,
            template: None,
            around: None,
            offset: [0.0; 2],
            last: cfg.point,
            prev: None,
            lost_run: 0,
            cfg,
        })
    }

    fn neighbourhood(&self, im: &Img, p: [f64; 2]) -> Option<(Vec<Img>, [f64; 2])> {
        let half = self.half + 6;
        let [x, y] = square(im, p, half)?;
        let s = 2 * half as usize + 1;
        Some((
            lk_pyramid(im.crop(x, y, s, s), self.patch, 1),
            [x as f64, y as f64],
        ))
    }

    pub fn reference(&mut self, im: &Img) -> Result<Tracked, String> {
        let r = self.cfg.point;
        if im.w < self.patch || im.h < self.patch {
            return Err("The picture is smaller than the tracked patch".into());
        }
        let at = |v: f64, n: usize| {
            js_round(v)
                .max(self.half as f64)
                .min((n as i64 - 1 - self.half) as f64) as i64
        };
        let (cx, cy) = (at(r[0], im.w), at(r[1], im.h));
        self.template = Some(Template::new(
            im,
            (cx - self.half) as usize,
            (cy - self.half) as usize,
            self.patch,
        ));
        self.offset = [r[0] - cx as f64, r[1] - cy as f64];
        self.around = self.neighbourhood(im, r);
        Ok(Tracked {
            values: r.to_vec(),
            confidence: 1.0,
            lost: false,
        })
    }

    fn refine(&self, im: &Img, est: [f64; 2]) -> Option<[f64; 2]> {
        let (from, o) = self.around.as_ref()?;
        let (to, c) = self.neighbourhood(im, est)?;
        let p = [
            (self.cfg.point[0] - o[0]) as f32,
            (self.cfg.point[1] - o[1]) as f32,
        ];
        let q = [(est[0] - c[0]) as f32, (est[1] - c[1]) as f32];
        let r = follow(
            from,
            &to,
            p,
            Some(q),
            &LkParams {
                win: self.patch,
                iters: 30,
                eps: 0.005,
            },
        )?;
        Some([r[0] as f64 + c[0], r[1] as f64 + c[1]])
    }

    pub fn track(&mut self, team: &Team, im: &Img) -> Tracked {
        let t = self.template.as_ref().expect("reference first");
        let pred = match self.prev {
            Some(p) if self.lost_run == 0 => [2.0 * self.last[0] - p[0], 2.0 * self.last[1] - p[1]],
            _ => self.last,
        };
        let radius = js_round(self.cfg.search * if self.lost_run > 0 { 2.0 } else { 1.0 }) as i64;
        let c = [
            js_round(pred[0] - self.offset[0]) as i64,
            js_round(pred[1] - self.offset[1]) as i64,
        ];
        let x0 = (c[0] - radius - self.half).max(0);
        let y0 = (c[1] - radius - self.half).max(0);
        let x1 = (c[0] + radius + self.half + 1).min(im.w as i64);
        let y1 = (c[1] + radius + self.half + 1).min(im.h as i64);
        let need = self.patch as i64 + 2;
        let mut found = None;
        if x1 - x0 >= need && y1 - y0 >= need {
            let (w, h, s) = t.scores(
                team,
                im,
                x0 as usize,
                y0 as usize,
                (x1 - x0) as usize,
                (y1 - y0) as usize,
            );
            let mut best = 0;
            for (i, v) in s.iter().enumerate() {
                if *v > s[best] {
                    best = i;
                }
            }
            let (mx, my) = (best % w, best / w);
            let at = |x: usize, y: usize| s[y * w + x] as f64;
            let peak = |a: f64, b: f64, c: f64| {
                let den = a - 2.0 * b + c;
                if den.abs() > 1e-9 {
                    ((0.5 * (a - c)) / den).clamp(-0.5, 0.5)
                } else {
                    0.0
                }
            };
            let sx = if mx > 0 && mx < w - 1 {
                peak(at(mx - 1, my), at(mx, my), at(mx + 1, my))
            } else {
                0.0
            };
            let sy = if my > 0 && my < h - 1 {
                peak(at(mx, my - 1), at(mx, my), at(mx, my + 1))
            } else {
                0.0
            };
            let est = [
                x0 as f64 + mx as f64 + sx + self.half as f64 + self.offset[0],
                y0 as f64 + my as f64 + sy + self.half as f64 + self.offset[1],
            ];
            let score = s[best] as f64;
            if score >= self.cfg.min_score {
                found = Some((est, score));
            }
        }
        let Some((est, score)) = found else {
            self.lost_run += 1;
            return Tracked {
                values: self.last.to_vec(),
                confidence: 0.0,
                lost: true,
            };
        };
        let pos = self
            .refine(im, est)
            .filter(|p| (p[0] - est[0]).hypot(p[1] - est[1]) < 1.5)
            .unwrap_or(est);
        self.prev = (self.lost_run == 0).then_some(self.last);
        self.last = pos;
        self.lost_run = 0;
        Tracked {
            values: pos.to_vec(),
            confidence: score.clamp(0.0, 1.0),
            lost: false,
        }
    }
}
