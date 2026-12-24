//! The programme in blocks of 65,536 samples or so (`Plan::grid`). A block of the mix is a function of the clips under
//! it and of the strips; a block of a delivery pass is one of the mix under it and of the limiter's state before it. So
//! every block has a name (`keys`, a hash of what it is made from, not of its place), its measurements and its state are
//! remembered under that name (`pack.rs`), and only blocks with a new name are rendered: not the ones an edit moved.
//! Samples are kept in memory while there is room and rendered again when they are needed later.
use crate::files;
use crate::job::{Job, Make};
use crate::mix;
use crate::pack::{Pack, bytes, hash, numbers};
use crate::plan::{Plan, Section};
use crate::proc::Ffmpeg;
use jasper_audio_dsp::limiter::{Chain, Limited, Params};
use jasper_audio_dsp::loudness::Summary;
use jasper_audio_dsp::measure::{self, Stretch, Units, history, join, stretch};
use jasper_audio_dsp::oversample::{Bank, TAPS, true_peak_factor};
use jasper_audio_dsp::par;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// Samples kept in memory.
const MEMORY_BYTES: usize = 500 << 20;
/// Blocks rendered side by side, at most.
const GROUP: usize = 48;
/// Samples rendered at a time for a file that is read once, and per write of a WAV.
const STEM: usize = 1 << 16;
const WRITE: usize = 8192;
/// Entries of the blocks' lists of clips, at most (a job over it is refused).
const MAX_OVERLAPS: u64 = 64 << 20;

pub type Block = Arc<Vec<Vec<f32>>>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
struct Memory {
    blocks: HashMap<u128, (Block, u64)>,
    bytes: usize,
    clock: u64,
}

fn size(b: &Block) -> usize {
    b.iter().map(|c| c.len() * 4).sum()
}

impl Memory {
    fn get(&mut self, key: u128) -> Option<Block> {
        self.clock += 1;
        let e = self.blocks.get_mut(&key)?;
        e.1 = self.clock;
        Some(e.0.clone())
    }
    fn put(&mut self, key: u128, b: Block) {
        self.clock += 1;
        self.bytes += size(&b);
        if let Some(old) = self.blocks.insert(key, (b, self.clock)) {
            self.bytes -= size(&old.0);
        }
        while self.bytes > MEMORY_BYTES && self.blocks.len() > 1 {
            let Some(k) = self.blocks.iter().min_by_key(|(_, v)| v.1).map(|(k, _)| *k) else {
                break;
            };
            if let Some(old) = self.blocks.remove(&k) {
                self.bytes -= size(&old.0);
            }
        }
    }
}

/// A delivery pass: gain, the limiter's ceiling, extra attenuation of single 10 ms hops (`[hop, dB]`).
#[derive(serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Pass {
    pub gain_db: f64,
    pub ceiling_db: f64,
    #[serde(default)]
    pub correction: Vec<(u32, f32)>,
}

/// The gain of each hop start (`correctionGains`, deliver.ts): attenuation held over three hops either side, linear
/// in between.
struct Correction {
    lin: Vec<f32>,
    hop: f64,
}

/// The part of a correction that a stretch reads: where its first sample lies in its hop.
struct Turned<'a> {
    lin: &'a [f32],
    hop: f64,
    into: f64,
}

