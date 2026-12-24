//! AAC in parallel. ffmpeg's encoder runs on one core; AAC-LC frames depend on their neighbours only through the
//! window overlap (and the encoder's slowly moving rate and psychoacoustic state), so the programme is encoded in
//! pieces, each started `PRE` frames early to settle that state, and the pieces are cut and joined between two
//! frames.
//!
//! Why a join is exact. A decoded block is the overlap of two frames: the second half of the one before, the first half
//! of its own. Every block but the one at the join takes both from one encode, so it is the block that encode alone
//! gives. At the join the halves come from two encodes of the same samples; their aliasing cancels when both used the
//! same window there, that is when both encodes gave the frame before the join the same window sequence and shape
//! (the first half of a frame's window follows from the frame before it). Pieces are only joined at such a frame; where
//! two pieces have none, they are encoded again as one. `joins_are_exact` checks it on the decoded samples.
//!
//! The pieces go with the material (`Programme::anchors`), so the bytes do not depend on the machine's core count, and a
//! piece is named by what it encodes. What an edit moves by a number of samples that is no multiple of 1024 would fall
//! into other frames: the stream then starts with up to 1023 samples of silence more, cut by the file's edit list, so
//! that most of the programme lies in its frames as it did before (`phase`).
use crate::pack::{bytes, hash, numbers};
use crate::proc::{self, Ffmpeg};
use crate::programme::{Programme, Stream};
use jasper_audio_dsp::measure::{
    Stretch, Units, history, hops, hops_over, join as join_stretches, stretch,
};
use jasper_audio_dsp::oversample::{Bank, TAPS, true_peak_factor};
use jasper_audio_dsp::{loudness::Summary, par};
use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

pub const FRAME: usize = 1024;
/// Frames per piece, more or less (4 s at 48 kHz): an edit encodes again the pieces it touches.
const PIECE: usize = 188;
const PRE: usize = 24;
/// Frames a piece runs past its end: room to pick a join.
const POST: usize = 8;

/// Raw AAC frames (no ADTS headers) in order: frame `i` ends at sample `i * 1024 - phase` (frame 0 is priming).
pub struct Encoded {
    phase: usize,
    /// The frames of every piece.
    ranges: Vec<Range<usize>>,
    pieces: Vec<Arc<Vec<u8>>>,
    /// Piece and bytes of every frame.
    frames: Vec<(usize, Range<usize>)>,
    header: [u8; 7],
    /// Frame index of every join.
    pub joins: Vec<usize>,
    /// Pieces encoded again as one with the piece before.
    pub merged: usize,
}

impl Encoded {
    fn frame(&self, i: usize) -> &[u8] {
        let (p, r) = &self.frames[i];
        &self.pieces[*p][r.clone()]
    }
}

/// A measured stretch: its first sample, its energies and peaks, its hops over a level.
type Measured = (u64, Stretch, Vec<(u64, f64)>);

/// What the decoded audio measures.
pub struct Decoded {
    pub loudness: Summary,
    /// 10 ms hops whose true peak passes the asked level, and the peak (linear).
    pub hops: Vec<(u64, f64)>,
    pub samples: u64,
}

/// Window sequence and shape of a raw data block that starts with a channel pair or a single channel; None when both
/// channels cannot be told without decoding the spectrum.
fn windows(f: &[u8]) -> Option<u8> {
    let bits = |i: usize, n: usize| {
        (i..i + n).try_fold(0u8, |v, k| {
            f.get(k / 8).map(|b| v << 1 | (b >> (7 - k % 8)) & 1)
        })
    };
    match bits(0, 3)? {
        // element id 3, tag 4, global gain 8, reserved 1, sequence 2, shape 1
        0 => bits(16, 3),
        // element id 3, tag 4, common window 1, reserved 1, sequence 2, shape 1
        1 if bits(7, 1)? == 1 => bits(9, 3),
        _ => None,
    }
}

/// The frames of an ADTS stream, without their headers.
fn split_adts(b: &[u8]) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(h) = b.get(i..i + 7) {
        let len = (h[3] as usize & 3) << 11 | (h[4] as usize) << 3 | (h[5] as usize) >> 5;
        if h[0] != 0xff || h[1] & 0xf0 != 0xf0 || len < 7 || i + len > b.len() {
            break;
        }
        out.push(i + 7..i + len);
        i += len;
    }
    out
}

