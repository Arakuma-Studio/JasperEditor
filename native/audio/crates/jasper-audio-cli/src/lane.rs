//! Keyframed values (twin of `evaluateKeyframes`, packages/project/src/keyframes.ts, for numbers): linear, held and
//! cubic segments. The job's writer resolves what shape each segment has.
use crate::job::{Key, Lane};

impl Lane {
    pub fn is_constant(&self) -> bool {
        self.keys.is_empty()
    }

    /// The lane as it runs between the times `from` and `to`, its keys counted from `zero`.
    pub fn cut(&self, zero: f64, from: f64, to: f64) -> Lane {
        let k = &self.keys;
        let still = |v: f64| Lane {
            value: v,
            keys: Vec::new(),
        };
        let (Some(first), Some(last)) = (k.first(), k.last()) else {
            return still(self.value);
        };
        if to <= first.t {
            return still(first.v);
        }
        if from >= last.t {
            return still(last.v);
        }
        let a = k.partition_point(|p| p.t <= from).saturating_sub(1);
        let z = (k.partition_point(|p| p.t < to) + 1).clamp(a + 1, k.len());
        if k[a..z].iter().all(|p| p.v == k[a].v) {
            return still(k[a].v);
        }
        let moved = |p: &Key| Key {
            t: p.t - zero,
            ..p.clone()
        };
        Lane {
            value: k[a].v,
            keys: k[a..z].iter().map(moved).collect(),
        }
    }

    pub fn at(&self, t: f64) -> f64 {
        let k = &self.keys;
        let (Some(first), Some(last)) = (k.first(), k.last()) else {
            return self.value;
        };
        if t <= first.t || t.is_nan() {
            return first.v;
        }
        if t >= last.t {
            return last.v;
        }
        let i = k.partition_point(|p| p.t <= t);
        let (a, b) = (&k[i - 1], &k[i]);
        a.v + progress(a, (t - a.t) / (b.t - a.t)) * (b.v - a.v)
    }
}

fn progress(a: &Key, u: f64) -> f64 {
    if a.hold {
        return 0.0;
    }
    let Some([x1, y1, x2, y2]) = a.ease else {
        return u;
    };
    if u <= 0.0 {
        return 0.0;
    }
    if u >= 1.0 {
        return 1.0;
    }
    let t = solve(u, x1, x2);
    let s = 1.0 - t;
    3.0 * s * s * t * y1 + 3.0 * s * t * t * y2 + t * t * t
}

/// Error-free sum (Knuth) and product (Dekker), as the twin computes them.
fn two_sum(a: f64, b: f64) -> (f64, f64) {
    let s = a + b;
    let bb = s - a;
    (s, a - (s - bb) + (b - bb))
}
fn two_prod(a: f64, b: f64) -> (f64, f64) {
    const SPLIT: f64 = 134217729.0;
    let p = a * b;
    let ca = SPLIT * a;
    let ah = ca - (ca - a);
    let al = a - ah;
    let cb = SPLIT * b;
    let bh = cb - (cb - b);
    let bl = b - bh;
    (p, ah * bh - p + ah * bl + al * bh + al * bl)
}

/// The curve parameter where the time curve passes `u` (`solveEaseTime`).
fn solve(u: f64, x1: f64, x2: f64) -> f64 {
    if x1 == 1.0 && x2 == 0.0 {
        return 0.5 + ((u - 0.5) / 4.0).cbrt();
    }
    let (s, se) = two_sum(x1, x2);
    let (p, pe) = two_prod(0.375, s);
    let (q, qe) = two_sum(p, 0.125);
    let (d0, de) = two_sum(q, -u);
    let lo0 = de + qe + pe + 0.375 * se;
    let c1 = 0.75 * (1.0 - x1 + x2);
    let c2 = 1.5 * (1.0 - x1 - x2);
    let c3 = 3.0 * x1 - 3.0 * x2 + 1.0;
    let f = |w: f64| d0 + w * (c1 + w * (c2 + c3 * w)) + lo0;
    let df = |w: f64| c1 + w * (2.0 * c2 + 3.0 * c3 * w);
    let (mut lo, mut hi, mut w) = (-0.5, 0.5, u - 0.5);
    for _ in 0..200 {
        let fw = f(w);
        if fw == 0.0 {
            return 0.5 + w;
        }
        if fw > 0.0 {
            hi = w;
        } else {
            lo = w;
        }
        let dw = df(w);
        let mut next = if dw > 0.0 { w - fw / dw } else { f64::NAN };
        if !(next > lo && next < hi) {
            next = (lo + hi) / 2.0;
        }
        if (next - w).abs() <= 1e-15 || hi - lo <= 1e-15 {
            return 0.5 + next;
        }
        w = next;
    }
    0.5 + w
}