impl Correction {
    fn new(list: &[(u32, f32)], sr: f64, len: u64) -> Option<Correction> {
        const HOLD: usize = 3;
        let hop = sr * 0.01;
        let hops = (len as f64 / hop).ceil() as usize + 1;
        let mut held = vec![0f32; hops];
        for (h, db) in list {
            let h = *h as usize;
            if h >= hops || db.is_nan() || *db <= 0.0 {
                continue;
            }
            for v in &mut held[h.saturating_sub(HOLD)..(h + HOLD + 1).min(hops)] {
                *v = v.max(*db);
            }
        }
        held.iter().any(|v| *v > 0.0).then(|| Correction {
            lin: held
                .iter()
                .map(|d| 10f64.powf(-*d as f64 / 20.0) as f32)
                .collect(),
            hop,
        })
    }
    /// What the samples `[from, from + n)` read, when one of its hops is turned down.
    fn over(&self, from: usize, n: usize) -> Option<Turned<'_>> {
        let last = self.lin.len() - 1;
        let h = |s: usize| ((s as f64 / self.hop).floor() as usize).min(last);
        let first = h(from);
        let lin = &self.lin[first..=(h(from + n) + 1).min(last)];
        lin.iter().any(|v| *v != 1.0).then_some(Turned {
            lin,
            hop: self.hop,
            into: from as f64 - first as f64 * self.hop,
        })
    }
}

impl Turned<'_> {
    fn at(&self, i: usize) -> f64 {
        let x = (self.into + i as f64) / self.hop;
        let (h, last) = (x.floor(), self.lin.len() - 1);
        if h >= last as f64 {
            return self.lin[last] as f64;
        }
        let a = self.lin[h as usize] as f64;
        a + (self.lin[h as usize + 1] as f64 - a) * (x - h)
    }
}

enum Kind {
    /// The clips under each block.
    Mix(Vec<Vec<u32>>),
    Pass(Limiting),
}

struct Limiting {
    mix: Arc<Stream>,
    chain: Arc<Chain>,
    /// Names of the limited blocks before the correction.
    limited: Vec<u128>,
    /// The limiter's state before each block.
    before: Vec<Arc<Vec<f64>>>,
    correction: Option<Correction>,
}

/// A signal of the programme: the mix, or a delivery pass over it.
pub struct Stream {
    /// Name of every block.
    pub keys: Vec<u128>,
    /// Block `b` holds the samples `[edges[b] - shift, edges[b + 1] - shift)`.
    edges: Arc<Vec<usize>>,
    pub shift: usize,
    kind: Kind,
    parts: Vec<Stretch>,
}

impl Stream {
    /// The blocks that hold the samples `[from, to)`.
    fn over(&self, from: usize, to: usize) -> Range<usize> {
        let e = &self.edges[..];
        let a = e.partition_point(|v| *v <= from + self.shift).max(1) - 1;
        let z = e.partition_point(|v| *v < to + self.shift);
        let count = self.keys.len();
        a.min(count)..z.min(count).max(a.min(count))
    }

    /// The names of the blocks that hold the samples `[from, to)`, and where in them those are.
    pub fn names(&self, from: usize, to: usize) -> (&[u128], usize, usize) {
        let r = self.over(from, to);
        let start = self.edges[r.start.min(self.edges.len() - 1)];
        (&self.keys[r], from + self.shift - start, to - from)
    }

    /// The samples of the programme in block `b` of a programme of `len` samples: `[from, to)`.
    fn span(&self, b: usize, len: usize) -> (usize, usize) {
        let at = |b: usize| self.edges[b].saturating_sub(self.shift).min(len);
        (at(b), at(b + 1))
    }

    /// The correction of the samples of block `b`, and the first of them it is for.
    fn turned(&self, b: usize) -> Option<(usize, Turned<'_>)> {
        let Kind::Pass(l) = &self.kind else {
            return None;
        };
        let skip = self.shift.saturating_sub(self.edges[b]);
        let from = self.edges[b] + skip - self.shift;
        let n = self.edges[b + 1].saturating_sub(self.edges[b] + skip);
        Some((skip, l.correction.as_ref()?.over(from, n)?))
    }

    /// Adds the next block of a pass: its name before the correction and the limiter's state before it.
    fn limit(&mut self, key: u128, before: Arc<Vec<f64>>) {
        let name = match self.turned(self.keys.len()) {
            Some((skip, t)) => {
                let lin: Vec<u32> = t.lin.iter().map(|v| v.to_bits()).collect();
                hash((key, skip, t.into.to_bits(), lin))
            }
            None => key,
        };
        self.keys.push(name);
        if let Kind::Pass(l) = &mut self.kind {
            l.limited.push(key);
            l.before.push(before);
        }
    }
}