/// Where the samples before frame `i` end: a frame covers the 2048 before its own end.
fn end_of(i: usize, phase: usize) -> i64 {
    (i * FRAME) as i64 - phase as i64
}

/// Phases remembered for what starts at an anchor.
const PHASES: usize = 8;

/// The phase in which the most of the programme was encoded before (0 when none of it was), and remembers it: what
/// starts at an anchor is kept with the places in a frame it had, the last first.
fn phase_of(p: &Programme, s: &Stream, codec: &[String]) -> usize {
    let list: Vec<(usize, u128, Vec<f64>)> = p
        .anchors
        .iter()
        .map(|x| {
            let key = hash(("phase", codec, s.names(*x, x + 1)));
            let had = p.pack.get(key).map_or(Vec::new(), |v| numbers(&v));
            (*x, key, had)
        })
        .collect();
    let mut votes: HashMap<usize, usize> = HashMap::new();
    for (i, (x, _, had)) in list.iter().enumerate() {
        let end = list.get(i + 1).map_or(p.len(), |n| n.0);
        for was in had {
            let phase = (*was as usize % FRAME + FRAME - x % FRAME) % FRAME;
            *votes.entry(phase).or_default() += end - x;
        }
    }
    let best = votes
        .into_iter()
        .max_by_key(|(phase, n)| (*n, FRAME - phase));
    let phase = best.map_or(0, |b| b.0);
    for (x, key, mut had) in list {
        let now = ((x + phase) % FRAME) as f64;
        if had.first() != Some(&now) {
            had.retain(|v| *v != now);
            had.insert(0, now);
            had.truncate(PHASES);
            p.pack.put(key, bytes(&had));
        }
    }
    phase
}

/// The pieces of `total` frames: they start again at every anchor.
fn pieces(p: &Programme, phase: usize, total: usize) -> Vec<Range<usize>> {
    let at = |x: &usize| {
        if *x == 0 {
            0
        } else {
            (x + phase).div_ceil(FRAME).min(total)
        }
    };
    let mut starts: Vec<usize> = p.anchors.iter().map(at).chain([total]).collect();
    starts.dedup();
    let cut = |w: &[usize]| {
        let (a, n) = (w[0], w[1] - w[0]);
        let k = ((n + PIECE / 2) / PIECE).max(1);
        (0..k).map(move |i| a + n * i / k..a + n * (i + 1) / k)
    };
    starts.windows(2).flat_map(cut).collect()
}

/// Encodes `s` with the encoder arguments `codec` (`-c:a aac -b:a …`).
pub fn encode(p: &Programme, s: &Stream, codec: &[String]) -> Result<Encoded, String> {
    let (sr, ch, n) = (p.job.sample_rate, p.job.channels(), p.len());
    if n == 0 || sr > 48_000 || ch > 2 {
        return Err("aac: only mono or stereo up to 48 kHz".into());
    }
    let phase = phase_of(p, s, codec);
    let total = (n + phase).div_ceil(FRAME) + 1; // with the priming frame
    let layout = if ch == 1 { "mono" } else { "stereo" };
    let encode = |r: &Range<usize>| -> Result<Arc<Vec<u8>>, String> {
        let from = end_of(r.start.saturating_sub(PRE), phase);
        let end = end_of(r.end + POST, phase).min(n as i64) as usize;
        let (silence, from) = ((-from).max(0) as usize, from.max(0) as usize);
        let from = from.min(end);
        let key = hash(("aac", codec, sr, ch, silence, s.names(from, end)));
        if let Some(b) = p.pack.get(key) {
            return Ok(b);
        }
        let input = {
            let x = p.read(s, from, end)?;
            let x: Vec<&[f32]> = x.iter().map(|c| &c[..]).collect();
            let mut b = vec![0u8; silence * ch * 4];
            b.extend(proc::interleaved(&x));
            b
        };
        let mut args = proc::args(&[
            "-f",
            "f32le",
            "-ar",
            &sr.to_string(),
            "-ac",
            &ch.to_string(),
        ]);
        args.extend(proc::args(&["-i", "pipe:0", "-af"]));
        args.push(format!("aformat=sample_fmts=fltp:channel_layouts={layout}"));
        args.extend_from_slice(codec);
        args.extend(proc::args(&["-threads", "1", "-f", "adts", "pipe:1"]));
        let b = p.ff.collect(&args, Some(&input))?;
        p.pack.put(key, b.clone());
        Ok(Arc::new(b))
    };
    let mut ranges = pieces(p, phase, total);
    let count = ranges.len();
    loop {
        let pieces: Vec<Arc<Vec<u8>>> =
            par::map_n(ranges.len(), par::processes(), |i| encode(&ranges[i]))
                .into_iter()
                .collect::<Result<_, _>>()?;
        match join(&ranges, pieces, total)? {
            Ok(e) => {
                return Ok(Encoded {
                    merged: count - ranges.len(),
                    phase,
                    ranges,
                    ..e
                });
            }
            Err(rough) => {
                // (from the last: the indices before stay)
                for i in rough.into_iter().rev() {
                    ranges[i - 1].end = ranges[i].end;
                    ranges.remove(i);
                }
            }
        }
    }
}

