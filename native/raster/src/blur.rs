// Shadows of one colour: the silhouette is drawn as coverage only (a quarter of the memory of a coloured layer) and
// blurred with a Gaussian, on a coarser grid when the blur is wide: a wide blur leaves nothing a coarse grid would miss.
// Reducing and enlarging the grid blur a little themselves; that variance is known and is taken off first.
use crate::picture;
use crate::scene::Shadow;
use skia_safe::{surfaces, AlphaType, Canvas, Color4f, ColorType, Image, ImageInfo, Paint, SamplingOptions};
use std::cell::RefCell;

#[derive(Default)]
struct Scratch {
    mask: Vec<u8>,
    a: Vec<f32>,
    b: Vec<f32>,
    line: Vec<f32>,
}
thread_local! { static SCRATCH: RefCell<Scratch> = RefCell::default(); }

/// Draws the blurred silhouette in `color` onto `canvas`, whose matrix only scales and moves.
pub fn shadow(canvas: &Canvas, h: &Shadow, color: Color4f, silhouette: &dyn Fn(&Canvas)) {
    let info = canvas.image_info();
    let (w, hh) = (info.width().max(1) as usize, info.height().max(1) as usize);
    let m = canvas.local_to_device_as_3x3();
    SCRATCH.with(|s| {
        let s = &mut *s.borrow_mut();
        s.mask.clear();
        s.mask.resize(w * hh, 0);
        let a8 = ImageInfo::new((w as i32, hh as i32), ColorType::Alpha8, AlphaType::Premul, None);
        {
            let props = picture::props();
            let Some(mut surface) = surfaces::wrap_pixels(&a8, &mut s.mask, None, Some(&props)) else { return };
            let c = surface.canvas();
            c.set_matrix(&canvas.local_to_device());
            c.translate((h.dx, h.dy));
            silhouette(c);
        }
        blur(s, w, hh, h.sigma * m.scale_x());
        let data = skia_safe::Data::new_copy(&s.mask);
        let Some(image): Option<Image> = skia_safe::images::raster_from_data(&a8, data, w) else { return };
        let mut p = Paint::new(color, None);
        p.set_anti_alias(false);
        canvas.save();
        canvas.reset_matrix();
        canvas.draw_image_with_sampling_options(&image, (0, 0), SamplingOptions::default(), Some(&p));
        canvas.restore();
    });
}

/// Grid step for a blur of `sigma` device px: the blur stays at least 3 grid cells wide.
fn step(sigma: f32) -> usize {
    [16, 8, 4, 2].into_iter().find(|k| sigma >= 3.0 * *k as f32).unwrap_or(1)
}

fn blur(s: &mut Scratch, w: usize, h: usize, sigma: f32) {
    let k = step(sigma);
    let (gw, gh) = (w.div_ceil(k), h.div_ceil(k));
    let kf = k as f32;
    // Averaging k px has the variance (k² − 1) / 12, linear enlargement (k² − 1) / 6.
    let own = (kf * kf - 1.0) / 4.0;
    let sigma = (sigma * sigma - own).max(1e-4).sqrt() / kf;
    let reach = (3.5 * sigma).ceil() as usize;
    let mut g: Vec<f32> = (0..=reach).map(|i| (-((i * i) as f32) / (2.0 * sigma * sigma)).exp()).collect();
    let total = g[0] + 2.0 * g[1..].iter().sum::<f32>();
    g.iter_mut().for_each(|v| *v /= total);
    reduce(&s.mask, w, h, k, gw, gh, &mut s.a);
    s.b.resize(gw * gh, 0.0);
    columns(&s.a, &mut s.b, gw, gh, &g);
    transpose(&s.b, &mut s.a, gw, gh);
    columns(&s.a, &mut s.b, gh, gw, &g);
    transpose(&s.b, &mut s.a, gh, gw);
    enlarge(&s.a, gw, gh, k, &mut s.mask, w, h, &mut s.line);
}

/// Convolves every column with the symmetric kernel `g` (its centre first); outside is transparent.
fn columns(src: &[f32], out: &mut [f32], w: usize, h: usize, g: &[f32]) {
    for y in 0..h {
        let to = &mut out[y * w..(y + 1) * w];
        to.iter_mut().zip(&src[y * w..]).for_each(|(o, v)| *o = v * g[0]);
        for (i, c) in g.iter().enumerate().skip(1) {
            let above = y.checked_sub(i).map(|y| &src[y * w..(y + 1) * w]);
            let below = (y + i < h).then(|| &src[(y + i) * w..(y + i + 1) * w]);
            match (above, below) {
                (Some(a), Some(b)) => to.iter_mut().zip(a.iter().zip(b)).for_each(|(o, (a, b))| *o += c * (a + b)),
                (Some(v), None) | (None, Some(v)) => to.iter_mut().zip(v).for_each(|(o, v)| *o += c * v),
                (None, None) => break,
            }
        }
    }
}

