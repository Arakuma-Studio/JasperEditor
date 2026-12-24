//! A whole render: a frame range in, an encoded file out. Threads: the feeder (parses and announces needs), the decoder
//! lanes, this thread (OpenGL), and the encoder's output thread (muxing).
use crate::bakes::{Budget, Pixels, RasterSetup, Shelf};
use crate::cuda::Cuda;
use crate::demux::Video;
use crate::error::{Error, Result};
use crate::ff::{self, FileSource};
use crate::gl::{Context, Device};
use crate::mux::Mp4Writer;
use crate::nvdec::Nvdec;
use crate::nvenc::{Encoder, Nvenc, Settings};
use crate::plan::{Plan, Planner};
use crate::pool::{Config, Later, Media, Pool, Slot, Stats};
use crate::render::{Grown, Job, Picture, Renderer, Timing};
use crate::transport::{self, Alpha, Matrix, Reader, Source, SourceKind, Store, VideoColor};
use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{BufWriter, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, TrySendError, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Instant;

#[derive(Debug, Clone, Copy)]
pub struct Options {
    pub pool: Config,
    /// Frames drawn between two hand-overs to the encoder.
    pub batch: usize,
    /// Output frames announced ahead of the renderer.
    pub window: usize,
    /// `None`: NVIDIA when present, else any OpenGL device.
    pub device: Option<Device>,
    /// Draws what it can instead of refusing a frame (development only).
    pub lenient: bool,
    /// Draws everything and encodes nothing (to measure the rest).
    pub discard: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self { pool: Config { gpu_lanes: 12, cpu_lanes: 0, cpu_threads: 4, stock: 64, stock_rgba: 24 }, batch: 8, window: 384, device: None, lenient: false, discard: false }
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub frames: u64,
    pub seconds: f64,
    pub fps: f64,
    pub renderer: String,
    pub encoder: &'static str,
    pub decode: Stats,
    /// Pictures fetched from producers.
    pub baked: u64,
    pub timing: Timing,
}

/// What the starting process says before the range (chunk 16): everything the frame program leaves to the host.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Setup {
    pub output: PathBuf,
    /// `output` is a folder that gets `f000123.png` for each frame of the range, which may leave frames out.
    #[serde(default)]
    pub stills: bool,
    #[serde(default)]
    pub encoder: Settings,
    /// Arguments of an ffmpeg encoder used when there is no NVENC, e.g. `["-c:v","libopenh264","-b:v","12M"]`.
    #[serde(default)]
    pub fallback_encoder: Vec<String>,
    /// Paths by `mediaId`, and of derived files by `file`.
    #[serde(default)]
    pub media: HashMap<String, PathBuf>,
    #[serde(default)]
    pub files: HashMap<String, PathBuf>,
    /// Draws text, captions and shapes.
    #[serde(default)]
    pub raster: Option<RasterSetup>,
}

enum Message {
    Frame(Box<Announced>),
    /// The picture before it, again.
    Same,
}

struct Announced {
    job: Job,
    /// Pictures still being decoded, by source use.
    video: Vec<(usize, Arc<Slot>)>,
    raw: Vec<(usize, Arc<Later<Pixels>>)>,
}

/// Where the pictures of a source come from.
enum Origin {
    Video(usize, Arc<Video>),
    Image(Arc<Later<Pixels>>),
    Baked(usize),
    Table,
}

/// Reads the range and announces its frames; the channel is the look-ahead window.
struct Feeder<'a> {
    setup: &'a Setup,
    lenient: bool,
    pool: &'a mut Pool,
    gpu: bool,
    origins: Vec<Origin>,
    /// Files already open, with how they are read.
    files: Vec<(PathBuf, Option<VideoColor>, bool, usize, Arc<Video>)>,
    shelf: &'a mut Shelf,
    stills: Vec<JoinHandle<()>>,
    planner: Planner,
    /// Table entries sent already.
    sent: [usize; 4],
    time: u64,
}