pub struct Programme {
    pub job: Job,
    pub ff: Ffmpeg,
    pub pack: Pack,
    pub bank: Bank,
    /// Name of everything a block of the mix depends on besides its sections.
    base: u128,
    plan: Plan,
    /// Edges of the blocks, and those of them that go with the material.
    edges: Arc<Vec<usize>>,
    pub anchors: Vec<usize>,
    /// Samples the measurements are kept by.
    pub units: Units,
    len: usize,
    memory: Mutex<Memory>,
    ready: Mutex<HashSet<usize>>,
    decoders: AtomicUsize,
}

fn json(v: &impl serde::Serialize) -> Vec<u8> {
    serde_json::to_vec(v).unwrap_or_default()
}

/// The delivery's limiter.
fn limiter(ceiling_db: f64) -> Params {
    Params {
        ceiling_db,
        lookahead_ms: 5.0,
        release_ms: 100.0,
    }
}

impl Programme {
    pub fn new(job: Job) -> Result<Programme, String> {
        let base = hash((
            job.version,
            job.sample_rate,
            job.fps,
            json(&job.out),
            json(&(&job.fold, &job.clip_fold)),
        ));
        let sr = job.sample_rate as f64;
        let plan = Plan::new(&job);
        let len = job.length() as usize;
        // (a pass runs on until its last sample has left the limiter)
        let pad = TAPS + Chain::new(sr, 1.0, limiter(0.0), 1).latency();
        let (edges, anchors) = plan.grid(&job, len, pad);
        let frame = if plan.spf.fract() == 0.0 {
            plan.spf as usize
        } else {
            0
        };
        Ok(Programme {
            ff: Ffmpeg {
                path: job.ffmpeg.clone(),
                before: job.ffmpeg_args.clone(),
            },
            pack: Pack::open(job.pack.clone()),
            bank: Bank::new(true_peak_factor(job.sample_rate as f64)),
            base,
            plan,
            edges: Arc::new(edges),
            anchors,
            units: Units::new(sr, frame),
            len,
            memory: Mutex::default(),
            ready: Mutex::default(),
            decoders: AtomicUsize::new(0),
            job,
        })
    }

    pub fn sr(&self) -> f64 {
        self.job.sample_rate as f64
    }
    pub fn len(&self) -> usize {
        self.len
    }
    /// Decoders started so far.
    pub fn decoders(&self) -> usize {
        self.decoders.load(Ordering::Relaxed)
    }

    /// Makes every decoded file that the clips read and that only needs ffmpeg.
    pub fn decode(&self) -> Result<(), String> {
        let all: Vec<u32> = (0..self.plan.clips.len() as u32).collect();
        let mut wanted = self.reads(&all, 0, self.len);
        wanted.retain(|i| matches!(self.job.files[*i].make, Make::Decode { .. }));
        let n = files::ensure(&self.job, &self.ff, wanted.into_iter().collect())?;
        self.decoders.fetch_add(n, Ordering::Relaxed);
        Ok(())
    }

    /// The files that the clips read under the samples `[from, to)`.
    fn reads(&self, clips: &[u32], from: usize, to: usize) -> HashSet<usize> {
        let of = |i: &u32| {
            let c = &self.plan.clips[*i as usize];
            let span = self
                .plan
                .span(&self.job, *i as usize, from as i64, to as i64);
            let audio = &self.job.parts[c.part].clips[c.clip].audio;
            span.map_or(0..0, |(at, n)| audio.files(at, n))
        };
        clips.iter().flat_map(of).collect()
    }

