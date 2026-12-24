//! What a stretch of the programme is made of (`Section`), with every place and time counted from the stretch itself.
//! The mixer reads nothing else, so a section's name is the name of its samples: a stretch that an edit only moved, or
//! a clip that a cut only split, keeps the name and the samples it had.
//!
//! The programme is worked on in blocks (`Plan::grid`) whose edges go with the material, too: the grid starts again at
//! some of the clip starts and at fixed places of the sources, chosen by what plays there and around them alone.
use crate::files::Reads;
use crate::job::{Clip, Fade, Job, Lane, Part, Strip};
use crate::pack::hash;
use jasper_audio_dsp::limiter::BLOCK;
use serde::Serialize;
use std::borrow::Cow;
use std::collections::VecDeque;

pub const FLICKS_PER_SECOND: f64 = 705_600_000.0;
/// Shortest block: longer than what the limiter reads of the block before.
const MIN_BLOCK: usize = BLOCK / 8;
/// Shortest distance of two starts of the grid.
const APART: usize = 2 * BLOCK;
/// Samples of a source between two places where the grid may start again.
const MARK: i64 = 8 * BLOCK as i64;
/// Places looked at, at most.
const MAX_MARKS: usize = 1 << 20;

/// A clip of the programme: its part, its place there and the samples of the programme it covers.
pub struct Placed {
    pub part: usize,
    pub clip: usize,
    pub a: i64,
    pub z: i64,
}

pub struct Plan {
    /// Every clip of every part, in the order of the job.
    pub clips: Vec<Placed>,
    /// First sample of the programme of every part, and the end.
    parts: Vec<i64>,
    /// Names of the strips of the parts, where nothing of them moves.
    strips: Vec<Option<u128>>,
    /// Flicks per sample.
    fps: f64,
    /// Samples per frame.
    pub spf: f64,
}

/// The stretch `[at, at + n)` of a block that lies in one part.
#[derive(Serialize)]
pub struct Section<'a> {
    pub at: usize,
    pub n: usize,
    /// (their name follows)
    #[serde(skip)]
    pub strips: Cow<'a, [Strip]>,
    named: u128,
    pub clips: Vec<View<'a>>,
    /// The join fades it plays: samples since the fade in began or until the fade out ends, and their length.
    pub rises: Option<(usize, usize)>,
    pub falls: Option<(usize, usize)>,
}

/// What a clip plays in a section.
#[derive(Serialize)]
pub struct View<'a> {
    pub strip: usize,
    /// Samples `[at, at + n)` of the section.
    pub at: usize,
    pub n: usize,
    pub audio: Reads<'a>,
    pub constant_power: bool,
    /// The level (dB), with everything of it that stands still.
    pub db: f64,
    pub volume: Option<Moving>,
    pub pan: f64,
    pub panning: Option<Moving>,
    /// Levels of nested sequences: the frame each ends before, and dB.
    pub nest: Vec<(f64, f64)>,
    pub fades: Vec<Fade>,
    /// Where the first sample lies in its frame; the frames of `nest` and `fades` count from that frame.
    pub phase: f64,
}

/// A keyframed value over the samples of a view.
#[derive(Serialize)]
pub struct Moving {
    lane: Lane,
    step: f64,
    /// Bounds of the clip's content, where the view reaches them.
    low: Option<f64>,
    high: Option<f64>,
}

impl Moving {
    pub fn at(&self, i: usize) -> f64 {
        let t = i as f64 * self.step;
        let t = self.low.map_or(t, |v| t.max(v));
        self.lane.at(self.high.map_or(t, |v| t.min(v)))
    }
}

/// The nearest multiple of `1 / unit`: what rounding left of a whole number goes.
fn snap(v: f64, unit: f64) -> f64 {
    let y = (v * unit).round() / unit;
    if y.is_finite() { y } else { 0.0 }
}

/// How far a fade is at frame `f`: 0 to 1.
pub fn fade_position(f: &Fade, frame: f64) -> f64 {
    if f.frames > 0.0 {
        ((frame - f.start) / f.frames).clamp(0.0, 1.0)
    } else {
        1.0
    }
}

impl Strip {
    fn lanes(&mut self) -> impl Iterator<Item = &mut Lane> {
        let p = &mut self.pan51;
        [
            &mut self.volume_db,
            &mut self.mute,
            &mut self.pan,
            &mut p.x,
            &mut p.y,
            &mut p.center,
            &mut p.lfe,
        ]
        .into_iter()
        .chain(self.sends.iter_mut().map(|s| &mut s.level_db))
    }
}

fn name(strips: &[Strip]) -> u128 {
    hash(serde_json::to_vec(strips).unwrap_or_default())
}

