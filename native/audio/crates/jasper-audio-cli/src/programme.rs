//! The programme in blocks of 65,536 samples. A block of the mix is a function of the clips under it and of the strips;
//! a block of a delivery pass is one of the mix under it and of the limiter's state before it. So every block has a
//! name (`keys`, a hash of what it is made from), its measurements and its state are remembered under that name
//! (`pack.rs`), and only blocks with a new name are rendered. Samples are kept in memory while there is room and
//! rendered again when they are needed later.
use crate::files;
use crate::job::{Job, Make};
use crate::mix;
use crate::pack::{Pack, bytes, hash, numbers};
use crate::proc::Ffmpeg;
use jasper_audio_dsp::limiter::{BLOCK, Chain, Params};
use jasper_audio_dsp::loudness::Summary;
use jasper_audio_dsp::measure::{Stretch, history, join, stretch};
use jasper_audio_dsp::oversample::{Bank, TAPS, true_peak_factor};
use jasper_audio_dsp::par;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// Samples kept in memory.
const MEMORY_BYTES: usize = 500 << 20;
/// Blocks rendered side by side, at most.
const GROUP: usize = 48;
/// Samples per write of a WAV.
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
    fn at(&self, s: f64) -> f64 {
        let x = s / self.hop;
        let h = x.floor();
        let last = self.lin.len() - 1;
        if h >= last as f64 {
            return self.lin[last] as f64;
        }
        let a = self.lin[h as usize] as f64;
        a + (self.lin[h as usize + 1] as f64 - a) * (x - h)
    }
    /// The hops a stretch reads, when one of them is turned down.
    fn over(&self, from: i64, n: usize) -> Option<&[f32]> {
        let h = |s: i64| ((s.max(0) as f64 / self.hop).floor() as usize).min(self.lin.len() - 1);
        let part = &self.lin[h(from)..=(h(from + n as i64) + 1).min(self.lin.len() - 1)];
        part.iter().any(|v| *v != 1.0).then_some(part)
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
    /// Block `b` holds the samples `[b * BLOCK - shift, … + BLOCK)`.
    pub shift: usize,
    kind: Kind,
    parts: Vec<Stretch>,
}

impl Stream {
    /// The names of the blocks that hold the samples `[from, to)`.
    pub fn names(&self, from: usize, to: usize) -> &[u128] {
        let a = ((from + self.shift) / BLOCK).min(self.keys.len());
        let z = (to + self.shift).div_ceil(BLOCK).min(self.keys.len());
        &self.keys[a..z.max(a)]
    }

    /// Adds the next block of a pass: its name before the correction and the limiter's state before it.
    fn limit(&mut self, key: u128, before: Arc<Vec<f64>>) {
        let Kind::Pass(l) = &mut self.kind else {
            return;
        };
        let from = (self.keys.len() * BLOCK) as i64 - self.shift as i64;
        self.keys.push(
            match l.correction.as_ref().and_then(|c| c.over(from, BLOCK)) {
                Some(c) => hash((key, c.iter().map(|v| v.to_bits()).collect::<Vec<_>>())),
                None => key,
            },
        );
        l.limited.push(key);
        l.before.push(before);
    }
}

pub struct Programme {
    pub job: Job,
    pub ff: Ffmpeg,
    pub pack: Pack,
    pub bank: Bank,
    /// Name of everything a block of the mix depends on besides its clips.
    base: u128,
    clips: Vec<u128>,
    memory: Mutex<Memory>,
    ready: Mutex<HashSet<usize>>,
    decoders: AtomicUsize,
}

fn json(v: &impl serde::Serialize) -> Vec<u8> {
    serde_json::to_vec(v).unwrap_or_default()
}