/// Joins the pieces, or names those (by index) that no exact join connects with the piece before.
fn join(
    ranges: &[Range<usize>],
    pieces: Vec<Arc<Vec<u8>>>,
    total: usize,
) -> Result<Result<Encoded, Vec<usize>>, String> {
    let mut frames: Vec<(usize, Range<usize>)> = Vec::with_capacity(total + POST);
    let (mut joins, mut rough) = (Vec::new(), Vec::new());
    for (p, r) in ranges.iter().enumerate() {
        let list = split_adts(&pieces[p]);
        if p == 0 {
            frames.extend(list.into_iter().map(|f| (p, f)));
            continue;
        }
        // `frames` runs POST frames past this piece's start
        let at = r.start;
        let first = at.saturating_sub(PRE);
        let agree = |i: &usize| {
            let mine = windows(&pieces[p][list.get(i.checked_sub(first + 1)?)?.clone()])?;
            let (q, left) = frames.get(i - 1)?;
            (*i < total && list.len() > i - first && windows(&pieces[*q][left.clone()])? == mine)
                .then_some(())
        };
        let found = (at..at + POST)
            .chain((at.saturating_sub(PRE / 2)..at).rev())
            .find(|i| agree(i).is_some());
        let Some(i) = found else {
            rough.push(p);
            // (the later joins are searched all the same: their left sides do not change)
            frames.truncate(at.min(frames.len()));
            frames.extend(list.into_iter().skip(at - first).map(|f| (p, f)));
            continue;
        };
        joins.push(i);
        frames.truncate(i);
        frames.extend(list.into_iter().skip(i - first).map(|f| (p, f)));
    }
    if !rough.is_empty() {
        return Ok(Err(rough));
    }
    if frames.len() < total {
        return Err(format!("aac: {} frames of {total}", frames.len()));
    }
    frames.truncate(total);
    let header = pieces.first().and_then(|b| b.first_chunk::<7>());
    let header = *header.ok_or("aac: nothing encoded")?;
    Ok(Ok(Encoded {
        pieces,
        frames,
        header,
        joins,
        merged: 0,
        phase: 0,
        ranges: Vec::new(),
    }))
}

fn adts(h: &[u8; 7], f: &[u8], out: &mut Vec<u8>) {
    let len = f.len() + 7;
    let mut h = *h;
    h[3] = h[3] & 0xfc | (len >> 11) as u8 & 3;
    h[4] = (len >> 3) as u8;
    h[5] = (len << 5) as u8 | h[5] & 0x1f;
    out.extend_from_slice(&h);
    out.extend_from_slice(f);
}

/// Decodes an ADTS stream: planar samples of all its frames but the first (its block overlaps a frame that is not there).
fn decode(ff: &Ffmpeg, stream: &[u8], ch: usize) -> Result<Vec<Vec<f32>>, String> {
    let ac = ch.to_string();
    let args = proc::args(&[
        "-f", "aac", "-i", "pipe:0", "-f", "f32le", "-ac", &ac, "pipe:1",
    ]);
    let mut x = proc::planar(&ff.collect(&args, Some(stream))?, ch);
    for c in &mut x {
        c.drain(..FRAME.min(c.len()));
    }
    Ok(x)
}

