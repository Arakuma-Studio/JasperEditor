//! A whole render: job lines in, an encoded file out. Threads: the feeder (parses and announces needs), the decoder
//! lanes, this thread (OpenGL), and the encoder's output thread (muxing).
use crate::cuda::Cuda;
use crate::error::{Error, Result};
use crate::ff;
use crate::gl::{Context, Device};
use crate::job::{Frames, Header, SourceKind, parse_frames, parse_header};
use crate::mux::Mp4Writer;
use crate::nvdec::Nvdec;
use crate::nvenc::{Encoder, Nvenc};
use crate::pool::{Config, Media, Pool, Slot, Stats};
use crate::render::{Job, Renderer, Timing};
use crate::demux::Video;
use std::collections::HashMap;
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, TrySendError, sync_channel};
use std::sync::{Arc, Mutex, PoisonError};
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
    /// Draws everything and encodes nothing (to measure the rest).
    pub discard: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self { pool: Config { gpu_lanes: 12, cpu_lanes: 0, cpu_threads: 4, stock: 64 }, batch: 8, window: 384, device: None, discard: false }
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
    pub timing: Timing,
}

struct Pending {
    inputs: Vec<(String, Arc<Slot>)>,
    frames: Arc<Frames>,
}

/// Reads the job and announces its frames; the channel is the look-ahead window.
fn feed(input: &mut dyn BufRead, h: &Header, ids: &HashMap<String, usize>, pool: &mut Pool, tx: &SyncSender<Result<Pending>>) -> Result<()> {
    let mut time = 0u64;
    let mut line = String::new();
    loop {
        line.clear();
        if input.read_line(&mut line)? == 0 {
            return Ok(());
        }
        if line.trim().is_empty() {
            continue;
        }
        let frames = Arc::new(parse_frames(&line, h)?);
        for i in 0..frames.count {
            let mut inputs = Vec::with_capacity(frames.inputs.len());
            for (name, src) in &frames.inputs {
                let f = src.frame as f64 + (i as f64 * src.step).floor();
                if f > u32::MAX as f64 {
                    return Err(Error::new("E_JOB_INVALID", "source frame out of range"));
                }
                inputs.push((name.clone(), pool.need(ids[&src.source], f as u32, time, frames.inputs.len())?));
            }
            time += 1;
            match tx.try_send(Ok(Pending { inputs, frames: frames.clone() })) {
                Ok(()) => {}
                Err(TrySendError::Full(p)) => {
                    pool.kick();
                    if tx.send(p).is_err() {
                        return Ok(());
                    }
                }
                Err(TrySendError::Disconnected(_)) => return Ok(()),
            }
        }
    }
}

enum Out {
    Nvenc(Encoder, Arc<Mutex<Option<Mp4Writer>>>),
    Ffmpeg(ff::FileWriter, Vec<u8>),
    Nothing,
}

pub fn render(input: &mut (dyn BufRead + Send), opt: &Options) -> Result<Report> {
    let mut line = String::new();
    input.read_line(&mut line)?;
    let h = parse_header(&line)?;
    let h = &h;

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
    let mut r = Renderer::new(cx, cuda.as_ref(), h)?;
    let nvdec = cuda.as_ref().map(|c| Nvdec::open(c).map(|d| (c.clone(), d))).transpose()?;

    let (mut media, mut ids) = (vec![], HashMap::new());
    for (id, s) in &h.sources {
        let m = match s.kind {
            SourceKind::Video => Media::Video(Arc::new(Video::open(&s.path)?)),
            SourceKind::Rgba => Media::Rgba { path: s.path.clone(), size: (s.width, s.height), fps: s.fps.unwrap_or((25, 1)) },
            SourceKind::Still => {
                let mut buf = Vec::new();
                if !ff::FileReader::open(&s.path, 0.0, ff::Pixels::Rgba, (s.width, s.height), None, 1)?.next(&mut buf)? {
                    return Err(Error::new("E_MEDIA_INVALID", format!("still {id} has no picture")));
                }
                r.add_still(id, s.width, s.height, &buf)?;
                continue;
            }
        };
        ids.insert(id.clone(), media.len());
        media.push(m);
    }

    let mut out = match cuda.as_ref().map(Nvenc::open) {
        _ if opt.discard => Out::Nothing,
        Some(Ok(nv)) => {
            let writer = Arc::new(Mutex::new(None::<Mp4Writer>));
            let w = writer.clone();
            let e = Encoder::new(&nv, h.width, h.height, h.fps, &h.encoder, move |p| match &mut *w.lock().unwrap_or_else(PoisonError::into_inner) {
                Some(w) => w.packet(p.data, p.ts, p.key),
                None => Err(Error::new("E_INTERNAL", "no output file")),
            })?;
            *writer.lock().unwrap_or_else(PoisonError::into_inner) = Some(Mp4Writer::create(&h.output, h.encoder.codec()?, (h.width, h.height), h.fps, e.headers.clone())?);
            Out::Nvenc(e, writer)
        }
        _ if h.fallback_encoder.is_empty() => return Err(Error::new("E_NO_ENCODER", "no NVENC and the job names no fallback encoder")),
        _ => Out::Ffmpeg(ff::FileWriter::create(&h.output, (h.width, h.height), h.fps, &h.fallback_encoder)?, vec![]),
    };
    let encoder = match out {
        Out::Nvenc(..) => "nvenc",
        Out::Ffmpeg(..) => "ffmpeg",
        Out::Nothing => "none",
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let batch = opt.batch.clamp(1, 16);
    // Two batches of one source can be alive at once; with fewer buffers the renderer would wait for itself.
    let cfg = Config { stock: opt.pool.stock.max(2 * batch + 2), gpu_lanes: opt.pool.gpu_lanes.max(1), ..opt.pool };
    let mut pool = Pool::new(nvdec, media, cfg, cancel.clone());
    let start = Instant::now();
    let mut time = Timing::default();
    let (tx, rx) = sync_channel::<Result<Pending>>(opt.window.max(1));
    let (count, stats) = std::thread::scope(|sc| -> Result<(u64, Stats)> {
        let feeder = sc.spawn(|| {
            let tx = tx;
            if let Err(e) = feed(input, h, &ids, &mut pool, &tx) {
                pool.kick();
                let _ = tx.send(Err(e));
            }
            pool.end();
            // The pool ends (and joins its lanes) with this thread, once the renderer has taken everything.
            drop(tx);
            pool
        });
        let r = draw_all(&mut r, h, &rx, &mut out, batch, &mut time);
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
        Out::Nothing => {}
    }
    let seconds = start.elapsed().as_secs_f64();
    Ok(Report { frames: count, seconds, fps: count as f64 / seconds, renderer: renderer_name, encoder, decode: stats, timing: time })
}

fn draw_all(r: &mut Renderer, h: &Header, rx: &Receiver<Result<Pending>>, out: &mut Out, batch: usize, time: &mut Timing) -> Result<u64> {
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
        let jobs = list
            .into_iter()
            .map(|p| Ok(Job { inputs: p.inputs.into_iter().map(|(n, s)| Ok((n, s.wait()?))).collect::<Result<_>>()?, frames: p.frames }))
            .collect::<Result<Vec<Job>>>()?;
        time.decode_wait += t.elapsed().as_secs_f64();
        r.batch(h, &jobs, time)?;
        drop(jobs);
        match out {
            Out::Nvenc(e, _) => {
                let t = Instant::now();
                let n = r.last_batch();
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
            Out::Nothing => {
                r.wait_idle();
                count += r.last_batch() as u64;
            }
            Out::Ffmpeg(w, buf) => {
                for i in 0..r.last_batch() {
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
