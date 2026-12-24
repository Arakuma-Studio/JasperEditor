//! The clips' audio. A source several clips cut from is decoded once: the spans they use, joined where they are close,
//! in pieces of at most `PIECE` seconds decoded side by side, each `PREROLL` early so that its first kept sample is
//! the one a decode from the file's start gives (codec overlap, MP3's bit reservoir, the resampler's memory).
use crate::job::{Audio, Job};
use crate::pipe;
use jasper_audio_dsp::par;
use std::collections::BTreeMap;

const PIECE: i64 = 60;
/// Spans of one source closer than this (seconds) are decoded together.
const JOIN: i64 = 4;
/// Samples per 1/100 s are whole at every common rate, so pieces start on a sample of both rates.
const PREROLL: i64 = 1;

struct Piece {
    src: usize,
    from: i64,
    to: i64,
}

pub struct Decoded {
    /// One source piece or clip: first sample at the mix rate, interleaved samples.
    pieces: Vec<(i64, Vec<f32>)>,
    /// Per clip: channels and where its samples are.
    pub clips: Vec<ClipAudio>,
    pub processes: usize,
}

pub struct ClipAudio {
    channels: usize,
    map: Vec<usize>,
    /// Sample of the source at the clip's first sample (minus its lead).
    at: i64,
    min: i64,
    pieces: std::ops::Range<usize>,
}

impl Decoded {
    /// Adds nothing: writes samples `[from, from + n)` of clip `c` into `out[channel]`, silence where there is none.
    pub fn read(&self, c: usize, from: i64, out: &mut [Vec<f64>], n: usize) -> usize {
        let a = &self.clips[c];
        let width = if a.map.is_empty() {
            a.channels
        } else {
            a.map.len()
        };
        for ch in out.iter_mut().take(width) {
            ch.clear();
            ch.resize(n, 0.0);
        }
        let want = a.at + from;
        for (p0, d) in &self.pieces[a.pieces.clone()] {
            let p1 = p0 + (d.len() / a.channels) as i64;
            let lo = want.max(*p0).max(a.min);
            let hi = (want + n as i64).min(p1);
            if hi <= lo {
                continue;
            }
            let s = &d[(lo - p0) as usize * a.channels..(hi - p0) as usize * a.channels];
            let o = (lo - want) as usize;
            for (w, ch) in out.iter_mut().enumerate().take(width) {
                let k = if a.map.is_empty() {
                    w
                } else {
                    a.map[w].min(a.channels - 1)
                };
                for (y, x) in ch[o..].iter_mut().zip(s.chunks_exact(a.channels)) {
                    *y = x[k] as f64;
                }
            }
        }
        width
    }
}

