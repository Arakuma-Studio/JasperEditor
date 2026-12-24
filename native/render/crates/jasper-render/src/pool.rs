//! Decoder pool with look-ahead. The feeder announces which source frame each output frame needs; needs of one file
//! that share a group of pictures become a *run*, and each run is decoded by a *lane* (a decoder and its thread) ahead
//! of the renderer. Cuts therefore overlap: while one clip is shown the next ones seek and decode their pre-roll.
//!
//! No deadlock: each lane has its own stock of frame buffers, runs are finished in the order of their first need, and
//! before the feeder blocks it tells the lanes (`kick`) to give out what they hold back for reordering.
use crate::cuda::{Buffer, Cuda, HostBuffer, Stream, dev_to_dev, dev_to_host};
use crate::demux::Video;
use crate::error::{Error, Result};
use crate::ff;
use crate::nvdec::{Decoder, Nvdec, Picture, Sink};
use std::collections::{BTreeSet, VecDeque};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    Nv12,
    P016,
    Rgba,
    /// 16-bit integers.
    Rgba16,
}

enum Data {
    Device(Buffer),
    Host(Vec<u8>),
    /// Main memory the GPU reads by itself.
    Pinned(HostBuffer),
}

impl Data {
    /// And whether they are in main memory.
    fn bytes(&self) -> (u64, bool) {
        match self {
            Data::Device(b) => (b.bytes, false),
            Data::Host(v) => (v.len() as u64, true),
            Data::Pinned(v) => (v.len() as u64, true),
        }
    }
}

/// A decoded frame; its memory goes back to the lane when dropped.
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub layout: Layout,
    data: Option<Data>,
    stock: Arc<Stock>,
}

pub enum Pixels<'a> {
    Device(&'a Buffer),
    Host(&'a [u8]),
}

impl Frame {
    pub fn pixels(&self) -> Pixels<'_> {
        match &self.data {
            Some(Data::Device(b)) => Pixels::Device(b),
            Some(Data::Host(v)) => Pixels::Host(v),
            Some(Data::Pinned(v)) => Pixels::Host(v),
            None => Pixels::Host(&[]),
        }
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        if let Some(d) = self.data.take() {
            lock(&self.stock.state).free.push(((self.width, self.height, self.layout), d));
            self.stock.wake.notify_all();
        }
    }
}

type Shape = (u32, u32, Layout);
#[derive(Default)]
struct StockState {
    free: Vec<(Shape, Data)>,
    made: usize,
}
/// The frame buffers of one lane.
struct Stock {
    state: Mutex<StockState>,
    wake: Condvar,
    cfg: Config,
    /// Bytes all lanes hold together: on the GPU, in main memory.
    held: Arc<[AtomicU64; 2]>,
}

impl Stock {
    /// `bytes` of one frame, which lies in main memory if `host`.
    fn take(&self, shape: Shape, bytes: u64, host: bool, cancel: &AtomicBool, make: impl FnOnce() -> Result<Data>) -> Result<Data> {
        let c = &self.cfg;
        let (held, quota) = (&self.held[usize::from(host)], if host { c.host_memory } else { c.memory });
        let limit = if matches!(shape.2, Layout::Rgba | Layout::Rgba16) { c.stock_rgba } else if host { c.stock_host } else { c.stock };
        let mut s = lock(&self.state);
        loop {
            if cancel.load(SeqCst) {
                return Err(cancelled());
            }
            if let Some(i) = s.free.iter().rposition(|f| f.0 == shape) {
                return Ok(s.free.swap_remove(i).1);
            }
            if s.made < c.stock_least.min(limit) || s.made < limit && held.load(SeqCst) + bytes <= quota {
                s.made += 1;
                held.fetch_add(bytes, SeqCst);
                break;
            }
            if let Some(old) = s.free.pop() {
                // Another size: replaced.
                let (n, host) = old.1.bytes();
                self.held[usize::from(host)].fetch_sub(n, SeqCst);
                held.fetch_add(bytes, SeqCst);
                drop(old);
                break;
            }
            s = self.wake.wait(s).unwrap_or_else(PoisonError::into_inner);
        }
        drop(s);
        match make() {
            Ok(d) => {
                let (n, real) = d.bytes();
                if real != host {
                    held.fetch_sub(bytes, SeqCst);
                    self.held[usize::from(real)].fetch_add(n, SeqCst);
                }
                Ok(d)
            }
            Err(e) => {
                lock(&self.state).made -= 1;
                held.fetch_sub(bytes, SeqCst);
                Err(e)
            }
        }
    }
}