impl Feeder<'_> {
    fn run<R: Read>(&mut self, r: &mut Reader<R>, tx: &SyncSender<Result<Message>>) -> Result<()> {
        // A frame waits for the next different one: that tells which results are worth keeping.
        let mut waiting: Option<(transport::Frame, Grown)> = None;
        let mut repeats = 0u32;
        loop {
            let f = r.next()?;
            r.refused.drain(..).for_each(|m| eprintln!("{m}"));
            for b in std::mem::take(&mut r.baked) {
                self.shelf.give(&r.tables.bakes, b);
            }
            for s in std::mem::take(&mut r.stored) {
                self.shelf.store(s)?;
            }
            if f.as_ref().is_some_and(|f| f.same) {
                repeats += 1;
                continue;
            }
            let grown = self.grown(r)?;
            if let Some((now, g)) = waiting.take() {
                let plan = self.planner.plan(&now, f.as_ref());
                let m = Message::Frame(Box::new(self.announce(now, g, plan, &r.tables)?));
                if !self.send(tx, m)? {
                    return Ok(());
                }
                for _ in 0..std::mem::take(&mut repeats) {
                    self.time += 1;
                    if !self.send(tx, Message::Same)? {
                        return Ok(());
                    }
                }
            }
            r.drop_transient();
            match f {
                Some(f) => waiting = Some((f, grown)),
                None => return Ok(()),
            }
        }
    }

    /// False: the renderer has stopped.
    fn send(&mut self, tx: &SyncSender<Result<Message>>, m: Message) -> Result<bool> {
        match tx.try_send(Ok(m)) {
            Ok(()) => Ok(true),
            Err(TrySendError::Full(m)) => {
                self.pool.kick();
                Ok(tx.send(m).is_ok())
            }
            Err(TrySendError::Disconnected(_)) => Ok(false),
        }
    }

    /// The table entries the renderer has not seen, and where their pictures come from.
    fn grown<R: Read>(&mut self, r: &Reader<R>) -> Result<Grown> {
        let t = &r.tables;
        let g = Grown { programs: t.programs[self.sent[0]..].to_vec(), shapes: t.shapes[self.sent[1]..].to_vec(), sources: t.sources[self.sent[2]..].to_vec(), data: t.data[self.sent[3]..].to_vec() };
        self.sent = [t.programs.len(), t.shapes.len(), t.sources.len(), t.data.len()];
        for s in &g.sources {
            let o = self.origin(s)?;
            self.origins.push(o);
        }
        Ok(g)
    }

    fn origin(&mut self, s: &Source) -> Result<Origin> {
        let path = |id: &str, file: Option<&String>| {
            let p = file.map_or_else(|| self.setup.media.get(id), |f| self.setup.files.get(f));
            p.cloned().ok_or_else(|| Error::new("E_MEDIA_MISSING", format!("no file was given for {}", file.map_or(id, String::as_str))))
        };
        match &s.kind {
            SourceKind::Video { media_id, file, color, alpha, deinterlace, store, .. } => {
                if deinterlace.is_some() {
                    return Err(Error::new("E_UNSUPPORTED", "interlaced footage is not deinterlaced by this renderer"));
                }
                let path = path(media_id, file.as_ref())?;
                let deep = *store == Store::Rgba16f && color.bit_depth > 8;
                let video = match self.files.iter().find(|f| f.0 == path) {
                    Some(f) => f.4.clone(),
                    None => Arc::new(Video::open(&path)?),
                };
                // 4:2:0 goes to the GPU; the software decoder next to it gives 8 bits only.
                let planar = *alpha == Alpha::None && color.matrix != Matrix::Rgb && (video.depth == 8 || video.depth > 8 && self.gpu);
                let how = (!planar).then_some(*color);
                if let Some(f) = self.files.iter().find(|f| f.0 == path && f.1 == how && (planar || f.2 == deep)) {
                    return Ok(Origin::Video(f.3, video));
                }
                let id = self.pool.add(if planar {
                    Media::Video(video.clone())
                } else {
                    Media::File(Arc::new(FileSource { path: path.clone(), size: (video.width, video.height), deep, color: how, index: Some(video.clone()) }))
                });
                self.files.push((path, how, deep, id, video.clone()));
                Ok(Origin::Video(id, video))
            }
            SourceKind::Image { media_id } => {
                let f = FileSource { path: path(media_id, None)?, size: (s.width, s.height), deep: false, color: None, index: None };
                let later = Arc::new(Later::default());
                let l = later.clone();
                self.stills.retain(|t| !t.is_finished());
                if self.stills.len() >= 8 {
                    let _ = self.stills.remove(0).join();
                }
                self.stills.push(std::thread::Builder::new().name("still".into()).spawn(move || l.put(f.picture()))?);
                Ok(Origin::Image(later))
            }
            SourceKind::Baked { bake, .. } => Ok(Origin::Baked(*bake)),
            _ => Ok(Origin::Table),
        }
    }

    fn announce(&mut self, mut frame: transport::Frame, grown: Grown, plan: Plan, tables: &transport::Tables) -> Result<Announced> {
        let inputs = plan.sources.iter().filter(|s| **s).count();
        let (mut pictures, mut video, mut raw) = (vec![Picture::None; frame.sources.len()], vec![], vec![]);
        for (i, u) in frame.sources.iter_mut().enumerate().filter(|x| plan.sources[x.0]) {
            match &self.origins[u.source] {
                Origin::Video(id, v) => {
                    let f = v.frame_at(u.time, u.at);
                    video.push((i, self.pool.need(*id, f, self.time, inputs)?));
                }
                Origin::Image(l) => raw.push((i, l.clone())),
                Origin::Baked(bake) => match self.shelf.picture(&tables.bakes, *bake, u.index.cast_unsigned()) {
                    Ok((index, p)) => {
                        u.index = index.cast_signed();
                        raw.push((i, p));
                    }
                    Err(e) if self.lenient => {
                        eprintln!("frame {}: {e}", frame.frame);
                        pictures[i] = Picture::Absent;
                    }
                    Err(mut e) => {
                        e.message = format!("frame {}: {}", frame.frame, e.message);
                        return Err(e);
                    }
                },
                Origin::Table => {}
            }
        }
        self.time += 1;
        Ok(Announced { job: Job { grown, frame, plan, pictures }, video, raw })
    }
}