/// Decodes and measures the frames piece by piece, each from enough frames before it.
pub fn check(p: &Programme, e: &Encoded, over: f64) -> Result<Decoded, String> {
    let (sr, ch, n) = (p.sr(), p.job.channels(), p.len());
    let pre = history(sr).div_ceil(FRAME) + 2;
    let units = p.units;
    let parts = par::map_n(
        e.ranges.len(),
        par::processes(),
        |u| -> Result<Measured, String> {
            // (a frame decodes to the samples up to its end)
            let at = |i: usize| end_of(i, e.phase).clamp(0, n as i64) as usize;
            let from = at(e.ranges[u].start);
            let to = if u + 1 == e.ranges.len() {
                n
            } else {
                at(e.ranges[u].end)
            };
            let first = e.ranges[u].start.saturating_sub(pre); // its block is lost
            let mut b = Vec::new();
            for i in first..=((to + e.phase).div_ceil(FRAME)).min(e.frames.len() - 1) {
                adts(&e.header, e.frame(i), &mut b);
            }
            let start = at(first);
            let silence = (start as i64 - end_of(first, e.phase)) as usize;
            let place = (silence, from - start, to - start, to == n);
            let phases = (
                units.energy,
                from % units.energy,
                units.hop,
                from % units.hop,
            );
            let key = hash(("decoded", &b, sr as u32, ch, place, phases, over.to_bits()));
            if let Some(v) = p.pack.get(key).map(|v| numbers(&v)) {
                if let Some((s, hops)) = unpack(&v) {
                    return Ok((from as u64, s, hops));
                }
            }
            let mut x = decode(&p.ff, &b, ch)?;
            let tail = if to == n { TAPS } else { 0 };
            for c in &mut x {
                c.drain(..silence.min(c.len()));
                c.resize(to - start, 0.0);
                c.resize(to - start + tail, 0.0);
            }
            let s = stretch(sr, units, &p.bank, &x, from - start, tail, from as u64);
            for c in &mut x {
                c.truncate(to - start);
            }
            let hops = hops_over(units, &p.bank, &x, from - start, from as u64, over);
            p.pack.put(key, bytes(&pack(&s, &hops)));
            Ok((from as u64, s, hops))
        },
    );
    let parts = parts.into_iter().collect::<Result<Vec<_>, _>>()?;
    Ok(put_together(sr, units, &parts, n))
}

fn put_together(sr: f64, units: Units, parts: &[Measured], samples: usize) -> Decoded {
    Decoded {
        loudness: join_stretches(sr, units, parts.iter().map(|p| (p.0, &p.1))).0,
        hops: hops(sr, units, parts.iter().map(|p| (p.0, &p.2[..]))),
        samples: samples as u64,
    }
}

fn pack(s: &Stretch, hops: &[(u64, f64)]) -> Vec<f64> {
    let mut v = vec![s.true_peak, s.at as f64, s.sample_peak, hops.len() as f64];
    v.extend(hops.iter().flat_map(|(h, p)| [*h as f64, *p]));
    v.extend_from_slice(&s.energies);
    v
}

fn unpack(v: &[f64]) -> Option<(Stretch, Vec<(u64, f64)>)> {
    let [tp, at, sp, hops, rest @ ..] = v else {
        return None;
    };
    let (hops, energies) = rest.split_at_checked((*hops as usize).checked_mul(2)?)?;
    let s = Stretch {
        energies: energies.to_vec(),
        true_peak: *tp,
        at: *at as u64,
        sample_peak: *sp,
    };
    Some((
        s,
        hops.chunks_exact(2).map(|h| (h[0] as u64, h[1])).collect(),
    ))
}