fn cancelled() -> Error {
    Error::new("E_CANCELLED", "the render was stopped")
}

/// Something promised by another thread.
pub struct Later<T: ?Sized> {
    value: Mutex<Option<Result<Arc<T>>>>,
    wake: Condvar,
}
/// A promised frame.
pub type Slot = Later<Frame>;

impl<T: ?Sized> Default for Later<T> {
    fn default() -> Self {
        Self { value: Mutex::default(), wake: Condvar::new() }
    }
}

impl<T: ?Sized> Later<T> {
    pub fn put(&self, v: Result<Arc<T>>) {
        lock(&self.value).get_or_insert(v);
        self.wake.notify_all();
    }
    /// It came out badly.
    pub fn failed(&self) -> bool {
        lock(&self.value).as_ref().is_some_and(Result::is_err)
    }
    pub fn wait(&self) -> Result<Arc<T>> {
        let mut v = lock(&self.value);
        loop {
            if let Some(r) = &*v {
                return r.clone();
            }
            v = self.wake.wait(v).unwrap_or_else(PoisonError::into_inner);
        }
    }
}

#[derive(Clone)]
pub enum Media {
    Video(Arc<Video>),
    /// Decoded by ffmpeg from the file itself; the index tells the time of each frame.
    File(Arc<ff::FileSource>),
}

/// Frames per second of the GPU's one decoder, and of a software decoder per thread (1080p H.264, measured).
const GPU_SPEED: u64 = 700;
const CPU_SPEED: u64 = 80;

/// Frames of a file one ffmpeg process decodes before the next one starts beside it.
const FILE_RUN: u32 = 48;

type Need = (u32, Arc<Slot>);
#[derive(Default)]
struct RunState {
    needs: VecDeque<Need>,
    closed: bool,
    kick: bool,
}
struct Run {
    media: Media,
    /// The job it belongs to was stopped.
    cancel: Arc<AtomicBool>,
    /// Frames it will probably still decode: the rest of its group of pictures.
    left: AtomicU64,
    state: Mutex<RunState>,
    wake: Condvar,
}

enum Next {
    Need(Need),
    /// Nothing known yet, but the feeder is waiting: give out what is held back.
    Drain,
    Closed,
}

impl Run {
    fn next(&self, drained: bool) -> Result<Next> {
        let mut s = lock(&self.state);
        loop {
            if self.cancel.load(SeqCst) {
                return Err(cancelled());
            }
            if let Some(n) = s.needs.pop_front() {
                return Ok(Next::Need(n));
            }
            if s.closed {
                return Ok(Next::Closed);
            }
            if s.kick && !drained {
                return Ok(Next::Drain);
            }
            s = self.wake.wait(s).unwrap_or_else(PoisonError::into_inner);
        }
    }
    fn fail(&self, e: &Error) {
        let mut s = lock(&self.state);
        s.closed = true;
        s.needs.drain(..).for_each(|n| n.1.put(Err(e.clone())));
    }
}

/// Work shared by the lanes of one engine.
#[derive(Default)]
struct Queue {
    runs: Mutex<VecDeque<(Arc<Run>, Vec<Need>)>>,
    wake: Condvar,
    /// Lanes without work, and frames still to decode (for the choice of the engine).
    idle: AtomicUsize,
    backlog: AtomicU64,
}