enum Out {
    Nvenc(Encoder, Arc<Mutex<Option<Mp4Writer>>>),
    Ffmpeg(ff::FileWriter, Vec<u8>),
    /// Pictures being compressed, a few at a time.
    Stills(PathBuf, VecDeque<JoinHandle<Result<()>>>),
    Nothing,
}

pub fn render(input: &mut (dyn Read + Send), opt: &Options) -> Result<Report> {
    let mut reader = Reader::new(input)?;
    let setup = reader.setup.take().ok_or_else(|| Error::new("E_JOB_INVALID", "the setup chunk is missing"))?;
    let setup: Setup = serde_json::from_slice(&setup).map_err(|e| Error::new("E_JOB_INVALID", format!("setup: {e}")))?;
    reader.sparse = setup.stills;
    reader.lenient = opt.lenient;
    let h = reader.header.clone();
    let (size, fps) = ((h.width, h.height), (h.fps.num, h.fps.den));
    if h.width % 2 != 0 || h.height % 2 != 0 || h.width < 64 || h.height < 64 || h.width > 8192 || h.height > 8192 {
        return Err(Error::new("E_JOB_INVALID", format!("output size {}x{} is out of range", h.width, h.height)));
    }

    let cuda = match opt.device {
        None | Some(Device::Cuda(_)) => match Cuda::open(if let Some(Device::Cuda(o)) = opt.device { o } else { 0 }) {
            Ok(c) => Some(c),
            Err(e) if opt.device.is_none() => {
                eprintln!("{e}: rendering without NVIDIA");
                None
            }
            Err(e) => return Err(e),
        },
        _ => None,
    };
    let device = opt.device.unwrap_or(if cuda.is_some() { Device::Cuda(0) } else { Device::Any });
    let cx = Context::new(device)?;
    let renderer_name = format!("{} ({})", cx.renderer, cx.version);
    let mut r = Renderer::new(cx, cuda.as_ref(), size, setup.stills)?;
    let nvdec = cuda.as_ref().map(|c| Nvdec::open(c).map(|d| (c.clone(), d))).transpose()?;

    let mut out = match cuda.as_ref().map(Nvenc::open) {
        _ if opt.discard => Out::Nothing,
        _ if setup.stills => Out::Stills(setup.output.clone(), VecDeque::new()),
        Some(Ok(nv)) => {
            let writer = Arc::new(Mutex::new(None::<Mp4Writer>));
            let w = writer.clone();
            let e = Encoder::new(&nv, h.width, h.height, fps, &setup.encoder, move |p| match &mut *w.lock().unwrap_or_else(PoisonError::into_inner) {
                Some(w) => w.packet(p.data, p.ts, p.key),
                None => Err(Error::new("E_INTERNAL", "no output file")),
            })?;
            *writer.lock().unwrap_or_else(PoisonError::into_inner) = Some(Mp4Writer::create(&setup.output, setup.encoder.codec()?, size, fps, e.headers.clone())?);
            Out::Nvenc(e, writer)
        }
        _ if setup.fallback_encoder.is_empty() => return Err(Error::new("E_NO_ENCODER", "no NVENC and the setup names no fallback encoder")),
        _ => Out::Ffmpeg(ff::FileWriter::create(&setup.output, size, fps, &setup.fallback_encoder)?, vec![]),
    };
    let encoder = match out {
        Out::Nvenc(..) => "nvenc",
        Out::Ffmpeg(..) => "ffmpeg",
        Out::Stills(..) => "png",
        Out::Nothing => "none",
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let batch = opt.batch.clamp(1, 16);
    // Two batches of one source can be alive at once; with fewer buffers the renderer would wait for itself.
    let cfg = Config { stock: opt.pool.stock.max(2 * batch + 2), stock_rgba: opt.pool.stock_rgba.max(2 * batch + 2), gpu_lanes: opt.pool.gpu_lanes.max(1), ..opt.pool };
    let mut pool = Pool::new(nvdec, cfg, cancel.clone());
    let mut shelf = Shelf::new(setup.raster.clone());
    let budget = shelf.budget.clone();
    let start = Instant::now();
    let mut time = Timing::default();
    let (tx, rx) = sync_channel::<Result<Message>>(opt.window.max(1));
    let (count, stats) = std::thread::scope(|sc| -> Result<(u64, Stats)> {
        let feeder = sc.spawn(|| {
            let tx = tx;
            let mut feeder = Feeder { setup: &setup, lenient: opt.lenient, gpu: cuda.is_some(), pool: &mut pool, origins: vec![], files: vec![], shelf: &mut shelf, stills: vec![], planner: Planner::default(), sent: [0; 4], time: 0 };
            let end = feeder.run(&mut reader, &tx);
            for t in feeder.stills {
                let _ = t.join();
            }
            if let Err(e) = end {
                pool.kick();
                let _ = tx.send(Err(e));
            }
            pool.end();
            // The pool ends (and joins its lanes) with this thread, once the renderer has taken everything.
            drop(tx);
            pool
        });
        let r = draw_all(&mut r, &rx, &mut out, batch, &mut time, &budget);
        if r.is_err() {
            cancel.store(true, SeqCst);
        }
        drop(rx);
        let pool = feeder.join().map_err(|_| Error::new("E_INTERNAL", "the feeder panicked"))?;
        Ok((r?, pool.stats()))
    })?;
    match out {
        Out::Nvenc(e, w) => {
            e.finish()?;
            let w = w.lock().unwrap_or_else(PoisonError::into_inner).take();
            let n = w.map_or(Ok(0), Mp4Writer::finish)?;
            if n != count {
                return Err(Error::new("E_FRAME_ORDER", format!("{n} frames written instead of {count}")));
            }
        }
        Out::Ffmpeg(w, _) => w.finish()?,
        Out::Stills(_, writing) => writing.into_iter().try_for_each(|t| t.join().map_err(|_| Error::new("E_INTERNAL", "a picture writer panicked"))?)?,
        Out::Nothing => {}
    }
    let seconds = start.elapsed().as_secs_f64();
    Ok(Report { frames: count, seconds, fps: count as f64 / seconds, renderer: renderer_name, encoder, decode: stats, baked: shelf.made(), timing: time })
}

/// An opaque sRGB picture, whole or not at all.
fn write_png(path: &Path, size: (u32, u32), rgba: &[u8]) -> Result<()> {
    let rgb: Vec<u8> = rgba.chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]]).collect();
    let part = path.with_extension("part");
    let fail = |e: png::EncodingError| Error::new("E_IO", format!("cannot write a picture: {e}"));
    let mut e = png::Encoder::new(BufWriter::new(File::create(&part)?), size.0, size.1);
    e.set_color(png::ColorType::Rgb);
    e.set_compression(png::Compression::Fast);
    e.write_header().and_then(|mut w| w.write_image_data(&rgb).and_then(|()| w.finish())).map_err(fail)?;
    Ok(std::fs::rename(&part, path)?)
}