fn reduce(src: &[u8], w: usize, h: usize, k: usize, gw: usize, gh: usize, out: &mut Vec<f32>) {
    out.clear();
    out.resize(gw * gh, 0.0);
    if k == 1 {
        out.iter_mut().zip(src).for_each(|(o, v)| *o = *v as f32);
        return;
    }
    let scale = 1.0 / (k * k) as f32;
    for y in 0..h {
        let row = &src[y * w..(y + 1) * w];
        let to = &mut out[(y / k) * gw..(y / k + 1) * gw];
        for (o, px) in to.iter_mut().zip(row.chunks(k)) {
            *o += px.iter().map(|v| *v as u32).sum::<u32>() as f32 * scale;
        }
    }
}

fn transpose(src: &[f32], out: &mut [f32], w: usize, h: usize) {
    const B: usize = 16;
    for by in (0..h).step_by(B) {
        for bx in (0..w).step_by(B) {
            for y in by..(by + B).min(h) {
                for x in bx..(bx + B).min(w) {
                    out[x * h + y] = src[y * w + x];
                }
            }
        }
    }
}

fn enlarge(src: &[f32], gw: usize, gh: usize, k: usize, out: &mut [u8], w: usize, h: usize, line: &mut Vec<f32>) {
    let byte = |v: f32| (v + 0.5).clamp(0.0, 255.0) as u8;
    if k == 1 {
        out.iter_mut().zip(src).for_each(|(o, v)| *o = byte(*v));
        return;
    }
    let at = |i: usize, n: usize| {
        let p = (i as f32 + 0.5) / k as f32 - 0.5;
        let a = p.floor();
        ((a.max(0.0) as usize).min(n - 1), ((a + 1.0).max(0.0) as usize).min(n - 1), p - a)
    };
    let cols: Vec<(usize, usize, f32)> = (0..w).map(|x| at(x, gw)).collect();
    line.clear();
    line.resize(gw, 0.0);
    for y in 0..h {
        let (a, b, t) = at(y, gh);
        let (ra, rb) = (&src[a * gw..(a + 1) * gw], &src[b * gw..(b + 1) * gw]);
        for x in 0..gw {
            line[x] = ra[x] + (rb[x] - ra[x]) * t;
        }
        for (o, (a, b, t)) in out[y * w..(y + 1) * w].iter_mut().zip(&cols) {
            *o = byte(line[*a] + (line[*b] - line[*a]) * t);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A true Gaussian of the same mask, the slow way.
    fn gauss(mask: &[u8], w: usize, h: usize, sigma: f32) -> Vec<f32> {
        let r = (4.0 * sigma).ceil() as isize;
        let g: Vec<f32> = (-r..=r).map(|i| (-(i * i) as f32 / (2.0 * sigma * sigma)).exp()).collect();
        let n: f32 = g.iter().sum();
        let pass = |src: &[f32], w: usize, h: usize| {
            let mut out = vec![0f32; w * h];
            for y in 0..h {
                for x in 0..w {
                    let mut v = 0.0;
                    for (k, c) in g.iter().enumerate() {
                        let i = x as isize + k as isize - r;
                        if i >= 0 && (i as usize) < w {
                            v += c * src[y * w + i as usize];
                        }
                    }
                    out[x * h + y] = v / n;
                }
            }
            out
        };
        let src: Vec<f32> = mask.iter().map(|v| *v as f32).collect();
        pass(&pass(&src, w, h), h, w)
    }

    #[test]
    fn close_to_a_gaussian_at_every_width() {
        let (w, h) = (240, 160);
        for sigma in [0.8, 2.5, 5.9, 6.1, 12.0, 25.0] {
            let mut mask = vec![0u8; w * h];
            for y in 60..100 {
                for x in 70..170 {
                    if (x / 9 + y / 13) % 3 != 0 {
                        mask[y * w + x] = 255;
                    }
                }
            }
            let want = gauss(&mask, w, h, sigma);
            let mut s = Scratch { mask, ..Default::default() };
            blur(&mut s, w, h, sigma);
            let worst = s.mask.iter().zip(&want).map(|(a, b)| (*a as f32 - b).abs()).fold(0.0, f32::max);
            println!("sigma {sigma}: worst {worst}");
            assert!(worst < 1.6, "sigma {sigma}: {worst}");
        }
    }
}