    /// Makes the decoded files that the blocks `list` read (`clips`: the clips under every block).
    fn prepare(&self, clips: &[Vec<u32>], edges: &[usize], list: &[usize]) -> Result<(), String> {
        let of = |b: &usize| self.reads(&clips[*b], edges[*b], edges[*b + 1]);
        let mut wanted: HashSet<usize> = list.iter().flat_map(of).collect();
        {
            let ready = lock(&self.ready);
            wanted.retain(|f| !ready.contains(f));
        }
        if wanted.is_empty() {
            return Ok(());
        }
        let n = files::ensure(&self.job, &self.ff, wanted.iter().copied().collect())?;
        self.decoders.fetch_add(n, Ordering::Relaxed);
        lock(&self.ready).extend(wanted);
        Ok(())
    }

    /// The clips `only` (indices; None: all) under every block.
    fn under(&self, only: Option<&[usize]>, edges: &[usize]) -> Result<Vec<Vec<u32>>, String> {
        let mut clips: Vec<Vec<u32>> = vec![Vec::new(); edges.len().saturating_sub(1)];
        let mut left = MAX_OVERLAPS;
        let mut place = |i: usize| -> Result<(), String> {
            let c = self.plan.clips.get(i).ok_or("no such clip")?;
            if c.a >= c.z {
                return Ok(());
            }
            let z = edges
                .partition_point(|e| (*e as i64) < c.z)
                .min(clips.len());
            let a = edges.partition_point(|e| *e as i64 <= c.a).max(1) - 1;
            left = left
                .checked_sub(z.saturating_sub(a) as u64)
                .ok_or("too many clips at once")?;
            for list in &mut clips[a.min(z)..z] {
                list.push(i as u32);
            }
            Ok(())
        };
        match only {
            Some(list) => list.iter().try_for_each(|i| place(*i))?,
            None => (0..self.plan.clips.len()).try_for_each(&mut place)?,
        }
        Ok(clips)
    }

