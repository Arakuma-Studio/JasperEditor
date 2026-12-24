//! The `track` job: one or two passes away from the reference frame, each a decoder, a stage that prepares frames in
//! parallel and a chain that follows the motion in order.
use crate::align::Hold;
use crate::decode::{Failure, Frames, Span, fail, read_span};
use crate::geometry::rasterize_holdout;
use crate::image::{Img, lk_pyramid};
use crate::mask::{MaskConfig, MaskTracker};
use crate::output::{Lines, Tracked, frame_line};
use crate::planar::{Frame, PlanarConfig, PlanarTracker};
use crate::point::{PointConfig, PointTracker};
use crate::team::Team;
use crate::warp::{WarpConfig, WarpTracker};
use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Config {
    Planar(PlanarConfig),
    Point(PointConfig),
    Mask(MaskConfig),
    Warp(WarpConfig),
}

#[derive(Deserialize)]
struct Pass {
    /// Runs of source frames in pass order; with `reverse` each run is tracked from its last frame to its first.
    spans: Vec<Span>,
    reverse: bool,
}

/// Hold-out polygons (tracking px): those of every frame, and those of single frames.
#[derive(Deserialize, Default)]
pub struct Holdout {
    always: Vec<Vec<f64>>,
    frames: Vec<(i64, Vec<Vec<f64>>)>,
    grow: usize,
}

#[derive(Deserialize)]
pub struct TrackJob {
    ffmpeg: String,
    width: usize,
    height: usize,
    tracker: Config,
    passes: Vec<Pass>,
    #[serde(default)]
    holdout: Option<Holdout>,
}

/// Runs being decoded ahead of a reversed pass.
const RUNS_AHEAD: usize = 3;
/// Bytes of prepared frames waiting for the chain.
const AHEAD_BYTES: usize = 384 << 20;

const NO_REFERENCE: &str = "NO_REFERENCE";
fn no_reference(first: i64) -> Failure {
    fail(
        NO_REFERENCE,
        format!("The reference frame {first} is beyond the end of the media"),
    )
}

/// Sends the frames of a pass in order.
fn read_pass(
    ffmpeg: &str,
    pass: &Pass,
    bytes: usize,
    mut send: impl FnMut(i64, Vec<u8>) -> bool,
) -> Result<(), Failure> {
    if !pass.reverse {
        for (k, s) in pass.spans.iter().enumerate() {
            let mut f = Frames::open(ffmpeg, &s.args, bytes)?;
            let mut n = s.first;
            while let Some(px) = f.next()? {
                if !send(n, px) {
                    return Ok(());
                }
                n += 1;
            }
            if k == 0 && n == s.first {
                return Err(no_reference(s.first));
            }
        }
        return Ok(());
    }
    std::thread::scope(|scope| {
        let mut ahead = VecDeque::new();
        let mut todo = pass.spans.iter();
        let mut first = true;
        loop {
            while ahead.len() < RUNS_AHEAD
                && let Some(s) = todo.next()
            {
                ahead.push_back((s, scope.spawn(move || read_span(ffmpeg, s, bytes))));
            }
            let Some((s, run)) = ahead.pop_front() else {
                return Ok(());
            };
            let frames = run
                .join()
                .map_err(|_| fail("TRACK_FAILED", "A decoder thread failed"))??;
            if first && frames.len() < s.count {
                return Err(no_reference(s.first + s.count as i64 - 1));
            }
            first = false;
            for (i, px) in frames.into_iter().enumerate().rev() {
                if !send(s.first + i as i64, px) {
                    return Ok(());
                }
            }
        }
    })
}

/// Runs `prepare` on the pool for every frame of a pass and `step` on them in order.
fn chain<P: Send + 'static>(
    ffmpeg: &str,
    pass: &Pass,
    bytes: usize,
    prepare: impl Fn(i64, Vec<u8>) -> P + Send + Sync + Clone + 'static,
    mut step: impl FnMut(i64, P) -> Result<(), String>,
) -> Result<(), Failure> {
    let depth = (AHEAD_BYTES / (bytes * 4)).clamp(4, 2 * rayon::current_num_threads().max(4));
    std::thread::scope(|scope| {
        let (tx, rx): (SyncSender<(i64, Receiver<P>)>, _) = sync_channel(depth);
        let reader = scope.spawn(move || {
            read_pass(ffmpeg, pass, bytes, |n, px| {
                let (done, wait) = sync_channel(1);
                let prepare = prepare.clone();
                rayon::spawn(move || {
                    let _ = done.send(prepare(n, px));
                });
                tx.send((n, wait)).is_ok()
            })
        });
        let mut result = Ok(());
        for (n, wait) in &rx {
            result = match wait.recv() {
                Ok(p) => step(n, p).map_err(|m| fail("TRACK_FAILED", m)),
                Err(_) => Err(fail("TRACK_FAILED", "A frame could not be prepared")),
            };
            if result.is_err() {
                break;
            }
        }
        drop(rx);
        let read = reader
            .join()
            .unwrap_or_else(|_| Err(fail("TRACK_FAILED", "The decoder thread failed")));
        result.and(read)
    })
}

