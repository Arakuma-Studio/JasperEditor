//! A whole render: a frame range in, encoded files or pictures out. Threads: the feeder (parses and announces needs), the
//! decoder lanes, this thread (OpenGL), and the encoder's output thread (muxing). A `Machine` keeps the GPU, its decoders,
//! compiled programs and open files from one job to the next.
use crate::bakes::{Budget, Pixels, RasterSetup, Shelf};
use crate::color::OutputColor;
use crate::cuda::Cuda;
use crate::demux::Video;
use crate::error::{with_patience, Error, Result};
use crate::ff::FileSource;
use crate::gl::yuv::{Form, Planes};
use crate::gl::{Context, Device};
use crate::nvdec::Nvdec;
use crate::nvenc::{Encoder, Nvenc, Settings};
use crate::output::{Cuts, Files, Out, Piped, StillFormat, still};
use crate::plan::{Plan, Planner};
use crate::pool::{Config, Later, Media, Pool, Slot, Stats};
use crate::render::{Grown, Job, Picture, Renderer, Timing};
use crate::transport::{self, Alpha, Matrix, Reader, Source, SourceKind, Store, VideoColor};
use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, TrySendError, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Instant, SystemTime};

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
    /// GPU memory for pictures: half for passes, a fifth for stills and text, the rest for decoded frames.
    pub memory: u64,
    /// Machines like this one that may work at the same time.
    pub machines: usize,
}

/// What a machine takes besides `Options::memory` (contexts, decoders, the encoder), and what it leaves to others, measured
/// with 1080p footage. It uses about three quarters of `memory` at its peak.
const FIXED: u64 = 1700 << 20;
const SPARE: u64 = 300 << 20;
const LEAST: u64 = 512 << 20;

impl Options {
    /// Less memory and fewer decoders when the card has not enough left.
    fn within(mut self, free: u64) -> Self {
        let room = (free / self.machines.max(1) as u64).saturating_sub(FIXED + SPARE) * 4 / 3;
        if room < self.memory {
            self.memory = room.clamp(LEAST.min(self.memory), self.memory);
            let lanes = if self.memory < 768 << 20 { 2 } else { 4 };
            self.pool.gpu_lanes = self.pool.gpu_lanes.min(lanes);
        }
        self
    }
}