    fn sections(&self, from: usize, to: usize, clips: &[u32]) -> Vec<Section<'_>> {
        self.plan.sections(&self.job, from, to - from, clips)
    }

    /// Writes samples `[from, to)` of the mix of the clips `only`, interleaved, over the start of the file `out`. For
    /// signals read once: nothing is measured or remembered.
    pub fn stem(&self, only: &[usize], from: usize, to: usize, out: &str) -> Result<(), String> {
        let (to, ch) = (to.min(self.len()), self.job.channels());
        if from >= to {
            return Err("stem: an empty stretch".into());
        }
        let mut edges: Vec<usize> = (from..to).step_by(STEM).collect();
        edges.push(to);
        let count = edges.len() - 1;
        let clips = self.under(Some(only), &edges)?;
        self.prepare(&clips, &edges, &(0..count).collect::<Vec<_>>())?;
        let err = |e: std::io::Error| format!("{out}: {e}");
        let f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(out)
            .map_err(err)?;
        par::map(count, |b| {
            let (a, z) = (edges[b], edges[b + 1]);
            let x = mix::mix(&self.job, &self.sections(a, z, &clips[b]), z - a)?;
            let x: Vec<&[f32]> = x.iter().map(|c| &c[..]).collect();
            let bytes = crate::proc::interleaved(&x);
            files::write_at(&f, &bytes, ((a - from) * ch * 4) as u64).map_err(err)
        })
        .into_iter()
        .collect()
    }

    /// The mix of the clips `only` (indices; None: all), measured.
    pub fn mix(&self, only: Option<&[usize]>) -> Result<Stream, String> {
        let edges = self.edges.clone();
        let count = edges.len() - 1;
        let clips = self.under(only, &edges)?;
        let keys = par::map(count, |b| {
            let made = json(&self.sections(edges[b], edges[b + 1], &clips[b]));
            hash((self.base, edges[b + 1] - edges[b], made))
        });
        let mut s = Stream {
            keys,
            edges,
            shift: 0,
            kind: Kind::Mix(clips),
            parts: Vec::new(),
        };
        let named: Vec<(u128, Option<Stretch>)> = (0..count).map(|b| self.known(&s, b)).collect();
        let missing: Vec<usize> = (0..count).filter(|b| named[*b].1.is_none()).collect();
        if let Kind::Mix(clips) = &s.kind {
            self.prepare(clips, &s.edges, &missing)?; // (every decoder at once, before the first block)
        }
        let mut parts: Vec<Option<Stretch>> = named.into_iter().map(|n| n.1).collect();
        for group in missing.chunks(GROUP) {
            self.blocks(&s, group)?;
            for (b, m) in group
                .iter()
                .zip(par::map(group.len(), |i| self.measure(&s, group[i])))
            {
                parts[*b] = Some(m?);
            }
        }
        s.parts = parts.into_iter().flatten().collect();
        Ok(s)
    }

    /// A delivery pass over `mix`, measured.
    pub fn pass(&self, mix: &Arc<Stream>, p: &Pass) -> Result<Stream, String> {
        let ok = |v: f64, max: f64| v.is_finite() && v.abs() <= max;
        if !ok(p.gain_db, 400.0) || !ok(p.ceiling_db, 100.0) {
            return Err("pass: gain or ceiling out of range".into());
        }
        let gain = 10f64.powf(p.gain_db / 20.0);
        let chain = Arc::new(Chain::new(
            self.sr(),
            gain,
            limiter(p.ceiling_db),
            self.units.hop,
        ));
        let count = self.edges.len() - 1;
        let name = hash((
            p.gain_db.to_bits(),
            p.ceiling_db.to_bits(),
            self.job.sample_rate,
        ));
        let ch = self.job.channels();
        let mut state = Arc::new(chain.rest());
        let mut s = Stream {
            keys: Vec::with_capacity(count),
            edges: self.edges.clone(),
            shift: chain.latency(),
            kind: Kind::Pass(Limiting {
                mix: mix.clone(),
                chain: chain.clone(),
                limited: Vec::with_capacity(count),
                before: Vec::with_capacity(count),
                correction: Correction::new(&p.correction, self.sr(), self.len as u64),
            }),
            parts: Vec::with_capacity(count),
        };
        let limited_key = |b: usize, state: &[f64]| {
            let bits: Vec<u64> = state.iter().map(|v| v.to_bits()).collect();
            let under = |b: Option<usize>| b.and_then(|b| mix.keys.get(b)).copied();
            hash((name, bits, under(b.checked_sub(1)), under(Some(b))))
        };
        // the blocks whose state after them is known are named one after the other; from the first unknown one, a growing
        // group is limited, until a known one follows again
        let mut group = GROUP;
        if self.pack.get(name).is_some() {
            group = 4;
        } else {
            self.pack.put(name, Vec::new());
        }
        while s.keys.len() < count {
            let b = s.keys.len();
            let key = limited_key(b, &state);
            if let Some(after) = self.pack.get(key).map(|v| numbers(&v)) {
                if after.len() == state.len() {
                    s.limit(key, std::mem::replace(&mut state, Arc::new(after)));
                    continue;
                }
            }
            let n = group.min(count - b);
            group = (group * 2).min(GROUP);
            let made = self.limit(mix, &chain, ch, b..b + n, &state)?;
            for (i, l) in made.into_iter().enumerate() {
                let key = limited_key(b + i, &state);
                self.pack.put(key, bytes(&l.state));
                self.put_gains(self.gains_key(key, b + i), &l.gains);
                lock(&self.memory).put(key, Arc::new(l.planar));
                s.limit(key, std::mem::replace(&mut state, Arc::new(l.state)));
            }
            self.measure_ready(&mut s)?;
        }
        self.measure_ready(&mut s)?;
        Ok(s)
    }

    /// Limits the blocks `blocks` of the mix, from the state before the first.
    fn limit(
        &self,
        mix: &Stream,
        chain: &Chain,
        channels: usize,
        blocks: Range<usize>,
        state: &[f64],
    ) -> Result<Vec<Limited>, String> {
        let first = blocks.start.saturating_sub(1);
        let under = self.blocks(mix, &(first..blocks.end).collect::<Vec<_>>())?;
        let start = self.edges[first] as i64;
        let src = |c: usize, from: i64, to: i64, out: &mut Vec<f32>| {
            copy(&under, start, c, from, to, out)
        };
        Ok(chain.run(
            channels,
            &self.edges[blocks.start..=blocks.end],
            state,
            &src,
        ))
    }

    /// The name of the limiter's gains in a block: they are reported on the programme's 10 ms.
    fn gains_key(&self, limited: u128, b: usize) -> u128 {
        let hop = self.units.hop;
        hash(("gains", limited, hop, self.edges[b] % hop))
    }

    /// (nothing where the limiter does nothing)
    fn put_gains(&self, key: u128, gains: &[f64]) {
        let idle = gains.iter().all(|g| *g == 1.0);
        self.pack
            .put(key, if idle { Vec::new() } else { bytes(gains) });
    }

    /// Measures the new blocks of a growing pass while their samples are still in memory.
    fn measure_ready(&self, s: &mut Stream) -> Result<(), String> {
        let list: Vec<usize> = (s.parts.len()..s.keys.len()).collect();
        for list in list.chunks(GROUP) {
            let known: Vec<Option<Stretch>> = list.iter().map(|b| self.known(s, *b).1).collect();
            let missing = |(b, k): (&usize, &Option<Stretch>)| k.is_none().then_some(*b);
            let missing: Vec<usize> = list.iter().zip(&known).filter_map(missing).collect();
            self.blocks(s, &missing)?;
            let mut fresh = par::map(missing.len(), |i| self.measure(s, missing[i])).into_iter();
            for k in known {
                s.parts.push(match k {
                    Some(m) => m,
                    None => fresh.next().ok_or("pass: not measured")??,
                });
            }
        }
        Ok(())
    }

    pub fn summary(&self, s: &Stream) -> (Summary, Option<u64>) {
        let from = |b: usize| s.span(b, self.len).0 as u64;
        let parts = s.parts.iter().enumerate().map(|(b, p)| (from(b), p));
        join(self.sr(), self.units, parts)
    }

    /// How much the limiter turns a delivery pass down, where it does: 10 ms hop of the output and dB, as the JavaScript
    /// pass reports it when it runs in blocks of a hop (its gain at the end of a block, for the hop the block starts in).
    pub fn reduction(&self, s: &Stream) -> Result<Vec<(u64, f64)>, String> {
        let Kind::Pass(Limiting {
            mix,
            chain,
            limited,
            before,
            ..
        }) = &s.kind
        else {
            return Ok(Vec::new());
        };
        let (every, hop) = (chain.every, measure::hop(self.sr()));
        let blocks = par::map(limited.len(), |b| -> Result<Vec<f64>, String> {
            let key = self.gains_key(limited[b], b);
            if let Some(v) = self.pack.get(key) {
                return Ok(numbers(&v));
            }
            // (the block has moved by a part of a hop)
            let ch = self.job.channels();
            let l = self.limit(mix, chain, ch, b..b + 1, &before[b])?;
            let gains = l.into_iter().next().ok_or("limiter: no block")?.gains;
            self.put_gains(key, &gains);
            Ok(gains)
        });
        let mut out = Vec::new();
        for (b, gains) in blocks.into_iter().enumerate() {
            for (i, g) in gains?.into_iter().enumerate() {
                let end = (self.edges[b] / every + 1 + i) * every;
                let from = (end - hop.min(end)).saturating_sub(s.shift);
                if g < 1.0 && end % hop == 0 && from < self.len {
                    out.push(((from / hop) as u64, -20.0 * g.log10()));
                }
            }
        }
        Ok(out)
    }

    /// Name of the whole signal.
    pub fn id(&self, s: &Stream) -> u128 {
        hash((
            self.len(),
            self.job.sample_rate,
            self.job.channels(),
            &s.keys,
        ))
    }

    /// The name of a block's measurements, and the measurements when they are remembered.
    fn known(&self, s: &Stream, b: usize) -> (u128, Option<Stretch>) {
        let (from, to) = s.span(b, self.len);
        let lead = history(self.sr()).min(from);
        let u = self.units;
        let units = (u.energy, from % u.energy, to == self.len);
        let key = hash(("measured", units, lead, s.names(from - lead, to)));
        let m = self.pack.get(key).and_then(|v| {
            let v = numbers(&v);
            let [tp, at, sp, energies @ ..] = &v[..] else {
                return None;
            };
            Some(Stretch {
                energies: energies.to_vec(),
                true_peak: *tp,
                at: *at as u64,
                sample_peak: *sp,
            })
        });
        (key, m)
    }

    fn measure(&self, s: &Stream, b: usize) -> Result<Stretch, String> {
        let (from, to) = s.span(b, self.len);
        if from == to {
            return Ok(Stretch::default());
        }
        let lead = history(self.sr()).min(from);
        let tail = if to == self.len() { TAPS } else { 0 };
        let x = self.read(s, from - lead, to + tail)?;
        let (sr, at) = (self.sr(), from as u64);
        let m = stretch(sr, self.units, &self.bank, &x, lead, tail, at);
        let mut v = vec![m.true_peak, m.at as f64, m.sample_peak];
        v.extend_from_slice(&m.energies);
        self.pack.put(self.known(s, b).0, bytes(&v));
        Ok(m)
    }

    /// The samples of blocks, side by side.
    fn blocks(&self, s: &Stream, list: &[usize]) -> Result<Vec<Block>, String> {
        crate::proc::go_on()?;
        let mut out: Vec<Option<Block>> = {
            let mut m = lock(&self.memory);
            list.iter().map(|b| m.get(s.keys[*b])).collect()
        };
        let missing: Vec<usize> = (0..list.len()).filter(|i| out[*i].is_none()).collect();
        if missing.is_empty() {
            return Ok(out.into_iter().flatten().collect());
        }
        let at: Vec<usize> = missing.iter().map(|i| list[*i]).collect();
        let made: Vec<Result<Block, String>> = match &s.kind {
            Kind::Mix(clips) => {
                self.prepare(clips, &s.edges, &at)?;
                par::map(at.len(), |i| {
                    let (a, z) = (s.edges[at[i]], s.edges[at[i] + 1]);
                    let made = self.sections(a, z, &clips[at[i]]);
                    Ok(Arc::new(mix::mix(&self.job, &made, z - a)?))
                })
            }
            Kind::Pass(Limiting {
                mix,
                chain,
                limited,
                before,
                ..
            }) => {
                let mut under: Vec<usize> =
                    at.iter().flat_map(|b| [b.saturating_sub(1), *b]).collect();
                under.dedup();
                let have: HashSet<usize> = {
                    let mut m = lock(&self.memory);
                    at.iter()
                        .copied()
                        .filter(|b| m.get(limited[*b]).is_some())
                        .collect()
                };
                if have.len() < at.len() {
                    self.blocks(mix, &under)?;
                }
                par::map(at.len(), |i| {
                    let b = at[i];
                    let kept = lock(&self.memory).get(limited[b]);
                    let x = match kept {
                        Some(x) => x,
                        None => {
                            let ch = self.job.channels();
                            let l = self.limit(mix, chain, ch, b..b + 1, &before[b])?;
                            let x = l.into_iter().next().ok_or("limiter: no block")?;
                            let x = Arc::new(x.planar);
                            lock(&self.memory).put(limited[b], x.clone());
                            x
                        }
                    };
                    let Some((skip, t)) = s.turned(b) else {
                        return Ok(x);
                    };
                    let mut x = x.to_vec();
                    for i in skip..x[0].len() {
                        let k = t.at(i - skip);
                        if k != 1.0 {
                            for c in x.iter_mut() {
                                c[i] = (c[i] as f64 * k) as f32;
                            }
                        }
                    }
                    Ok(Arc::new(x))
                })
            }
        };
        for (i, b) in missing.into_iter().zip(made) {
            let b = b?;
            lock(&self.memory).put(s.keys[list[i]], b.clone());
            out[i] = Some(b);
        }
        Ok(out.into_iter().flatten().collect())
    }

    /// The samples `[from, to)` of a signal, silence after its end.
    pub fn read(&self, s: &Stream, from: usize, to: usize) -> Result<Vec<Vec<f32>>, String> {
        let range = s.over(from, to);
        let start = s.edges[range.start.min(s.edges.len() - 1)] as i64 - s.shift as i64;
        let under = self.blocks(s, &range.collect::<Vec<_>>())?;
        Ok((0..self.job.channels())
            .map(|c| {
                let mut v = Vec::new();
                copy(&under, start, c, from as i64, to as i64, &mut v);
                v
            })
            .collect())
    }

    /// Writes a signal as a float32 WAV (`wavHeaderF32`, mixdown.ts).
    pub fn wav(&self, s: &Stream, path: &str) -> Result<(), String> {
        let ch = self.job.channels();
        let err = |e: std::io::Error| format!("{path}: {e}");
        let head = wav_header(ch, self.job.sample_rate, self.len() as u64);
        let f = std::fs::File::create(path).map_err(err)?;
        f.set_len((head.len() + self.len() * ch * 4) as u64)
            .map_err(err)?;
        files::write_at(&f, &head, 0).map_err(err)?;
        let list: Vec<usize> = (0..s.keys.len()).collect();
        for group in list.chunks(GROUP) {
            par::map(group.len(), |i| {
                let (from, to) = s.span(group[i], self.len);
                let x = self.read(s, from, to)?;
                for i in (0..x[0].len()).step_by(WRITE) {
                    let end = (i + WRITE).min(x[0].len());
                    let part: Vec<&[f32]> = x.iter().map(|c| &c[i..end]).collect();
                    let at = head.len() + (from + i) * ch * 4;
                    files::write_at(&f, &crate::proc::interleaved(&part), at as u64)
                        .map_err(err)?;
                }
                Ok(())
            })
            .into_iter()
            .collect::<Result<(), String>>()?;
        }
        Ok(())
    }
}

