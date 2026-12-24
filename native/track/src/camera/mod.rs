//! The `camera` job (3D Camera Tracker): feature tracks of a clip, from FFmpeg or the engine's cache, and the camera
//! solved from them. Progress lines `{"progress","stage"}`, then `{"solve","tracks"}`.
mod bundle;
mod features;
mod linalg;
mod solver;
mod views;

use crate::decode::{Failure, Span, fail};
use crate::image::{Img, lk_pyramid};
use crate::multiversion;
use crate::output::Lines;
use crate::team::Team;
use crate::track::stream;
use features::{FeatureConfig, FeatureTracker};
use serde::Deserialize;
use solver::{Settings, Tracks, solve_camera};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraJob {
    ffmpeg: String,
    /// The frames as rgb24 at the analysis size.
    span: Span,
    features: FeatureConfig,
    /// Display size of the media.
    display: [f64; 2],
    settings: Settings,
    /// Track ids the user deleted.
    deleted: Vec<u32>,
    /// Where the feature tracks are cached (read when present).
    tracks_cache: Option<PathBuf>,
}

fn progress(out: &Lines, fraction: f64, stage: &str) {
    out.send(serde_json::json!({ "progress": fraction, "stage": stage }).to_string());
}

multiversion! {
    /// Rec. 601 luma of packed RGB.
    fn grey(rgb: &[u8], out: &mut [u8]) {
        for (o, p) in out.iter_mut().zip(rgb.as_chunks::<3>().0) {
            *o = ((p[0] as u32 * 77 + p[1] as u32 * 150 + p[2] as u32 * 29) >> 8) as u8;
        }
    }
}

fn track_features(job: &CameraJob, threads: usize, out: &Lines) -> Result<Tracks, Failure> {
    let c = &job.features;
    let (w, h, win, levels) = (c.width, c.height, c.win_size, c.max_level);
    let total = job.span.count;
    let team = Team::new(threads.clamp(1, 12));
    let mut t = FeatureTracker::new(c.clone());
    let mut prev: Option<Vec<Img>> = None;
    let prepare = move |rgb: Vec<u8>| {
        let mut px = vec![0; w * h];
        grey(&rgb, &mut px);
        lk_pyramid(Img::from_packed(&px, w, h), win, levels)
    };
    stream(&job.ffmpeg, &job.span, w * h * 3, prepare, |cur| {
        t.push(&team, prev.as_deref(), &cur);
        prev = Some(cur);
        let k = t.frames;
        progress(
            out,
            0.5 * k as f64 / total as f64,
            &format!("Analyzing frame {k}/{total} ({} features)", t.live()),
        );
    })?;
    if t.frames < 2 {
        return Err(fail(
            "CAMTRACK_FAILED",
            "The span has fewer than two frames that could be decoded",
        ));
    }
    Ok(t.result(job.display, job.settings.detailed))
}

pub fn run(job: &CameraJob, threads: usize, out: &Lines) -> Result<(), Failure> {
    let c = &job.features;
    if c.width == 0
        || c.height == 0
        || c.width.saturating_mul(c.height) > 1 << 26
        || job.span.count > 1 << 24
    {
        return Err(fail("VALIDATION_FAILED", "Invalid tracking size"));
    }
    let cached = job
        .tracks_cache
        .as_ref()
        .and_then(|p| std::fs::read(p).ok());
    let cached = cached.and_then(|text| serde_json::from_slice::<Tracks>(&text).ok());
    let usable = |t: &Tracks| t.frames == job.span.count && t.detailed == job.settings.detailed;
    let tracks = match cached.filter(usable) {
        Some(t) => t,
        None => {
            let t = track_features(job, threads, out)?;
            if let Some(p) = &job.tracks_cache {
                // A cache that cannot be written only costs the next solve its time.
                let tmp = p.with_extension(format!("{}.tmp", std::process::id()));
                let _ = std::fs::write(&tmp, serde_json::to_vec(&t).expect("plain numbers"))
                    .and_then(|()| std::fs::rename(&tmp, p));
            }
            t
        }
    };
    let solve = solve_camera(&tracks, &job.settings, &job.deleted, &|f, stage| {
        progress(out, 0.5 + f * 0.5, stage)
    })?;
    out.send(serde_json::json!({ "solve": solve, "tracks": tracks.tracks.len() }).to_string());
    Ok(())
}