#[derive(Debug, Clone, Copy)]
pub struct Config {
    /// Most GPU decoder lanes.
    pub gpu_lanes: usize,
    /// Software decoder lanes working next to the GPU (0 = only what the GPU cannot decode).
    pub cpu_lanes: usize,
    pub cpu_threads: u32,
    /// Decoded frames each lane may hold: 4:2:0 pictures on the GPU, in main memory, and RGBA ones from ffmpeg. A software
    /// lane is slower than the renderer, so it has to be well ahead: a whole group of pictures.
    pub stock: usize,
    pub stock_host: usize,
    pub stock_rgba: usize,
    pub stock_least: usize,
    /// GPU memory for the decoded frames of all lanes; beyond it a lane gets `stock_least` frames.
    pub memory: u64,
    /// The same in main memory.
    pub host_memory: u64,
}

struct Shared {
    cuda: Option<(Arc<Cuda>, Arc<Nvdec>)>,
    gpu: Queue,
    cpu: Queue,
    /// The pool ends.
    over: Arc<AtomicBool>,
    held: Arc<[AtomicU64; 2]>,
    open: Mutex<usize>,
    closed: Condvar,
    cfg: Config,
    /// Frames sent to a decoder, frames shown, seeks (for the report).
    decoded: AtomicU64,
    wanted: AtomicU64,
    runs: AtomicU64,
}

impl Shared {
    /// One more frame of `run` was decoded.
    fn count(&self, run: &Run, gpu: bool) {
        self.decoded.fetch_add(1, SeqCst);
        if run.left.fetch_update(SeqCst, SeqCst, |l| l.checked_sub(1)).is_ok() {
            (if gpu { &self.gpu } else { &self.cpu }).backlog.fetch_sub(1, SeqCst);
        }
    }
}

struct Active {
    source: usize,
    run: Arc<Run>,
    first: u32,
    last: u32,
    slot: Arc<Slot>,
    used: u64,
}

pub struct Pool {
    shared: Arc<Shared>,
    media: Vec<Media>,
    active: Vec<Active>,
    lanes: Vec<JoinHandle<()>>,
    made: (usize, usize),
    cancel: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct Stats {
    pub decoded: u64,
    pub wanted: u64,
    pub runs: u64,
    pub gpu_lanes: usize,
    pub cpu_lanes: usize,
}

impl Pool {
    pub fn new(cuda: Option<(Arc<Cuda>, Arc<Nvdec>)>, cfg: Config) -> Self {
        let shared = Shared { cuda, gpu: Queue::default(), cpu: Queue::default(), over: Arc::default(), held: Arc::default(), open: Mutex::new(0), closed: Condvar::new(), cfg, decoded: AtomicU64::new(0), wanted: AtomicU64::new(0), runs: AtomicU64::new(0) };
        Self { shared: Arc::new(shared), media: vec![], active: vec![], lanes: vec![], made: (0, 0), cancel: Arc::default() }
    }

    pub fn decoder(&self) -> Option<(Arc<Cuda>, Arc<Nvdec>)> {
        self.shared.cuda.clone()
    }

    /// Starts another job: its files are added anew, the decoders stay. `cancel` stops it at any time.
    pub fn begin(&mut self, cancel: Arc<AtomicBool>) {
        self.end();
        self.media.clear();
        self.cancel = cancel;
        for n in [&self.shared.decoded, &self.shared.wanted, &self.shared.runs] {
            n.store(0, SeqCst);
        }
    }

    /// Adds a file; returns its number for `need`.
    pub fn add(&mut self, m: Media) -> usize {
        self.media.push(m);
        self.media.len() - 1
    }

    pub fn stats(&self) -> Stats {
        let s = &self.shared;
        Stats { decoded: s.decoded.load(SeqCst), wanted: s.wanted.load(SeqCst), runs: s.runs.load(SeqCst), gpu_lanes: self.made.0, cpu_lanes: self.made.1 }
    }