/// `chain` over one span, which may turn out to have no frames.
pub fn stream<P: Send + 'static>(
    ffmpeg: &str,
    span: &Span,
    bytes: usize,
    prepare: impl Fn(Vec<u8>) -> P + Send + Sync + Clone + 'static,
    mut step: impl FnMut(P),
) -> Result<(), Failure> {
    let pass = Pass {
        spans: vec![span.clone()],
        reverse: false,
    };
    let step = |_, p| {
        step(p);
        Ok(())
    };
    chain(ffmpeg, &pass, bytes, move |_, px| prepare(px), step).or_else(|e| {
        if e.code == NO_REFERENCE {
            Ok(())
        } else {
            Err(e)
        }
    })
}

fn run_pass(job: &TrackJob, pass: &Pass, team: &Team, out: &Lines) -> Result<(), Failure> {
    let (w, h) = (job.width, job.height);
    let bytes = w * h;
    let emit = |n: i64, r: Tracked| out.send(frame_line(n, &r));
    let mut first = true;
    let mut is_first = move || std::mem::replace(&mut first, false);
    // Trackers that follow each frame from the one before keep its pyramid.
    let pyramids = |win: usize, levels: usize| {
        move |_: i64, px: Vec<u8>| lk_pyramid(Img::from_packed(&px, w, h), win, levels)
    };
    match &job.tracker {
        Config::Planar(c) => {
            let held: Option<(Vec<Vec<f64>>, HashMap<i64, Vec<Vec<f64>>>, usize)> = job
                .holdout
                .as_ref()
                .map(|h| (h.always.clone(), h.frames.iter().cloned().collect(), h.grow));
            let held = Arc::new(held);
            let dense = c.dense;
            let prepare = move |n: i64, px: Vec<u8>| {
                let hold = held.as_ref().as_ref().and_then(|(always, frames, grow)| {
                    let mut polygons = always.clone();
                    polygons.extend(frames.get(&n).into_iter().flatten().cloned());
                    rasterize_holdout(&polygons, w, h, *grow).map(|on| Hold { w, h, on })
                });
                Arc::new(Frame::new(Img::from_packed(&px, w, h), dense, hold))
            };
            let mut t = PlanarTracker::new(c.clone());
            chain(&job.ffmpeg, pass, bytes, prepare, |n, f| {
                let r = if is_first() {
                    t.reference(team, f)?
                } else {
                    t.track(team, f)
                };
                emit(n, r);
                Ok(())
            })
        }
        Config::Point(c) => {
            let mut t = PointTracker::new(c.clone())?;
            chain(
                &job.ffmpeg,
                pass,
                bytes,
                move |_, px| Img::from_packed(&px, w, h),
                |n, im| {
                    let r = if is_first() {
                        t.reference(&im)?
                    } else {
                        t.track(team, &im)
                    };
                    emit(n, r);
                    Ok(())
                },
            )
        }
        Config::Mask(c) => {
            let mut t = MaskTracker::new(c.clone());
            let mut prev = None;
            chain(
                &job.ffmpeg,
                pass,
                bytes,
                pyramids(c.win_size, c.max_level),
                |n, cur| {
                    emit(n, t.step(team, prev.as_deref(), &cur));
                    prev = Some(cur);
                    Ok(())
                },
            )
        }
        Config::Warp(c) => {
            let mut t = WarpTracker::new(c.clone());
            let mut prev: Option<Vec<Img>> = None;
            chain(
                &job.ffmpeg,
                pass,
                bytes,
                pyramids(c.win_size, c.max_level),
                |n, cur| {
                    let f = t.step(team, prev.as_deref(), &cur);
                    out.compute(move || frame_line(n, &f.fit()));
                    prev = Some(cur);
                    Ok(())
                },
            )
        }
    }
}

pub fn run(job: &TrackJob, threads: usize, out: &Lines) -> Result<(), Failure> {
    if job.width == 0 || job.height == 0 || job.width.saturating_mul(job.height) > 1 << 28 {
        return Err(fail("VALIDATION_FAILED", "Invalid tracking size"));
    }
    // The chain's sections are short: more threads than this only add traffic between them.
    let size = (threads / job.passes.len().max(1)).clamp(1, 12);
    std::thread::scope(|scope| {
        let passes: Vec<_> = job
            .passes
            .iter()
            .map(|p| scope.spawn(move || run_pass(job, p, &Team::new(size), out)))
            .collect();
        passes.into_iter().try_for_each(|p| {
            p.join()
                .unwrap_or_else(|_| Err(fail("TRACK_FAILED", "A tracking thread failed")))
        })
    })
}