pub fn decode(job: &Job) -> Result<Decoded, String> {
    let sr = job.sample_rate as i64;
    let mut sources: Vec<(String, u32, u32, usize)> = Vec::new();
    let mut index = BTreeMap::new();
    let mut spans: Vec<Vec<(i64, i64)>> = Vec::new();
    let end = job.start + job.length as i64;
    for c in &job.clips {
        if let Audio::Source {
            path,
            stream,
            rate,
            channels,
            at,
            lead,
            ..
        } = &c.audio
        {
            let i = *index.entry((path.clone(), *stream)).or_insert_with(|| {
                sources.push((path.clone(), *stream, *rate, *channels));
                spans.push(Vec::new());
                sources.len() - 1
            });
            let skip = (job.start - c.s0).max(0);
            let len = (c.s1.min(end) - c.s0).max(0);
            let a = at - *lead as i64;
            spans[i].push(((a + skip).max(0), (a + len).max(0)));
        }
    }
    let mut pieces: Vec<Piece> = Vec::new();
    let mut of = vec![0..0; sources.len()];
    for (i, s) in spans.iter_mut().enumerate() {
        s.sort_unstable();
        let first = pieces.len();
        let mut cur: Option<(i64, i64)> = None;
        let mut runs = Vec::new();
        for &(a, b) in s.iter() {
            match &mut cur {
                Some(c) if a <= c.1 + JOIN * sr => c.1 = c.1.max(b),
                _ => {
                    runs.extend(cur);
                    cur = Some((a, b));
                }
            }
        }
        runs.extend(cur);
        for (a, b) in runs {
            let mut a = a / sr * sr;
            while a < b {
                let e = (a + PIECE * sr).min(b);
                pieces.push(Piece {
                    src: i,
                    from: a,
                    to: e,
                });
                a = e;
            }
        }
        of[i] = first..pieces.len();
    }
    enum Work<'a> {
        Piece(&'a Piece),
        Clip(usize),
    }
    let mut work: Vec<Work> = pieces.iter().map(Work::Piece).collect();
    work.extend(
        (0..job.clips.len())
            .filter(|i| !matches!(job.clips[*i].audio, Audio::Source { .. }))
            .map(Work::Clip),
    );
    let done = par::map(work.len(), |w| -> Result<(i64, Vec<f32>), String> {
        match &work[w] {
            Work::Piece(p) => {
                let (path, stream, rate, ch) = &sources[p.src];
                let first = (p.from - PREROLL * sr).max(0);
                let resample = if job.soxr {
                    "resampler=soxr:precision=28:cheby=1"
                } else {
                    "filter_size=64:phase_shift=12:cutoff=0.97"
                };
                let mut a = pipe::args(&["-discard:v", "all", "-ss"]);
                a.push((first / sr).to_string());
                a.push("-t".into());
                a.push(format!("{:.6}", (p.to - first) as f64 / sr as f64 + 0.25));
                a.extend(pipe::args(&["-i", path, "-map", &format!("0:{stream}")]));
                if *rate as i64 != sr {
                    a.extend(pipe::args(&["-af", &format!("aresample={sr}:{resample}")]));
                }
                a.extend(pipe::args(&[
                    "-f",
                    "f32le",
                    "-ac",
                    &ch.to_string(),
                    "pipe:1",
                ]));
                let mut v = pipe::f32s(pipe::run(
                    &job.ffmpeg,
                    &a,
                    None,
                    ((p.to - first + sr) as usize) * ch * 4,
                )?);
                v.truncate((p.to - first) as usize * ch);
                v.drain(..(((p.from - first) as usize) * ch).min(v.len()));
                Ok((p.from, v))
            }
            Work::Clip(i) => match &job.clips[*i].audio {
                Audio::Args { args, .. } => {
                    Ok((0, pipe::f32s(pipe::run(&job.ffmpeg, args, None, 0)?)))
                }
                Audio::Stem { path, .. } => Ok((
                    0,
                    pipe::f32s(std::fs::read(path).map_err(|e| format!("{path}: {e}"))?),
                )),
                Audio::Source { .. } => unreachable!(),
            },
        }
    });
    let processes = pieces.len()
        + job
            .clips
            .iter()
            .filter(|c| matches!(c.audio, Audio::Args { .. }))
            .count();
    let done = done.into_iter().collect::<Result<Vec<_>, _>>()?;
    let mut own = pieces.len();
    let clips = job
        .clips
        .iter()
        .map(|c| {
            let skip = (job.start - c.s0).max(0);
            match &c.audio {
                Audio::Source {
                    path,
                    stream,
                    channels,
                    at,
                    lead,
                    map,
                    ..
                } => ClipAudio {
                    channels: *channels,
                    map: map.clone(),
                    at: at - *lead as i64,
                    min: *at,
                    pieces: of[index[&(path.clone(), *stream)]].clone(),
                },
                Audio::Args { channels, .. } | Audio::Stem { channels, .. } => {
                    own += 1;
                    ClipAudio {
                        channels: *channels,
                        map: Vec::new(),
                        at: -skip,
                        min: 0,
                        pieces: own - 1..own,
                    }
                }
            }
        })
        .collect();
    Ok(Decoded {
        pieces: done,
        clips,
        processes,
    })
}