/// Measures what ffmpeg writes for `args` (interleaved f32le on stdout), a few seconds at a time.
pub fn measure_output(
    ff: &Ffmpeg,
    args: &[String],
    ch: usize,
    rate: u32,
    over: f64,
) -> Result<Decoded, String> {
    if !(1..=64).contains(&ch) || !(8000..=192_000).contains(&rate) {
        return Err("decoded: bad channel count or rate".into());
    }
    let sr = rate as f64;
    let bank = Bank::new(true_peak_factor(sr));
    let (unit, lead) = (rate as usize * 4, history(sr));
    let group = par::threads().clamp(1, 24);
    let units = Units::new(sr, 0);
    let mut parts: Vec<Measured> = Vec::new();
    // `x` holds the history of sample `done` and then the samples from it
    let mut x: Vec<Vec<f32>> = vec![Vec::new(); ch];
    let (mut done, mut before) = (0usize, 0usize);
    let mut left: Vec<u8> = Vec::new();
    let mut run = |x: &mut Vec<Vec<f32>>, last: bool| {
        let have = x[0].len() - before;
        let count = if last {
            have.div_ceil(unit)
        } else {
            have / unit
        };
        parts.extend(par::map(count, |u| {
            let at = before + u * unit;
            let l = lead.min(at);
            let end = (at + unit).min(x[0].len());
            let tail = if last && end == x[0].len() { TAPS } else { 0 };
            let mut part: Vec<Vec<f32>> = x.iter().map(|c| c[at - l..end].to_vec()).collect();
            let from = (done + u * unit) as u64;
            let hops = hops_over(units, &bank, &part, l, from, over);
            for c in &mut part {
                c.resize(c.len() + tail, 0.0);
            }
            let s = stretch(sr, units, &bank, &part, l, tail, from);
            (from, s, hops)
        }));
        let used = (count * unit).min(have);
        done += used;
        let keep = (before + used).min(lead);
        for c in x.iter_mut() {
            c.drain(..before + used - keep);
        }
        before = keep;
    };
    ff.run(args, None, |b| {
        left.extend_from_slice(b);
        let whole = left.len() / (4 * ch) * (4 * ch);
        for (o, c) in x.iter_mut().zip(proc::planar(&left[..whole], ch)) {
            o.extend(c);
        }
        left.drain(..whole);
        if x[0].len() >= lead + group * unit {
            run(&mut x, false);
        }
        Ok(())
    })?;
    run(&mut x, true);
    Ok(put_together(sr, units, &parts, done))
}

#[cfg(test)]
pub fn decode_all(ff: &Ffmpeg, e: &Encoded, from: usize) -> Result<Vec<Vec<f32>>, String> {
    let mut b = Vec::new();
    (from..e.frames.len()).for_each(|i| adts(&e.header, e.frame(i), &mut b));
    decode(ff, &b, 2)
}

/// First frame of a piece and what the piece alone decodes to.
#[cfg(test)]
pub fn decode_piece(ff: &Ffmpeg, e: &Encoded, i: usize) -> Result<(usize, Vec<Vec<f32>>), String> {
    let first = e.ranges[i].start.saturating_sub(PRE);
    Ok((first, decode(ff, &e.pieces[i], 2)?))
}