impl Default for Options {
    fn default() -> Self {
        Self { pool: Config { gpu_lanes: 6, cpu_lanes: 0, cpu_threads: 4, stock: 64, stock_host: 256, stock_rgba: 24, stock_least: 18, memory: 0, host_memory: 4 << 30 }, batch: 8, window: 768, device: None, lenient: false, discard: false, memory: 2 << 30, machines: 1 }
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
    /// A file; with `cuts` or `stills` a folder. Stills without it are sent back in messages.
    #[serde(default)]
    pub output: Option<PathBuf>,
    /// Pictures of single frames (`f000123.png`) of a range that may leave frames out.
    #[serde(default)]
    pub stills: bool,
    #[serde(default)]
    pub picture: StillFormat,
    /// Sequence frames where a new file starts, which can be decoded on its own. A file has the name of its first frame:
    /// `c000123.mp4`. The first file starts with the range.
    #[serde(default)]
    pub cuts: Option<Vec<i32>>,
    /// Of the files an ffmpeg encoder writes between cuts (default mp4).
    #[serde(default)]
    pub extension: Option<String>,
    #[serde(default)]
    pub encoder: Settings,
    /// Encode with ffmpeg and these arguments, from RGBA (`["-c:v","prores_ks","-profile:v","3"]`).
    #[serde(default)]
    pub ffmpeg: Option<Vec<String>>,
    /// Arguments of an ffmpeg encoder used when there is no NVENC, e.g. `["-c:v","libopenh264","-b:v","12M"]`.
    #[serde(default)]
    pub fallback_encoder: Vec<String>,
    /// Bits per channel of the output: 8, 10 for HEVC, 9 to 16 for ffmpeg, which then gets 16-bit RGBA. More than 8 need a
    /// range planned for them.
    #[serde(default = "eight")]
    pub depth: u8,
    /// `ffmpeg` gets the transparency of the picture, straight, instead of the picture over black.
    #[serde(default)]
    pub alpha: bool,
    #[serde(default)]
    pub color: OutputColor,
    /// Paths by `mediaId`, and of derived files by `file`.
    #[serde(default)]
    pub media: HashMap<String, PathBuf>,
    #[serde(default)]
    pub files: HashMap<String, PathBuf>,
    /// Draws text, captions and shapes.
    #[serde(default)]
    pub raster: Option<RasterSetup>,
}

fn eight() -> u8 {
    8
}

/// What a job tells while it runs.
pub enum Event {
    /// Frames drawn so far.
    Progress(u64),
    /// A complete file with the frames from sequence frame `first` on.
    File { path: PathBuf, first: i64, frames: u64, bytes: u64 },
    Picture { frame: i32, size: (u32, u32), format: StillFormat, bytes: Vec<u8> },
}

#[derive(Clone, Default)]
pub struct Events(pub Option<Arc<dyn Fn(Event) + Send + Sync>>);
impl Events {
    pub fn send(&self, e: Event) {
        if let Some(f) = &self.0 {
            f(e);
        }
    }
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
    Image(FileSource),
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
    videos: &'a mut Videos,
    planner: Planner,
    /// Table entries sent already.
    sent: [usize; 5],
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
            for s in std::mem::take(&mut r.scenes) {
                self.shelf.scenes(s);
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
        let g = Grown { programs: t.programs[self.sent[0]..].to_vec(), shapes: t.shapes[self.sent[1]..].to_vec(), sources: t.sources[self.sent[2]..].to_vec(), data: t.data[self.sent[3]..].to_vec(), meshes: t.meshes[self.sent[4]..].to_vec() };
        self.sent = [t.programs.len(), t.shapes.len(), t.sources.len(), t.data.len(), t.meshes.len()];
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
                    None => self.videos.open(&path)?,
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
                Ok(Origin::Image(FileSource { path: path(media_id, None)?, size: (s.width, s.height), deep: false, color: None, index: None }))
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
                Origin::Image(f) => raw.push((i, self.shelf.still(f)?)),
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

/// Files already opened, by path; a changed file is opened again.
#[derive(Default)]
struct Videos(HashMap<PathBuf, (Option<SystemTime>, u64, Arc<Video>)>);

impl Videos {
    fn open(&mut self, path: &std::path::Path) -> Result<Arc<Video>> {
        let m = std::fs::metadata(path).map_err(|e| Error::new("E_MEDIA_MISSING", format!("{}: {e}", path.display())))?;
        let (time, len) = (m.modified().ok(), m.len());
        if let Some((_, _, v)) = self.0.get(path).filter(|x| (x.0, x.1) == (time, len)) {
            return Ok(v.clone());
        }
        let v = Arc::new(Video::open(path)?);
        if self.0.len() >= 512 {
            self.0.clear();
        }
        self.0.insert(path.into(), (time, len, v.clone()));
        Ok(v)
    }
}

pub struct Machine {
    opt: Options,
    cuda: Option<Arc<Cuda>>,
    nvenc: Option<Arc<Nvenc>>,
    pub name: String,
    videos: Videos,
    shelf: Shelf,
    // The pool's frames live in CUDA memory the renderer may still read: the renderer goes first.
    renderer: Renderer,
    pool: Pool,
    pool_cfg: Config,
}

impl Machine {
    pub fn open(opt: &Options) -> Result<Self> {
        with_patience(|| Self::open_now(opt))
    }

    fn open_now(opt: &Options) -> Result<Self> {
        let cuda = match opt.device {
            None | Some(Device::Cuda(_)) => match Cuda::open(if let Some(Device::Cuda(o)) = opt.device { o } else { 0 }) {
                Ok(c) => Some(c),
                Err(e) if opt.device.is_none() && e.code == "E_NO_NVIDIA" => {
                    eprintln!("{e}: rendering without NVIDIA");
                    None
                }
                Err(e) => return Err(e),
            },
            _ => None,
        };
        let opt = &cuda.as_ref().map_or(Ok(*opt), |c| c.memory().map(|m| opt.within(m.0 as u64)))?;
        let cx = Context::new(opt.device.unwrap_or(if cuda.is_some() { Device::Cuda(0) } else { Device::Any }))?;
        let name = format!("{} ({})", cx.renderer, cx.version);
        let renderer = Renderer::new(cx, cuda.as_ref(), opt.memory / 2, opt.memory / 5)?;
        let nvdec = cuda.as_ref().map(|c| Nvdec::open(c).map(|d| (c.clone(), d))).transpose()?;
        let nvenc = cuda.as_ref().map(Nvenc::open).transpose().unwrap_or_else(|e| {
            eprintln!("{e}: no hardware encoder");
            None
        });
        // Two batches of one source can be alive at once; with fewer buffers the renderer would wait for itself.
        let least = 2 * opt.batch.clamp(1, 16) + 2;
        let cfg = Config { stock: opt.pool.stock.max(least), stock_rgba: opt.pool.stock_rgba.max(least), stock_least: least, memory: opt.memory * 3 / 10, gpu_lanes: opt.pool.gpu_lanes.max(1), ..opt.pool };
        Ok(Self { opt: *opt, nvenc, name, videos: Videos::default(), shelf: Shelf::default(), renderer, pool: Pool::new(nvdec, cfg), pool_cfg: cfg, cuda })
    }

    /// Gives back what the last job left on the GPU: textures, decoders and their frames.
    fn make_room(&mut self) -> Result<()> {
        self.renderer.empty()?;
        self.pool = Pool::new(self.pool.decoder(), self.pool_cfg);
        Ok(())
    }

    /// Renders one range. After an error the machine can be used again, unless the error says the device failed.
    pub fn render(&mut self, input: &mut (dyn Read + Send), cancel: &Arc<AtomicBool>, events: &Events) -> Result<Report> {
        let start = Instant::now();
        let mut reader = Reader::new(input)?;
        let setup = reader.setup.take().ok_or_else(|| Error::new("E_JOB_INVALID", "the setup chunk is missing"))?;
        let setup: Setup = serde_json::from_slice(&setup).map_err(|e| Error::new("E_JOB_INVALID", format!("setup: {e}")))?;
        reader.sparse = setup.stills;
        reader.lenient = self.opt.lenient;
        let h = reader.header.clone();
        let (size, fps) = ((h.width, h.height), (h.fps.num, h.fps.den));
        let even = setup.stills || setup.ffmpeg.is_some() || h.width % 2 == 0 && h.height % 2 == 0 && h.width >= 64 && h.height >= 64;
        if !even || h.width > 8192 || h.height > 8192 {
            return Err(Error::new("E_JOB_INVALID", format!("output size {}x{} is out of range", h.width, h.height)));
        }
        let (deep, rgba) = (setup.depth > 8, setup.stills || setup.ffmpeg.is_some());
        if !(8..=16).contains(&setup.depth) || deep && (setup.stills || !rgba && setup.depth != 10) || setup.alpha && setup.ffmpeg.is_none() {
            return Err(Error::new("E_JOB_INVALID", format!("this output has no {} bits{}", setup.depth, if setup.alpha { " with transparency" } else { "" })));
        }
        if deep && h.depth != 16 {
            return Err(Error::new("E_JOB_INVALID", "a range planned for 8 bits cannot give more"));
        }
        setup.color.check()?;
        let table = setup.color.table()?.map(Arc::new);
        let output = || setup.output.clone().ok_or_else(|| Error::new("E_JOB_INVALID", "the setup names no output"));
        let cuts = setup.cuts.as_ref().map(|c| Cuts::new(c, h.start)).transpose()?;
        let piped = |pixels: &str, encoder: &[String]| -> Result<Out> {
            let p = Piped { path: output()?, cuts: cuts.clone(), extension: setup.extension.clone().unwrap_or_else(|| "mp4".into()), size, fps, pixels: pixels.into(), color: setup.color.clone(), encoder: encoder.to_vec(), first: h.start.into(), events: events.clone(), now: None };
            Ok(Out::Ffmpeg(p.open()?, vec![]))
        };
        let nvenc = self.nvenc.clone();
        let planes = setup.ffmpeg.as_deref().filter(|_| !setup.stills && !self.opt.discard).and_then(|e| Planes::of(e, size));
        let mut out = match &nvenc {
            _ if self.opt.discard => Out::Nothing,
            _ if setup.stills => Out::Stills(setup.output.clone(), setup.picture, VecDeque::new()),
            _ if setup.ffmpeg.is_some() => piped(planes.map_or(if deep { "rgba64le" } else { "rgba" }, |p| p.1), setup.ffmpeg.as_deref().unwrap_or_default())?,
            Some(nv) => {
                let files = Arc::new(Mutex::new(Files::new(output()?, cuts.clone(), setup.encoder.codec()?, size, fps, setup.depth, setup.color.clone(), h.start.into(), events.clone())));
                let f = files.clone();
                let open = || {
                    let f = f.clone();
                    Encoder::new(nv, h.width, h.height, fps, deep, &setup.color, &setup.encoder, move |p| f.lock().unwrap_or_else(PoisonError::into_inner).packet(&p))
                };
                let e = match open() {
                    // The card is full, or has no session left: once more without what this machine keeps for the next job.
                    Err(e) if matches!(e.code, "E_GPU_MEMORY" | "E_ENCODER_SESSIONS") => {
                        self.make_room()?;
                        open()?
                    }
                    r => r?,
                };
                files.lock().unwrap_or_else(PoisonError::into_inner).headers.clone_from(&e.headers);
                Out::Nvenc(e, files)
            }
            None if setup.fallback_encoder.is_empty() => return Err(Error::new("E_NO_ENCODER", "no NVENC and the setup names no fallback encoder")),
            None => piped(if deep { "p010le" } else { "nv12" }, &setup.fallback_encoder)?,
        };
        let encoder = match out {
            Out::Nvenc(..) => "nvenc",
            Out::Ffmpeg(..) => "ffmpeg",
            Out::Stills(..) => "stills",
            Out::Nothing => "none",
        };
        self.renderer.begin(size, Form { rgba: rgba && planes.is_none(), deep, alpha: setup.alpha, bt2020: setup.color.matrix == 9, table: table.is_some(), planes: planes.map(|p| p.0) }, table)?;
        self.pool.begin(cancel.clone());
        self.shelf.begin(setup.raster.clone());
        let Self { renderer, pool, shelf, videos, opt, cuda, .. } = self;
        let budget = shelf.budget.clone();
        let batch = opt.batch.clamp(1, 16);
        let mut time = Timing::default();
        let (tx, rx) = sync_channel::<Result<Message>>(opt.window.max(1));
        let count = std::thread::scope(|sc| -> Result<u64> {
            let gpu = cuda.is_some();
            let (setup, reader, pool, shelf) = (&setup, &mut reader, &mut *pool, &mut *shelf);
            let feeder = sc.spawn(move || {
                let mut feeder = Feeder { setup, lenient: opt.lenient, gpu, pool, origins: vec![], files: vec![], shelf, videos, planner: Planner::default(), sent: [0; 5], time: 0 };
                if let Err(e) = feeder.run(reader, &tx) {
                    feeder.pool.kick();
                    let _ = tx.send(Err(e));
                }
                feeder.pool.end();
            });
            let r = draw_all(renderer, rx, &mut out, batch, &mut time, &budget, &Watch { cancel, events, total: u64::from(h.end.abs_diff(h.start)) });
            if r.is_err() {
                // The feeder, the lanes and whoever writes the range see it.
                cancel.store(true, SeqCst);
            }
            feeder.join().map_err(|_| Error::new("E_INTERNAL", "the feeder panicked"))?;
            r
        });
        let count = match count {
            Ok(n) => n,
            Err(e) => {
                // Pictures of a stopped job must not hold the decoders' buffers.
                renderer.begin(size, Form { rgba: true, ..Form::default() }, None)?;
                return Err(e);
            }
        };
        match out {
            Out::Nvenc(e, w) => {
                e.finish()?;
                w.lock().unwrap_or_else(PoisonError::into_inner).finish(count)?;
            }
            Out::Ffmpeg(mut w, _) => w.close(count)?,
            Out::Stills(_, _, writing) => writing.into_iter().try_for_each(|t| t.join().map_err(|_| Error::new("E_INTERNAL", "a picture writer panicked"))?)?,
            Out::Nothing => {}
        }
        let seconds = start.elapsed().as_secs_f64();
        Ok(Report { frames: count, seconds, fps: count as f64 / seconds, renderer: self.name.clone(), encoder, decode: self.pool.stats(), baked: self.shelf.made(), timing: time })
    }
}

/// One range on a machine of its own.
pub fn render(input: &mut (dyn Read + Send), opt: &Options) -> Result<Report> {
    Machine::open(opt)?.render(input, &Arc::default(), &Events::default())
}

/// Stops a job and tells how far it is.
struct Watch<'a> {
    cancel: &'a AtomicBool,
    events: &'a Events,
    total: u64,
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

#[allow(clippy::needless_pass_by_value)] // Dropping the receiver tells the feeder to stop.
fn draw_all(r: &mut Renderer, rx: Receiver<Result<Message>>, out: &mut Out, batch: usize, time: &mut Timing, budget: &Budget, watch: &Watch) -> Result<u64> {
    let mut count = 0u64;
    let mut told = Instant::now();
    loop {
        if watch.cancel.load(SeqCst) {
            return Err(Error::new("E_CANCELLED", "the render was stopped"));
        }
        if told.elapsed().as_millis() >= 100 {
            told = Instant::now();
            watch.events.send(Event::Progress(count.min(watch.total)));
        }
        let t = Instant::now();
        // Whatever is announced already, up to a batch: waiting for more could wait for ourselves.
        let mut list = Vec::with_capacity(batch);
        match rx.recv() {
            Ok(p) => list.push(p?),
            Err(_) => {
                r.wait_idle();
                return Ok(count);
            }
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
            Out::Nvenc(e, files) => {
                let cuts = files.lock().unwrap_or_else(PoisonError::into_inner).cuts.clone();
                let t = Instant::now();
                let slots = (0..n).map(|_| e.acquire()).collect::<Result<Vec<_>>>()?;
                let t2 = Instant::now();
                let to: Vec<_> = slots.iter().map(|s| (s.1, s.2)).collect();
                r.copy_out(&to, e.stream())?;
                let t3 = Instant::now();
                for (i, s) in slots.iter().enumerate() {
                    let n = count + i as u64;
                    e.submit(s.0, n, cuts.as_ref().is_some_and(|c| c.at(n)))?;
                }
                time.encode_wait += (t2 - t).as_secs_f64() + t3.elapsed().as_secs_f64();
                time.download += (t3 - t2).as_secs_f64();
                count += n as u64;
            }
            Out::Stills(dir, format, writing) => {
                if numbers.len() != n {
                    return Err(Error::new("E_JOB_INVALID", "a repeated frame among single pictures"));
                }
                for (i, number) in numbers.iter().enumerate() {
                    let mut rgba = Vec::new();
                    r.start_read(i)?;
                    r.read_back(i, &mut rgba)?;
                    if writing.len() >= 8 {
                        if let Some(t) = writing.pop_front() {
                            t.join().map_err(|_| Error::new("E_INTERNAL", "a picture writer panicked"))??;
                        }
                    }
                    let (dir, format, number, size, events) = (dir.clone(), *format, *number, r.size(), watch.events.clone());
                    writing.push_back(std::thread::Builder::new().name("still".into()).spawn(move || still(dir.as_deref(), format, number, size, rgba, &events))?);
                    count += 1;
                }
            }
            Out::Nothing => count += n as u64,
            Out::Ffmpeg(w, buf) => {
                for i in 0..n {
                    let t = Instant::now();
                    if i == 0 {
                        r.start_read(0)?;
                    }
                    if i + 1 < n {
                        r.start_read(i + 1)?;
                    }
                    r.read_back(i, buf)?;
                    time.download += t.elapsed().as_secs_f64();
                    let t = Instant::now();
                    w.frame(count, buf)?;
                    time.encode_wait += t.elapsed().as_secs_f64();
                    count += 1;
                }
            }
        }
    }
}