impl Plan {
    pub fn new(job: &Job) -> Plan {
        let mut parts = vec![0i64];
        let mut clips = Vec::new();
        for (part, p) in job.parts.iter().enumerate() {
            let at = parts[part];
            let end = at + p.length as i64;
            clips.extend(p.clips.iter().enumerate().map(|(clip, c)| {
                let place = |s: i64| (at + (s - p.start)).clamp(at, end);
                let (a, z) = (place(c.s0), place(c.s1));
                Placed { part, clip, a, z }
            }));
            parts.push(end);
        }
        let still = |s: &Strip| s.clone().lanes().all(|l| l.is_constant());
        let named = |p: &Part| p.strips.iter().all(still).then(|| name(&p.strips));
        Plan {
            clips,
            parts,
            strips: job.parts.iter().map(named).collect(),
            fps: FLICKS_PER_SECOND / job.sample_rate as f64,
            spf: job.samples_per_frame(),
        }
    }

    fn clip<'a>(&self, job: &'a Job, i: usize) -> (&'a Part, &'a Clip) {
        let p = &job.parts[self.clips[i].part];
        (p, &p.clips[self.clips[i].clip])
    }

    /// The span of clip `i` that the samples `[from, to)` of the programme play: its first sample and the number.
    pub fn span(&self, job: &Job, i: usize, from: i64, to: i64) -> Option<(i64, i64)> {
        let c = &self.clips[i];
        let (a, z) = (from.max(c.a), to.min(c.z));
        let (part, clip) = self.clip(job, i);
        let at = a - self.parts[c.part] + part.start - clip.s0;
        (a < z).then_some((at, z - a))
    }

    /// The sections of the samples `[from, from + n)`, of the clips `clips` (in the job's order).
    pub fn sections<'a>(
        &self,
        job: &'a Job,
        from: usize,
        n: usize,
        clips: &[u32],
    ) -> Vec<Section<'a>> {
        let (from, to) = (from as i64, (from + n) as i64);
        let first = self.parts.partition_point(|p| *p <= from).max(1) - 1;
        let mut out = Vec::new();
        for (i, p) in job.parts.iter().enumerate().skip(first) {
            let (start, end) = (self.parts[i], self.parts[i + 1]);
            let (a, z) = (from.max(start), to.min(end));
            if start >= to {
                break;
            }
            if a >= z {
                continue;
            }
            let n = (z - a) as usize;
            let mine = clips.iter().filter(|c| self.clips[**c as usize].part == i);
            let views = mine.filter_map(|c| self.view(job, *c as usize, a, z));
            let (strips, named) = match self.strips[i] {
                Some(named) => (Cow::Borrowed(&p.strips[..]), named),
                None => {
                    let t = (p.start + (a - start)) as f64 * self.fps;
                    let mut strips = p.strips.clone();
                    for l in strips.iter_mut().flat_map(|s| s.lanes()) {
                        *l = l.cut(t, t, t + n as f64 * self.fps);
                    }
                    let named = name(&strips);
                    (Cow::Owned(strips), named)
                }
            };
            let fade = (job.join_fade as i64).min((end - start) / 2);
            let rises = i > 0 && a < start + fade;
            let falls = i + 1 < job.parts.len() && z > end - fade;
            out.push(Section {
                at: (a - from) as usize,
                n,
                strips,
                named,
                clips: views.collect(),
                rises: rises.then_some(((a - start) as usize, fade as usize)),
                falls: falls.then_some(((end - a) as usize, fade as usize)),
            });
        }
        out
    }

    /// What clip `i` plays in the samples `[from, to)` of its part.
    fn view<'a>(&self, job: &'a Job, i: usize, from: i64, to: i64) -> Option<View<'a>> {
        let (at, n) = self.span(job, i, from, to)?;
        let (_, c) = self.clip(job, i);
        let audio = c.audio.reads(&job.files, at, n);
        if audio.is_silent() {
            return None;
        }
        // the frame under the first sample, and where in it the sample lies
        let per = job.sample_rate as i128 * job.fps[1] as i128;
        let samples = (c.s0 + at) as i128 * job.fps[0] as i128;
        let frame = samples.div_euclid(per) as f64;
        let phase = samples.rem_euclid(per) as f64 / per as f64;
        let last = phase + (n - 1) as f64 / self.spf;

        let moving = |l: &Lane| {
            let rate = c.flicks_per_frame.abs();
            let local = (frame - c.start) + phase;
            let whole = c.duration - 1e-9;
            let (t, step, bounds) = if c.flicks_per_frame < 0.0 {
                let end = c.duration - 1.0;
                let bounds = [end - whole, end];
                (c.source_in + (end - local) * rate, -rate, bounds)
            } else {
                (c.source_in + local * rate, rate, [0.0, whole])
            };
            let (t, step) = (snap(t, 1024.0), snap(step / self.spf, 1048576.0));
            let end = t + (n - 1) as f64 * step;
            let (low, high) = (t.min(end), t.max(end));
            let [a, z] = bounds.map(|v| c.source_in + v * rate);
            Moving {
                lane: l.cut(t, low.max(a), high.min(z)),
                step,
                low: (low < a).then_some(a - t),
                high: (high > z).then_some(z - t),
            }
        };
        let still = |l: &Lane| match l.is_constant() {
            true => (l.value, None),
            false => {
                let m = moving(l);
                match m.lane.is_constant() {
                    true => (m.lane.value, None),
                    false => (0.0, Some(m)),
                }
            }
        };
        let (volume_db, volume) = still(&c.volume_db);
        let (pan, panning) = still(&c.pan);
        // the levels of the nested sequences from the first frame to the last (the last run goes on)
        let run = |f: f64| {
            let f = (f + 1e-6).floor() + frame;
            let i = c.nest.partition_point(|r| r[1] <= f);
            i.min(c.nest.len().saturating_sub(1))
        };
        let mut nest: Vec<(f64, f64)> = Vec::new();
        if !c.nest.is_empty() {
            let runs = &c.nest[run(phase)..=run(last).max(run(phase))];
            nest.extend(runs.iter().map(|r| (r[1] - frame, r[2])));
        }
        let mut db = c.gain_db + volume_db;
        if let [(_, level)] = nest[..] {
            db += level;
            nest.clear();
        }
        let moved = |f: &Fade| Fade {
            start: f.start - frame,
            ..f.clone()
        };
        // (a fade that is over, or not there yet, plays nothing)
        let plays = |f: &Fade| match f.rises {
            true => fade_position(f, phase) < 1.0,
            false => fade_position(f, last) > 0.0,
        };
        let fades: Vec<Fade> = c.fades.iter().map(moved).filter(plays).collect();
        Some(View {
            strip: c.strip,
            at: (self.clips[i].a.max(from) - from) as usize,
            n: n as usize,
            audio,
            constant_power: c.constant_power,
            db,
            volume,
            pan,
            panning,
            phase: if nest.is_empty() && fades.is_empty() {
                0.0
            } else {
                phase
            },
            nest,
            fades,
        })
    }

    /// The edges of the blocks of a programme of `len` samples and `pad` samples of silence, and those of them (0 first)
    /// that go with the material (`APART` or more apart).
    pub fn grid(&self, job: &Job, len: usize, pad: usize) -> (Vec<usize>, Vec<usize>) {
        let mut starts = vec![0];
        let ends = MIN_BLOCK..len.saturating_sub(MIN_BLOCK).max(MIN_BLOCK);
        starts.extend(self.anchors(job).into_iter().filter(|a| ends.contains(a)));
        let mut edges = Vec::new();
        for (i, a) in starts.iter().enumerate() {
            let end = starts.get(i + 1).copied().unwrap_or(len + pad);
            edges.extend((*a..end).step_by(BLOCK));
            if edges.len() > 1 && end - edges[edges.len() - 1] < MIN_BLOCK && end - a > BLOCK {
                edges.pop(); // (the end goes with the block before)
            }
        }
        edges.push(len + pad);
        (edges, starts)
    }

    /// The places whose number, a hash of what the clip there reads, is the largest for `APART` samples either side.
    fn anchors(&self, job: &Job) -> Vec<usize> {
        let mut marks: Vec<(usize, u128)> = Vec::new();
        for i in 0..self.clips.len() {
            let c = &self.clips[i];
            let Some((at, n)) = self.span(job, i, c.a, c.z) else {
                continue;
            };
            let audio = &self.clip(job, i).1.audio;
            let place = |k: i64| {
                let file = audio.files(at + k, 1);
                let p = (audio.from + at + k).rem_euclid(audio.per as i64);
                let f = job.files.get(file.start).filter(|_| !file.is_empty())?;
                Some(((c.a + k) as usize, hash((&f.path, p))))
            };
            let next = (-(audio.from + at)).rem_euclid(MARK);
            let places = std::iter::once(0).chain((next..n).step_by(MARK as usize));
            let room = MAX_MARKS - marks.len();
            marks.extend(places.take(room).filter_map(place));
        }
        marks.sort_unstable();
        // (several clips that start together are one place)
        let mut at: Vec<(usize, u128)> = Vec::new();
        for m in marks {
            match at.last_mut() {
                Some(l) if l.0 == m.0 => *l = m,
                _ => at.push(m),
            }
        }
        // sliding maximum
        let mut out = Vec::new();
        let mut window: VecDeque<usize> = VecDeque::new();
        let mut next = 0;
        for (i, m) in at.iter().enumerate() {
            while next < at.len() && at[next].0 <= m.0.saturating_add(APART) {
                while window.back().is_some_and(|w| at[*w].1 < at[next].1) {
                    window.pop_back();
                }
                window.push_back(next);
                next += 1;
            }
            while window.front().is_some_and(|w| at[*w].0 + APART < m.0) {
                window.pop_front();
            }
            if window.front() == Some(&i) {
                out.push(m.0);
            }
        }
        out
    }
}