/// Copies samples `[from, to)` of channel `c` out of consecutive blocks, the first of which starts at `start`; silence
/// outside them.
fn copy(blocks: &[Block], start: i64, c: usize, from: i64, to: i64, out: &mut Vec<f32>) {
    out.clear();
    out.resize((start.min(to) - from).max(0) as usize, 0.0);
    let mut first = start;
    for x in blocks.iter().filter_map(|b| b.get(c)) {
        let end = first + x.len() as i64;
        let (a, z) = (from.max(first), to.min(end));
        if a < z {
            out.extend_from_slice(&x[(a - first) as usize..(z - first) as usize]);
        }
        first = end;
    }
    out.resize((to - from).max(0) as usize, 0.0);
}

fn wav_header(channels: usize, sr: u32, frames: u64) -> Vec<u8> {
    let frame = channels as u32 * 4;
    let data = frames * frame as u64;
    let cap = |v: u64| (v.min(u32::MAX as u64) as u32).to_le_bytes();
    let mask: u32 = match channels {
        1 => 4,
        2 => 3,
        6 => 0x3f,
        _ => 0,
    };
    let mut h = Vec::with_capacity(68);
    h.extend(b"RIFF");
    h.extend(cap(60 + data));
    h.extend(b"WAVEfmt ");
    h.extend(40u32.to_le_bytes());
    h.extend(0xfffeu16.to_le_bytes());
    h.extend((channels as u16).to_le_bytes());
    h.extend(sr.to_le_bytes());
    h.extend(sr.saturating_mul(frame).to_le_bytes());
    for v in [frame as u16, 32, 22, 32] {
        h.extend(v.to_le_bytes());
    }
    h.extend(mask.to_le_bytes());
    h.extend([
        3, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71,
    ]);
    h.extend(b"data");
    h.extend(cap(data));
    h
}