/// Waits for the pictures of an announced frame.
fn ready(m: Message, budget: &Budget) -> Result<Option<Job>> {
    let Message::Frame(a) = m else { return Ok(None) };
    let Announced { mut job, video, raw } = *a;
    for (i, s) in video {
        job.pictures[i] = Picture::Video(s.wait()?);
    }
    if !raw.is_empty() {
        budget.hurry(true);
        for (i, s) in raw {
            job.pictures[i] = Picture::Raw(s.wait()?);
        }
        budget.hurry(false);
    }
    Ok(Some(job))
}

fn draw_all(r: &mut Renderer, rx: &Receiver<Result<Message>>, out: &mut Out, batch: usize, time: &mut Timing, budget: &Budget) -> Result<u64> {
    let mut count = 0u64;
    loop {
        let t = Instant::now();
        // Whatever is announced already, up to a batch: waiting for more could wait for ourselves.
        let mut list = Vec::with_capacity(batch);
        match rx.recv() {
            Ok(p) => list.push(p?),
            Err(_) => return Ok(count),
        }
        while list.len() < batch {
            match rx.try_recv() {
                Ok(p) => list.push(p?),
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => break,
            }
        }
        let mut jobs = list.into_iter().map(|m| ready(m, budget)).collect::<Result<Vec<_>>>()?;
        time.decode_wait += t.elapsed().as_secs_f64();
        r.batch(&mut jobs, time)?;
        let n = jobs.len();
        let numbers: Vec<i32> = jobs.iter().flatten().map(|j| j.frame.frame).collect();
        drop(jobs);
        match out {
            Out::Nvenc(e, _) => {
                let t = Instant::now();
                let slots = (0..n).map(|_| e.acquire()).collect::<Result<Vec<_>>>()?;
                let t2 = Instant::now();
                let to: Vec<_> = slots.iter().map(|s| (s.1, s.2)).collect();
                r.copy_out(&to, e.stream())?;
                let t3 = Instant::now();
                for (i, s) in slots.iter().enumerate() {
                    e.submit(s.0, count + i as u64)?;
                }
                time.encode_wait += (t2 - t).as_secs_f64() + t3.elapsed().as_secs_f64();
                time.download += (t3 - t2).as_secs_f64();
                count += n as u64;
            }
            Out::Stills(dir, writing) => {
                if numbers.len() != n {
                    return Err(Error::new("E_JOB_INVALID", "a repeated frame among single pictures"));
                }
                for (i, number) in numbers.iter().enumerate() {
                    let mut rgba = Vec::new();
                    r.read_back(i, &mut rgba)?;
                    let (path, size) = (dir.join(format!("f{number:06}.png")), r.size());
                    if writing.len() >= 8 {
                        if let Some(t) = writing.pop_front() {
                            t.join().map_err(|_| Error::new("E_INTERNAL", "a picture writer panicked"))??;
                        }
                    }
                    writing.push_back(std::thread::Builder::new().name("png".into()).spawn(move || write_png(&path, size, &rgba))?);
                    count += 1;
                }
            }
            Out::Nothing => {
                r.wait_idle();
                count += n as u64;
            }
            Out::Ffmpeg(w, buf) => {
                for i in 0..n {
                    let t = Instant::now();
                    r.read_back(i, buf)?;
                    time.download += t.elapsed().as_secs_f64();
                    let t = Instant::now();
                    w.frame(buf)?;
                    time.encode_wait += t.elapsed().as_secs_f64();
                    count += 1;
                }
            }
        }
    }
}