impl Programme {
    pub fn new(job: Job) -> Result<Programme, String> {
        let base = hash((
            job.version,
            job.sample_rate,
            job.fps,
            job.start,
            json(&job.out),
            json(&(&job.fold, &job.clip_fold)),
            json(&job.strips),
        ));
        // (a file's path names its content)
        let clips = par::map(job.clips.len(), |i| {
            let c = &job.clips[i];
            let paths: Vec<&str> = job.files[c.audio.file..c.audio.file + c.audio.count]
                .iter()
                .map(|f| &f.path[..])
                .collect();
            let audio = (
                &paths,
                c.audio.chunk,
                c.audio.per,
                c.audio.from,
                &c.audio.map,
            );
            hash((json(c), audio))
        });
        Ok(Programme {
            ff: Ffmpeg {
                path: job.ffmpeg.clone(),
                before: job.ffmpeg_args.clone(),
            },
            pack: Pack::open(job.pack.clone()),
            bank: Bank::new(true_peak_factor(job.sample_rate as f64)),
            base,
            clips,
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
        self.job.length as usize
    }
    /// Decoders started so far.
    pub fn decoders(&self) -> usize {
        self.decoders.load(Ordering::Relaxed)
    }

    fn block_start(&self, b: usize) -> i64 {
        self.job.start + (b * BLOCK) as i64
    }

    /// Makes every decoded file of the job that only needs ffmpeg.
    pub fn decode(&self) -> Result<(), String> {
        let files = self.job.files.iter().enumerate();
        let wanted = files.filter_map(|(i, f)| matches!(f.make, Make::Decode { .. }).then_some(i));
        let n = files::ensure(&self.job, &self.ff, wanted.collect())?;
        self.decoders.fetch_add(n, Ordering::Relaxed);
        Ok(())
    }

    /// Makes the decoded files that the blocks `blocks` of the mix read.
    fn prepare(&self, clips: &[Vec<u32>], blocks: &[usize]) -> Result<(), String> {
        let mut wanted = HashSet::new();
        for b in blocks {
            let (a, z) = (self.block_start(*b), self.block_start(*b + 1));
            for i in &clips[*b] {
                let c = &self.job.clips[*i as usize];
                let (a, z) = (a.max(c.s0), z.min(c.s1));
                if a < z {
                    wanted.extend(c.audio.files(a - c.s0, z - a));
                }
            }
        }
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
    fn under(&self, only: Option<&[usize]>, count: usize) -> Result<Vec<Vec<u32>>, String> {
        let mut clips: Vec<Vec<u32>> = vec![Vec::new(); count];
        let mut left = MAX_OVERLAPS;
        let mut place = |i: usize| -> Result<(), String> {
            let c = self.job.clips.get(i).ok_or("no such clip")?;
            let (a, z) = (c.s0 - self.job.start, c.s1 - self.job.start);
            let end = self.len() as i64;
            if a >= end || z <= 0 || a >= z {
                return Ok(());
            }
            let (a, z) = (
                a.max(0) as usize / BLOCK,
                (z.min(end) as usize).div_ceil(BLOCK).min(count),
            );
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
            None => (0..self.job.clips.len()).try_for_each(&mut place)?,
        }
        Ok(clips)
    }

    /// Writes samples `[from, to)` of the mix of the clips `only`, interleaved, over the start of the file `out`. For
    /// signals read once: nothing is measured or remembered.
    pub fn stem(&self, only: &[usize], from: usize, to: usize, out: &str) -> Result<(), String> {
        let (to, ch) = (to.min(self.len()), self.job.channels());
        let first = from / BLOCK;
        if from >= to {
            return Err("stem: an empty stretch".into());
        }
        let list: Vec<usize> = (first..to.div_ceil(BLOCK)).collect();
        let clips = self.under(Some(only), to.div_ceil(BLOCK))?;
        self.prepare(&clips, &list)?;
        let err = |e: std::io::Error| format!("{out}: {e}");
        let f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(out)
            .map_err(err)?;
        par::map(list.len(), |i| {
            let (b, at) = (list[i], list[i] * BLOCK);
            let under: Vec<usize> = clips[b].iter().map(|c| *c as usize).collect();
            let x = mix::mix(&self.job, &under, at as u64, BLOCK)?;
            let (a, z) = (from.max(at), to.min(at + BLOCK));
            let x: Vec<&[f32]> = x.iter().map(|c| &c[a - at..z - at]).collect();
            let bytes = crate::proc::interleaved(&x);
            files::write_at(&f, &bytes, ((a - from) * ch * 4) as u64).map_err(err)
        })
        .into_iter()
        .collect()
    }

    /// The mix of the clips `only` (indices; None: all), measured.
    pub fn mix(&self, only: Option<&[usize]>) -> Result<Stream, String> {
        let count = (self.len() + TAPS).div_ceil(BLOCK);
        let clips = self.under(only, count)?;
        let keys = (0..count)
            .map(|b| {
                let names: Vec<u128> = clips[b].iter().map(|i| self.clips[*i as usize]).collect();
                hash((self.base, b, names))
            })
            .collect();
        let mut s = Stream {
            keys,
            shift: 0,
            kind: Kind::Mix(clips),
            parts: Vec::new(),
        };
        let named: Vec<(u128, Option<Stretch>)> = (0..count).map(|b| self.known(&s, b)).collect();
        let missing: Vec<usize> = (0..count).filter(|b| named[*b].1.is_none()).collect();
        if let Kind::Mix(clips) = &s.kind {
            self.prepare(clips, &missing)?; // (every decoder at once, before the first block)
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
        let params = Params {
            ceiling_db: p.ceiling_db,
            lookahead_ms: 5.0,
            release_ms: 100.0,
        };
        let chain = Arc::new(Chain::new(self.sr(), 10f64.powf(p.gain_db / 20.0), params));
        let count = chain.blocks((self.len() + TAPS) as u64) as usize;
        let name = hash((
            p.gain_db.to_bits(),
            p.ceiling_db.to_bits(),
            self.job.sample_rate,
        ));
        let ch = self.job.channels();
        let mut state = Arc::new(chain.rest());
        let mut s = Stream {
            keys: Vec::with_capacity(count),
            shift: chain.latency(),
            kind: Kind::Pass(Limiting {
                mix: mix.clone(),
                chain: chain.clone(),
                limited: Vec::with_capacity(count),
                before: Vec::with_capacity(count),
                correction: Correction::new(&p.correction, self.sr(), self.job.length),
            }),
            parts: Vec::with_capacity(count),
        };
        let limited_key = |b: usize, state: &[f64]| {
            let bits: Vec<u64> = state.iter().map(|v| v.to_bits()).collect();
            let under = |b: Option<usize>| b.and_then(|b| mix.keys.get(b)).copied();
            hash((name, b == 0, bits, under(b.checked_sub(1)), under(Some(b))))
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
            let first = b.saturating_sub(1);
            let list: Vec<usize> = (first..(b + n).min(mix.keys.len())).collect();
            let under = self.blocks(mix, &list)?;
            let src = |c: usize, from: i64, to: i64, out: &mut Vec<f32>| {
                copy(&under, (first * BLOCK) as i64, c, from, to, out)
            };
            for (i, l) in chain
                .run(ch, b as u64, n, &state, &src)
                .into_iter()
                .enumerate()
            {
                let key = limited_key(b + i, &state);
                self.pack.put(key, bytes(&l.state));
                self.pack.put(hash(("gains", key)), bytes(&l.gains));
                lock(&self.memory).put(key, Arc::new(l.planar));
                s.limit(key, std::mem::replace(&mut state, Arc::new(l.state)));
            }
            self.measure_ready(&mut s, count)?;
        }
        self.measure_ready(&mut s, count)?;
        Ok(s)
    }

    /// Measures the blocks of a growing pass that can be (a measurement reads into the block after), while their samples
    /// are still in memory.
    fn measure_ready(&self, s: &mut Stream, count: usize) -> Result<(), String> {
        let have = s.keys.len();
        let end = if have == count { count } else { have - 1 };
        let list: Vec<usize> = (s.parts.len()..end).collect();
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
        join(self.sr(), s.parts.iter())
    }

    /// How much the limiter turns a delivery pass down, where it does: 10 ms hop of the output and dB, as the JavaScript
    /// pass reports it when it runs in blocks of a hop (its gain at the end of a block, for the hop the block starts in).
    pub fn reduction(&self, s: &Stream) -> Vec<(u64, f64)> {
        let Kind::Pass(Limiting { limited, chain, .. }) = &s.kind else {
            return Vec::new();
        };
        let hop = chain.hop as u64;
        let mut out = Vec::new();
        let mut step = 0;
        for key in limited {
            let gains = self.pack.get(hash(("gains", *key))).unwrap_or_default();
            for g in numbers(&gains) {
                let from = (step * hop).saturating_sub(s.shift as u64);
                step += 1;
                if g < 1.0 && from < self.job.length {
                    out.push((from / hop, -20.0 * g.log10()));
                }
            }
        }
        out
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

    /// The samples block `b` adds to the measurements: `[from, to)`.
    fn span(&self, s: &Stream, b: usize) -> (usize, usize) {
        let at = |b: usize| (b * BLOCK).saturating_sub(s.shift).min(self.len());
        (at(b), at(b + 1))
    }

    /// The name of a block's measurements, and the measurements when they are remembered.
    fn known(&self, s: &Stream, b: usize) -> (u128, Option<Stretch>) {
        let (from, to) = self.span(s, b);
        let lead = history(self.sr()).min(from);
        let end = (to == self.len()).then_some(to);
        let key = hash(("measured", s.shift, b, s.names(from - lead, to + 1), end));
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
        let (from, to) = self.span(s, b);
        if from == to {
            return Ok(Stretch::default());
        }
        let lead = history(self.sr()).min(from);
        let tail = if to == self.len() { TAPS } else { 0 };
        let x = self.read(s, from - lead, to + tail)?;
        let m = stretch(self.sr(), &self.bank, &x, lead, tail, from as u64);
        let mut v = vec![m.true_peak, m.at as f64, m.sample_peak];
        v.extend_from_slice(&m.energies);
        self.pack.put(self.known(s, b).0, bytes(&v));
        Ok(m)
    }

    /// The samples of blocks, side by side.
    fn blocks(&self, s: &Stream, list: &[usize]) -> Result<Vec<Block>, String> {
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
                self.prepare(clips, &at)?;
                par::map(at.len(), |i| {
                    let b = at[i];
                    let under: Vec<usize> = clips[b].iter().map(|c| *c as usize).collect();
                    let mut x = mix::mix(&self.job, &under, (b * BLOCK) as u64, BLOCK)?;
                    // (nothing plays after the end)
                    let end = self.len().saturating_sub(b * BLOCK).min(BLOCK);
                    x.iter_mut().for_each(|c| c[end..].fill(0.0));
                    Ok(Arc::new(x))
                })
            }
            Kind::Pass(Limiting {
                mix,
                chain,
                limited,
                before,
                correction,
            }) => {
                let mut under: Vec<usize> = at
                    .iter()
                    .flat_map(|b| [b.saturating_sub(1), *b])
                    .filter(|b| *b < mix.keys.len())
                    .collect();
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
                            let first = b.saturating_sub(1);
                            let list: Vec<usize> =
                                (first..=b).filter(|b| *b < mix.keys.len()).collect();
                            let under = self.blocks(mix, &list)?;
                            let src = |c: usize, from: i64, to: i64, out: &mut Vec<f32>| {
                                copy(&under, (first * BLOCK) as i64, c, from, to, out)
                            };
                            let l = chain.run(self.job.channels(), b as u64, 1, &before[b], &src);
                            let x = l.into_iter().next().ok_or("limiter: no block")?;
                            let x = Arc::new(x.planar);
                            lock(&self.memory).put(limited[b], x.clone());
                            x
                        }
                    };
                    if s.keys[b] == limited[b] {
                        return Ok(x);
                    }
                    let mut x = x.to_vec();
                    if let Some(c) = correction {
                        let from = (b * BLOCK) as f64 - s.shift as f64;
                        for i in 0..BLOCK {
                            let k = c.at((from + i as f64).max(0.0));
                            if k != 1.0 {
                                for c in x.iter_mut() {
                                    c[i] = (c[i] as f64 * k) as f32;
                                }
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
        let first = (from + s.shift) / BLOCK;
        let last = (to + s.shift).div_ceil(BLOCK).min(s.keys.len());
        let list: Vec<usize> = (first..last).collect();
        let under = self.blocks(s, &list)?;
        let start = (first * BLOCK) as i64 - s.shift as i64;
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
        let list: Vec<usize> = (0..self.len().div_ceil(BLOCK)).collect();
        for group in list.chunks(GROUP) {
            par::map(group.len(), |i| {
                let from = group[i] * BLOCK;
                let x = self.read(s, from, (from + BLOCK).min(self.len()))?;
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

/// Copies samples `[from, to)` of channel `c` out of consecutive blocks, the first of which starts at `start`.
fn copy(blocks: &[Block], start: i64, c: usize, from: i64, to: i64, out: &mut Vec<f32>) {
    out.clear();
    let mut at = from;
    if at < start {
        out.resize((start.min(to) - at) as usize, 0.0);
        at = start.min(to);
    }
    while at < to {
        let b = ((at - start) / BLOCK as i64) as usize;
        let Some(x) = blocks.get(b).and_then(|b| b.get(c)) else {
            break;
        };
        let i = (at - start) as usize % BLOCK;
        let n = (x.len() - i).min((to - at) as usize);
        out.extend_from_slice(&x[i..i + n]);
        at += n as i64;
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