/// An M4A of the frames: the priming frame (and the phase) cut by an edit list, as ffmpeg's muxer writes it.
pub fn m4a(e: &Encoded, sr: u32, n: usize) -> Result<Vec<u8>, String> {
    fn boxed(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
        let len = 8 + parts.iter().map(|p| p.len()).sum::<usize>();
        let mut b = (len as u32).to_be_bytes().to_vec();
        b.extend_from_slice(kind);
        for p in parts {
            b.extend_from_slice(p);
        }
        b
    }
    let u32s = |v: &[u32]| v.iter().flat_map(|x| x.to_be_bytes()).collect::<Vec<u8>>();
    let matrix = u32s(&[0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x4000_0000]);
    let bytes: usize = e.frames.iter().map(|f| f.1.len()).sum();
    let skip = FRAME + e.phase;
    if n == 0 || n + skip > u32::MAX as usize || bytes > u32::MAX as usize - 1024 {
        return Err("m4a: too long".into());
    }
    let ms = (n as u64 * 1000).div_ceil(sr as u64) as u32;
    let media = (n + skip) as u32;
    let count = e.frames.len() as u32;
    let rate = (bytes as f64 * 8.0 * sr as f64 / n.max(1) as f64) as u32;
    let ftyp = boxed(b"ftyp", &[b"isom", &512u32.to_be_bytes(), b"isomiso2mp41"]);
    let (profile, sfi, ch) = (
        e.header[2] >> 6,
        (e.header[2] >> 2) & 15,
        (e.header[2] & 1) << 2 | e.header[3] >> 6,
    );
    let asc = [
        (profile + 1) << 3 | sfi >> 1,
        sfi << 7 | ch << 3,
        0x56,
        0xe5,
        0x00,
    ];
    let mut es = vec![
        0, 0, 0, 0, 3, 0x80, 0x80, 0x80, 0x25, 0, 1, 0, 4, 0x80, 0x80, 0x80, 0x17, 0x40, 0x15, 0,
        0, 0,
    ];
    es.extend(u32s(&[rate, rate]));
    es.extend([5, 0x80, 0x80, 0x80, 5]);
    es.extend(asc);
    es.extend([6, 0x80, 0x80, 0x80, 1, 2]);
    let mut entry = vec![0, 0, 0, 0, 0, 0, 0, 1];
    entry.extend(u32s(&[0, 0, 2 << 16 | 16, 0, sr << 16]));
    let mp4a = boxed(b"mp4a", &[&entry, &boxed(b"esds", &[&es])]);
    let last = media - (count - 1) * FRAME as u32;
    let sizes = u32s(
        &e.frames
            .iter()
            .map(|f| f.1.len() as u32)
            .collect::<Vec<_>>(),
    );
    let table = |data_at: u32| {
        boxed(
            b"stbl",
            &[
                &boxed(b"stsd", &[&u32s(&[0, 1]), &mp4a]),
                &boxed(b"stts", &[&u32s(&[0, 2, count - 1, FRAME as u32, 1, last])]),
                &boxed(b"stsc", &[&u32s(&[0, 1, 1, count, 1])]),
                &boxed(b"stsz", &[&u32s(&[0, 0, count]), &sizes]),
                &boxed(b"stco", &[&u32s(&[0, 1, data_at])]),
            ],
        )
    };
    let data_at = (ftyp.len() + 8) as u32;
    let minf = boxed(
        b"minf",
        &[
            &boxed(b"smhd", &[&u32s(&[0, 0])]),
            &boxed(
                b"dinf",
                &[&boxed(
                    b"dref",
                    &[&u32s(&[0, 1]), &boxed(b"url ", &[&u32s(&[1])])],
                )],
            ),
            &table(data_at),
        ],
    );
    let mdia = boxed(
        b"mdia",
        &[
            &boxed(b"mdhd", &[&u32s(&[0, 0, 0, sr, media, 0x55c4_0000])]),
            &boxed(
                b"hdlr",
                &[&u32s(&[0, 0]), b"soun", &[0; 12], b"SoundHandler\0"],
            ),
            &minf,
        ],
    );
    let mut tkhd = u32s(&[3, 0, 0, 1, 0, ms, 0, 0, 0x1, 0x0100_0000]);
    tkhd.extend(&matrix);
    tkhd.extend(u32s(&[0, 0]));
    let trak = boxed(
        b"trak",
        &[
            &boxed(b"tkhd", &[&tkhd]),
            &boxed(
                b"edts",
                &[&boxed(b"elst", &[&u32s(&[0, 1, ms, skip as u32, 0x10000])])],
            ),
            &mdia,
        ],
    );
    let mut mvhd = u32s(&[0, 0, 0, 1000, ms, 0x10000, 0x0100_0000, 0, 0]);
    mvhd.extend(&matrix);
    mvhd.extend(u32s(&[0, 0, 0, 0, 0, 0, 2]));
    let moov = boxed(b"moov", &[&boxed(b"mvhd", &[&mvhd]), &trak]);
    let mut out = ftyp;
    out.reserve(bytes + 8 + moov.len());
    out.extend_from_slice(&((bytes + 8) as u32).to_be_bytes());
    out.extend_from_slice(b"mdat");
    for i in 0..e.frames.len() {
        out.extend_from_slice(e.frame(i));
    }
    out.extend_from_slice(&moov);
    Ok(out)
}