    /// Announces that output frame `time` (never decreasing) shows `frame` of media `source`. `inputs`: how many
    /// different frames this output frame needs.
    pub fn need(&mut self, source: usize, frame: u32, time: u64, inputs: usize) -> Result<Arc<Slot>> {
        let media = self.media.get(source).ok_or_else(|| Error::new("E_INTERNAL", "unknown media"))?.clone();
        let near = self.active.iter().enumerate().filter(|(_, a)| a.source == source && a.last <= frame).max_by_key(|(_, a)| a.last).map(|(i, _)| i);
        if let Some(i) = near {
            let a = &mut self.active[i];
            if a.last == frame {
                a.used = time;
                return Ok(a.slot.clone());
            }
            let same = match &media {
                // A key frame in between: another lane can start there at no extra cost.
                Media::Video(v) => v.key_before(frame) <= v.order[a.last as usize],
                // Several ffmpeg processes share a long stretch.
                Media::File(_) => frame - a.last < 60 && frame - a.first < FILE_RUN,
            };
            let mut s = lock(&a.run.state);
            if same && !s.closed {
                let slot = Arc::new(Slot::default());
                s.needs.push_back((frame, slot.clone()));
                s.kick = false;
                drop(s);
                a.run.wake.notify_all();
                (a.last, a.slot, a.used) = (frame, slot.clone(), time);
                self.shared.wanted.fetch_add(1, SeqCst);
                return Ok(slot);
            }
            drop(s);
            let a = self.active.swap_remove(i);
            close(&a.run);
        }
        self.make_room(time, inputs)?;
        let cost = match &media {
            Media::Video(v) => v.group(frame).into(),
            Media::File(_) => FILE_RUN.into(),
        };
        let slot = Arc::new(Slot::default());
        let run = Arc::new(Run { media: media.clone(), cancel: self.cancel.clone(), left: AtomicU64::new(cost), state: Mutex::new(RunState { needs: VecDeque::from([(frame, slot.clone())]), closed: false, kick: false }), wake: Condvar::new() });
        *lock(&self.shared.open) += 1;
        self.start(run.clone())?;
        self.active.push(Active { source, run, first: frame, last: frame, slot: slot.clone(), used: time });
        self.shared.wanted.fetch_add(1, SeqCst);
        self.shared.runs.fetch_add(1, SeqCst);
        Ok(slot)
    }

    /// Closes runs not used for a while, and waits when every lane is taken.
    fn make_room(&mut self, time: u64, inputs: usize) -> Result<()> {
        self.active.retain(|a| {
            let keep = a.used + 120 >= time;
            if !keep {
                close(&a.run);
            }
            keep
        });
        let cap = (self.shared.cfg.gpu_lanes + self.shared.cfg.cpu_lanes).max(inputs + 1);
        if *lock(&self.shared.open) < cap {
            return Ok(());
        }
        // Everything not shown by this very frame can end: the frames before it are fully announced.
        self.active.retain(|a| {
            if a.used < time {
                close(&a.run);
            }
            a.used >= time
        });
        self.kick();
        let mut open = lock(&self.shared.open);
        while *open >= cap {
            if self.cancel.load(SeqCst) {
                return Err(cancelled());
            }
            open = self.shared.closed.wait(open).unwrap_or_else(PoisonError::into_inner);
        }
        Ok(())
    }

    /// Call before blocking on anything that waits for the renderer.
    pub fn kick(&self) {
        for a in &self.active {
            lock(&a.run.state).kick = true;
            a.run.wake.notify_all();
        }
    }

    fn start(&mut self, run: Arc<Run>) -> Result<()> {
        let s = &self.shared;
        let gpu_ok = s.cuda.is_some() && matches!(run.media, Media::Video(_));
        let to_gpu = gpu_ok && {
            // The engine that would be done first; software lanes only join in hybrid mode.
            let cost = run.left.load(SeqCst);
            let time = |waiting: u64, lanes: u64, speed: u64| (waiting + cost).max(cost * lanes) * 1_000_000 / (lanes * speed);
            let (g, c) = (s.gpu.backlog.load(SeqCst), s.cpu.backlog.load(SeqCst));
            s.cfg.cpu_lanes == 0 || time(g, 1, GPU_SPEED) <= time(c, s.cfg.cpu_lanes as u64, CPU_SPEED * u64::from(s.cfg.cpu_threads))
        };
        let q = if to_gpu { &s.gpu } else { &s.cpu };
        q.backlog.fetch_add(run.left.load(SeqCst), SeqCst);
        lock(&q.runs).push_back((run, vec![]));
        q.wake.notify_one();
        self.lane(to_gpu)
    }

