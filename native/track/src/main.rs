//! jasper-track: one tracking or analysis job per process.
//!
//!   jasper-track run        reads the job (JSON) from stdin; results are NDJSON on stdout
//!   jasper-track --version  prints `{"name":"jasper-track","version":…,"protocol":…}`
//!
//! A failure is a last line `{"error":{"code":…,"message":…}}` and exit code 3.
// The loops over matrix indices follow the formulas; `!(a > b)` is also true for NaN, on purpose.
#![allow(
    clippy::needless_range_loop,
    clippy::neg_cmp_op_on_partial_ord,
    clippy::type_complexity,
    clippy::too_many_arguments
)]
mod align;
mod camera;
mod corners;
mod decode;
mod geometry;
mod homography;
mod image;
mod lk;
mod mask;
mod motion;
mod output;
mod planar;
mod point;
mod scenes;
mod simd;
mod subject;
mod team;
mod track;
mod warp;

use decode::{Failure, fail};
use serde::Deserialize;
use std::io::Read;

/// Bumped when the job or result format changes; the engine uses a binary of its own protocol only.
const PROTOCOL: u32 = 1;

#[derive(Deserialize)]
#[serde(tag = "job", rename_all = "lowercase")]
enum Job {
    Track(track::TrackJob),
    Camera(camera::CameraJob),
    Scenes(scenes::ScenesJob),
    Subject(subject::SubjectJob),
}

#[derive(Deserialize)]
struct Request {
    /// Threads to use (default: all).
    threads: Option<usize>,
    #[serde(flatten)]
    job: Job,
}

fn run(out: &output::Lines) -> Result<(), Failure> {
    let mut text = String::new();
    std::io::stdin()
        .read_to_string(&mut text)
        .map_err(|e| fail("VALIDATION_FAILED", e.to_string()))?;
    let r: Request = serde_json::from_str(&text)
        .map_err(|e| fail("VALIDATION_FAILED", format!("Invalid job: {e}")))?;
    let all = std::thread::available_parallelism().map_or(4, |n| n.get());
    let threads = r.threads.unwrap_or(all).clamp(1, 256);
    let _ = rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build_global();
    match &r.job {
        Job::Track(j) => track::run(j, threads, out),
        Job::Camera(j) => camera::run(j, threads, out),
        Job::Scenes(j) => scenes::run(j, out),
        Job::Subject(j) => subject::run(j, out),
    }
}

fn main() {
    let arg = std::env::args().nth(1);
    match arg.as_deref() {
        Some("--version") => {
            println!(
                "{}",
                serde_json::json!({ "name": "jasper-track", "version": env!("CARGO_PKG_VERSION"), "protocol": PROTOCOL })
            );
        }
        Some("run") => {
            let out = output::Output::new();
            let result = run(&out.lines());
            if let Err(e) = &result {
                out.lines().send(
                    serde_json::json!({ "error": { "code": e.code, "message": e.message } })
                        .to_string(),
                );
            }
            out.finish();
            if result.is_err() {
                std::process::exit(3);
            }
        }
        _ => {
            eprintln!("usage: jasper-track run < job.json");
            std::process::exit(2);
        }
    }
}