    /// Starts a lane when none is idle.
    fn lane(&mut self, gpu: bool) -> Result<()> {
        let s = &self.shared;
        let q = if gpu { &s.gpu } else { &s.cpu };
        if q.idle.load(SeqCst) >= lock(&q.runs).len() {
            return Ok(());
        }
        let sh = s.clone();
        let stock = Arc::new(Stock { state: Mutex::default(), wake: Condvar::new(), cfg: s.cfg, held: s.held.clone() });
        self.lanes.push(std::thread::Builder::new().name(if gpu { "decode-gpu" } else { "decode-cpu" }.into()).spawn(move || lane(&sh, gpu, &stock))?);
        if gpu { self.made.0 += 1 } else { self.made.1 += 1 }
        Ok(())
    }

    /// No more needs will come.
    pub fn end(&mut self) {
        self.active.drain(..).for_each(|a| close(&a.run));
    }

    pub fn wake_all(&self) {
        self.shared.gpu.wake.notify_all();
        self.shared.cpu.wake.notify_all();
        self.shared.closed.notify_all();
        self.active.iter().for_each(|a| a.run.wake.notify_all());
    }
}

fn close(run: &Run) {
    lock(&run.state).closed = true;
    run.wake.notify_all();
}

impl Drop for Pool {
    fn drop(&mut self) {
        self.end();
        self.cancel.store(true, SeqCst);
        self.shared.over.store(true, SeqCst);
        // A lane may be about to wait: repeat until all have seen the flag.
        while self.lanes.iter().any(|l| !l.is_finished()) {
            self.wake_all();
            std::thread::park_timeout(std::time::Duration::from_millis(2));
        }
        self.lanes.drain(..).for_each(|l| {
            let _ = l.join();
        });
    }
}

struct LaneSink {
    cuda: Arc<Cuda>,
    stock: Arc<Stock>,
    cancel: Arc<AtomicBool>,
    expected: VecDeque<Need>,
}

impl Sink for LaneSink {
    fn wants(&mut self, ts: i64) -> bool {
        // A frame the decoder never gave out is reported on its slot.
        while self.expected.front().is_some_and(|n| (n.0 as i64) < ts) {
            if let Some(n) = self.expected.pop_front() {
                n.1.put(Err(missing(n.0)));
            }
        }
        self.expected.front().is_some_and(|n| n.0 as i64 == ts)
    }
    fn picture(&mut self, p: &Picture, stream: &Stream) -> Result<()> {
        let layout = if p.deep { Layout::P016 } else { Layout::Nv12 };
        let (width, rows) = (p.width as usize * if p.deep { 2 } else { 1 }, p.height as usize * 3 / 2);
        let mut data = self.stock.take((p.width, p.height, layout), (width * rows) as u64, false, &self.cancel, || match self.cuda.alloc_pitch(width, rows) {
            // The card is full: this frame waits in main memory.
            Err(e) if e.code == "E_GPU_MEMORY" => self.cuda.alloc_host(width * rows).map(Data::Pinned),
            r => r.map(Data::Device),
        })?;
        let copy = match &mut data {
            Data::Device(b) => dev_to_dev(p.ptr, p.pitch, b.ptr, b.pitch, width, rows),
            Data::Pinned(b) => dev_to_host(p.ptr, p.pitch, b, width, rows),
            Data::Host(b) => dev_to_host(p.ptr, p.pitch, b, width, rows),
        };
        self.cuda.copy(&copy, Some(stream))?;
        // The renderer reads the buffer from another stream.
        stream.sync()?;
        let f = Frame { width: p.width, height: p.height, layout, data: Some(data), stock: self.stock.clone() };
        if let Some(n) = self.expected.pop_front() {
            n.1.put(Ok(Arc::new(f)));
        }
        Ok(())
    }
}

fn missing(frame: u32) -> Error {
    Error::new("E_MEDIA_INVALID", format!("frame {frame} of a source could not be decoded"))
}

fn lane(s: &Arc<Shared>, gpu: bool, stock: &Arc<Stock>) {
    let q = if gpu { &s.gpu } else { &s.cpu };
    let mut decoder: Option<(crate::demux::Codec, Decoder<LaneSink>)> = None;
    loop {
        let (run, carried) = {
            let mut runs = lock(&q.runs);
            q.idle.fetch_add(1, SeqCst);
            let r = loop {
                if let Some(r) = runs.pop_front() {
                    break Some(r);
                }
                if s.over.load(SeqCst) {
                    break None;
                }
                runs = q.wake.wait(runs).unwrap_or_else(PoisonError::into_inner);
            };
            q.idle.fetch_sub(1, SeqCst);
            match r {
                Some(r) => r,
                None => return,
            }
        };
        let r = match &run.media {
            Media::Video(v) if gpu => gpu_run(s, v, &run, stock, &mut decoder),
            Media::Video(v) => cpu_run(s, v, &run, carried, stock),
            Media::File(f) => file_run(s, f, &run, stock),
        };
        q.backlog.fetch_sub(run.left.swap(0, SeqCst), SeqCst);
        if let Err(e) = r {
            let held: Vec<Need> = decoder.take().map(|mut d| d.1.sink().expected.drain(..).collect()).unwrap_or_default();
            // No room for a decoder is no reason to stop either: the software one gives the same bits.
            let full = e.code == "E_GPU_MEMORY" && matches!(&run.media, Media::Video(v) if matches!(v.codec, crate::demux::Codec::H264 | crate::demux::Codec::Hevc));
            if gpu && (e.code == "E_MEDIA_UNSUPPORTED" || full) {
                // The software decoder takes over; the frames promised so far come from it.
                lock(&s.cpu.runs).push_back((run, held));
                s.cpu.wake.notify_one();
                if s.cpu.idle.load(SeqCst) == 0 {
                    // No software lane yet: this thread becomes one.
                    return lane(s, false, stock);
                }
                continue;
            }
            held.into_iter().for_each(|n| n.1.put(Err(e.clone())));
            run.fail(&e);
        }
        *lock(&s.open) -= 1;
        s.closed.notify_all();
    }
}

fn gpu_run(s: &Shared, v: &Arc<Video>, run: &Run, stock: &Arc<Stock>, dec: &mut Option<(crate::demux::Codec, Decoder<LaneSink>)>) -> Result<()> {
    let Some((cuda, nvdec)) = &s.cuda else { return Err(Error::new("E_INTERNAL", "no GPU")) };
    if dec.as_ref().is_none_or(|d| d.0 != v.codec) {
        let sink = LaneSink { cuda: cuda.clone(), stock: stock.clone(), cancel: run.cancel.clone(), expected: VecDeque::new() };
        *dec = Some((v.codec, Decoder::new(nvdec, v.codec, sink)?));
    }
    let Some((_, d)) = dec else { return Err(Error::new("E_INTERNAL", "no decoder")) };
    d.sink().cancel = run.cancel.clone();
    // Next sample to feed; None = the decoder must start at a key frame.
    let mut at: Option<u32> = None;
    // Display number of the key frame it started at: leading pictures before it cannot be decoded.
    let mut from = 0;
    let mut buf = Vec::new();
    loop {
        let drained = d.sink().expected.is_empty();
        let need = match run.next(drained)? {
            Next::Need(n) => n,
            Next::Drain | Next::Closed if at.is_some() => {
                d.flush()?;
                at = None;
                while let Some(n) = d.sink().expected.pop_front() {
                    n.1.put(Err(missing(n.0)));
                }
                continue;
            }
            Next::Closed => return Ok(()),
            Next::Drain => continue,
        };
        let frame = need.0;
        let last = v.order[frame as usize];
        d.sink().expected.push_back(need);
        let key = v.key_before(frame);
        let mut p = match at {
            Some(p) if p >= key => p,
            Some(_) => {
                d.flush()?;
                from = v.frame_of[key as usize];
                key
            }
            None => {
                from = v.frame_of[key as usize];
                key
            }
        };
        while p <= last {
            if run.cancel.load(SeqCst) {
                return Err(cancelled());
            }
            if v.samples[p as usize].key {
                buf.extend_from_slice(&v.headers);
            }
            let reference = v.read(p, &mut buf)?;
            let shown = v.frame_of[p as usize];
            // Pictures nothing refers to and nobody shows are not decoded at all.
            if shown >= from && (reference || shown > frame || d.sink().expected.iter().any(|n| n.0 == shown)) {
                d.feed(&buf, shown as i64)?;
                s.count(run, true);
            }
            buf.clear();
            p += 1;
        }
        at = Some(p.max(at.unwrap_or(0)));
    }
}

fn host_frame(s: &Shared, cancel: &AtomicBool, stock: &Arc<Stock>, size: (u32, u32), layout: Layout, bytes: usize, fill: impl FnOnce(&mut [u8]) -> Result<bool>) -> Result<Option<Arc<Frame>>> {
    let data = stock.take((size.0, size.1, layout), bytes as u64, true, cancel, || match &s.cuda {
        Some((c, _)) => c.alloc_host(bytes).map(Data::Pinned),
        None => Ok(Data::Host(vec![0; bytes])),
    })?;
    let mut f = Frame { width: size.0, height: size.1, layout, data: Some(data), stock: stock.clone() };
    let filled = match &mut f.data {
        Some(Data::Host(v)) => fill(v)?,
        Some(Data::Pinned(v)) => fill(v)?,
        _ => false,
    };
    if !filled {
        return Ok(None);
    }
    Ok(Some(Arc::new(f)))
}

/// Software decoding: one ffmpeg per stretch between seeks, fed by this thread and read by another.
fn cpu_run(s: &Shared, v: &Arc<Video>, run: &Run, carried: Vec<Need>, stock: &Arc<Stock>) -> Result<()> {
    #[derive(Default)]
    struct Fed {
        /// Display numbers of the pictures inside the decoder that will still come out.
        inside: BTreeSet<u32>,
        expected: VecDeque<Need>,
    }
    let size = (v.width & !1, v.height & !1);
    let bytes = size.0 as usize * size.1 as usize * 3 / 2;
    let mut carried = VecDeque::from(carried);
    let mut waiting: Option<Need> = None;
    loop {
        let first = match waiting.take().or_else(|| carried.pop_front()) {
            Some(n) => n,
            None => match run.next(true)? {
                Next::Need(n) => n,
                Next::Closed => return Ok(()),
                Next::Drain => continue,
            },
        };
        // The pre-roll is read first: its size tells ffmpeg how many frames not to send.
        let (key, frame) = (v.key_before(first.0), first.0);
        let from = v.frame_of[key as usize];
        let last = v.order[frame as usize];
        let mut data = v.headers.clone();
        let mut fed = Fed::default();
        let mut skip = 0;
        for p in key..=last {
            let (start, f) = (data.len(), v.frame_of[p as usize]);
            // Leading pictures of an open group refer to frames before the key frame: the decoder drops them.
            if f < from || !v.read(p, &mut data)? && f < frame {
                data.truncate(start);
                continue;
            }
            s.count(run, false);
            if f < frame {
                skip += 1;
            } else {
                fed.inside.insert(f);
            }
        }
        fed.expected.push_back(first);
        let mut dec = ff::UnitDecoder::start(v.codec, skip, s.cfg.cpu_threads)?;
        let (Some(mut input), Some(mut output)) = (dec.input.take(), dec.output.take()) else { return Err(Error::new("E_FFMPEG", "ffmpeg without pipes")) };
        let fed = Mutex::new(fed);
        std::thread::scope(|sc| -> Result<()> {
            let reader = sc.spawn(|| -> Result<()> {
                loop {
                    let f = host_frame(s, &run.cancel, stock, size, Layout::Nv12, bytes, |b| match output.read_exact(b) {
                        Ok(()) => Ok(true),
                        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(false),
                        Err(e) => Err(e.into()),
                    })?;
                    let Some(f) = f else { return Ok(()) };
                    let mut st = lock(&fed);
                    let Some(shown) = st.inside.pop_first() else { return Err(Error::new("E_FRAME_ORDER", "the decoder gave out too many frames")) };
                    while st.expected.front().is_some_and(|n| n.0 < shown) {
                        if let Some(n) = st.expected.pop_front() {
                            n.1.put(Err(missing(n.0)));
                        }
                    }
                    if st.expected.front().is_some_and(|n| n.0 == shown) {
                        if let Some(n) = st.expected.pop_front() {
                            n.1.put(Ok(f));
                        }
                    }
                }
            });
            let mut feed = || -> Result<Option<Need>> {
                input.write_all(&data)?;
                let mut p = last + 1;
                loop {
                    let need = match carried.pop_front().map_or_else(|| run.next(lock(&fed).expected.is_empty()), |n| Ok(Next::Need(n)))? {
                        Next::Need(n) => n,
                        Next::Drain | Next::Closed => return Ok(None),
                    };
                    let last = v.order[need.0 as usize];
                    if v.key_before(need.0) > p {
                        return Ok(Some(need));
                    }
                    let frame = need.0;
                    lock(&fed).expected.push_back(need);
                    while p <= last {
                        data.clear();
                        if v.samples[p as usize].key {
                            data.extend_from_slice(&v.headers);
                        }
                        let reference = v.read(p, &mut data)?;
                        let f = v.frame_of[p as usize];
                        let mut st = lock(&fed);
                        if f >= from && (reference || f >= frame || st.expected.iter().any(|n| n.0 == f)) {
                            st.inside.insert(f);
                            drop(st);
                            s.count(run, false);
                            input.write_all(&data)?;
                        }
                        p += 1;
                    }
                }
            };
            let r = feed();
            drop(feed);
            drop(input);
            let read = reader.join().unwrap_or_else(|_| Err(Error::new("E_INTERNAL", "a reader thread panicked")));
            waiting = match (r, read) {
                (Ok(w), Ok(())) => w,
                (Err(e), Ok(())) | (_, Err(e)) => {
                    lock(&fed).expected.drain(..).for_each(|n| n.1.put(Err(e.clone())));
                    return Err(e);
                }
            };
            Ok(())
        })?;
        dec.finish()?;
        let mut st = lock(&fed);
        let (left, first) = (st.inside.len(), st.inside.first().copied());
        st.expected.drain(..).for_each(|n| n.1.put(Err(missing(n.0).detail(format!("software decoder started at {key}, skipped {skip}, kept {left} from {first:?}")))));
    }
}

/// Frames ffmpeg decodes from the file (ProRes, alpha…), as RGBA.
fn file_run(s: &Shared, src: &ff::FileSource, run: &Run, stock: &Arc<Stock>) -> Result<()> {
    let layout = if src.deep { Layout::Rgba16 } else { Layout::Rgba };
    let mut open: Option<(ff::FileReader, u32)> = None;
    loop {
        let need = match run.next(true)? {
            Next::Need(n) => n,
            Next::Closed => return Ok(()),
            Next::Drain => continue,
        };
        if open.as_ref().is_none_or(|o| need.0 < o.1 || need.0 - o.1 > 60) {
            open = Some((src.reader(need.0, s.cfg.cpu_threads)?, need.0));
        }
        let Some((reader, at)) = &mut open else { continue };
        loop {
            let f = host_frame(s, &run.cancel, stock, src.size, layout, src.frame_bytes(), |b| reader.read(b));
            s.count(run, false);
            match f {
                Ok(Some(f)) => {
                    *at += 1;
                    if *at > need.0 {
                        need.1.put(Ok(f));
                        break;
                    }
                }
                Ok(None) => {
                    need.1.put(Err(missing(need.0)));
                    break;
                }
                Err(e) => {
                    need.1.put(Err(e.clone()));
                    return Err(e);
                }
            }
        }
    }
}
