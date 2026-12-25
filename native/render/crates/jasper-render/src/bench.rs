//! Ceilings of the engines alone, on real media: `decode` and `encode`.
use crate::color::OutputColor;
use crate::cuda::{Buffer, Cuda, Stream, dev_to_dev, dev_to_host};
use crate::demux::Video;
use crate::error::{Error, Result};
use crate::mux::Mp4Writer;
use crate::nvdec::{Decoder, Nvdec, Picture, Sink};
use crate::nvenc::{Encoder, Nvenc, Settings};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Instant;

struct Counter {
    next: i64,
    limit: i64,
    keep: Option<(Arc<Cuda>, Vec<Buffer>)>,
    /// Writes each picture as it is stored (NV12 or P016).
    write: Option<Arc<Cuda>>,
}
impl Sink for Counter {
    fn wants(&mut self, ts: i64) -> bool {
        ts < self.limit
    }
    fn picture(&mut self, p: &Picture, stream: &Stream) -> Result<()> {
        if p.ts != self.next {
            return Err(Error::new("E_FRAME_ORDER", format!("frame {} came out instead of {}", p.ts, self.next)));
        }
        self.next += 1;
        if let Some(cuda) = &self.write {
            let (width, rows) = (p.width as usize * if p.deep { 2 } else { 1 }, p.height as usize * 3 / 2);
            let mut v = vec![0; width * rows];
            cuda.copy(&dev_to_host(p.ptr, p.pitch, &mut v, width, rows), Some(stream))?;
            stream.sync()?;
            std::io::stdout().write_all(&v)?;
        }
        if let Some((cuda, list)) = &mut self.keep {
            let rows = p.height as usize * 3 / 2;
            let b = cuda.alloc_pitch(p.width as usize, rows)?;
            cuda.copy(&dev_to_dev(p.ptr, p.pitch, b.ptr, b.pitch, p.width as usize, rows), Some(stream))?;
            list.push(b);
        }
        Ok(())
    }
}

fn decode_file(dec: &Arc<Nvdec>, v: &Video, limit: u32, keep: Option<Arc<Cuda>>, write: Option<Arc<Cuda>>) -> Result<Counter> {
    let limit = limit.min(v.frames());
    let mut d = Decoder::new(dec, v.codec, Counter { next: 0, limit: limit as i64, keep: keep.map(|c| (c, vec![])), write })?;
    let last = v.order[..limit as usize].iter().copied().max().unwrap_or(0);
    let mut buf = v.headers.clone();
    for s in 0..=last {
        v.read(s, &mut buf)?;
        d.feed(&buf, v.frame_of[s as usize] as i64)?;
        buf.clear();
    }
    d.flush()?;
    if d.sink().next != limit as i64 {
        return Err(Error::new("E_FRAME_ORDER", format!("{} of {limit} frames decoded", d.sink().next)));
    }
    Ok(Counter { next: d.sink().next, limit: 0, keep: d.sink().keep.take(), write: None })
}

/// Decodes the first `frames` of each file with `sessions` decoders at once; returns frames per second in total.
pub fn decode(files: &[&Path], frames: u32, sessions: usize) -> Result<f64> {
    let cuda = Cuda::open(0)?;
    let dec = Nvdec::open(&cuda)?;
    let videos = files.iter().map(|f| Video::open(f)).collect::<Result<Vec<_>>>()?;
    let start = Instant::now();
    let total: Result<Vec<i64>> = std::thread::scope(|sc| {
        let hs: Vec<_> = (0..sessions).map(|i| { let (v, dec) = (&videos[i % videos.len()], &dec); sc.spawn(move || decode_file(dec, v, frames, None, None).map(|c| c.next)) }).collect();
        hs.into_iter().map(|h| h.join().unwrap_or_else(|_| Err(Error::new("E_INTERNAL", "decoder thread panicked")))).collect()
    });
    Ok(total?.iter().sum::<i64>() as f64 / start.elapsed().as_secs_f64())
}

/// Writes the first `frames` decoded pictures to stdout: what NVDEC gives, to compare with another decoder.
pub fn pictures(file: &Path, frames: u32) -> Result<()> {
    let cuda = Cuda::open(0)?;
    decode_file(&Nvdec::open(&cuda)?, &Video::open(file)?, frames, None, Some(cuda)).map(|_| ())
}

/// Encodes `frames` pictures per session from `pool` real frames already in GPU memory; returns fps and bytes.
pub fn encode(file: &Path, pool: u32, frames: u32, sessions: usize, set: &Settings, out: Option<&Path>) -> Result<(f64, u64)> {
    let cuda = Cuda::open(0)?;
    let dec = Nvdec::open(&cuda)?;
    let nv = Nvenc::open(&cuda)?;
    let v = Video::open(file)?;
    let pics = decode_file(&dec, &v, pool, Some(cuda.clone()), None)?.keep.map(|k| k.1).unwrap_or_default();
    let bytes = Arc::new(Mutex::new(0u64));
    let run = |id: usize| -> Result<()> {
        cuda.bind()?;
        let writer = Arc::new(Mutex::new(None::<Mp4Writer>));
        let (w2, bytes) = (writer.clone(), bytes.clone());
        let mut e = Encoder::new(&nv, v.width, v.height, (60, 1), false, &OutputColor::default(), set, move |p| {
            *bytes.lock().unwrap() += p.data.len() as u64;
            if let Some(w) = &mut *w2.lock().unwrap() {
                w.packet(p.data, p.ts, p.key)?;
            }
            Ok(())
        })?;
        if id == 0 {
            eprintln!("{}", e.about);
        }
        if let (Some(o), 0) = (out, id) {
            *writer.lock().unwrap() = Some(Mp4Writer::create(o, set.codec()?, (v.width, v.height), (60, 1), 8, &OutputColor::default(), e.headers.clone())?);
        }
        let rows = v.height as usize * 3 / 2;
        for i in 0..frames as usize {
            let (slot, ptr, pitch) = e.acquire()?;
            // Forwards and backwards through the pool: no artificial scene cut.
            let n = pics.len();
            let k = i % (2 * n - 2).max(1);
            let b = &pics[if k < n { k } else { 2 * n - 2 - k }];
            cuda.copy(&dev_to_dev(b.ptr, b.pitch, ptr, pitch, v.width as usize, rows), Some(e.stream()))?;
            e.submit(slot, i as u64, false)?;
        }
        e.finish()?;
        if let Some(w) = writer.lock().unwrap().take() {
            let n = w.finish()?;
            if n != frames as u64 {
                return Err(Error::new("E_FRAME_ORDER", format!("{n} of {frames} frames encoded")));
            }
        }
        Ok(())
    };
    let start = Instant::now();
    std::thread::scope(|sc| {
        let hs: Vec<_> = (0..sessions).map(|i| { let run = &run; sc.spawn(move || run(i)) }).collect();
        hs.into_iter().try_for_each(|h| h.join().unwrap_or_else(|_| Err(Error::new("E_INTERNAL", "encoder thread panicked"))))
    })?;
    let fps = (frames as usize * sessions) as f64 / start.elapsed().as_secs_f64();
    let b = *bytes.lock().unwrap();
    Ok((fps, b))
}
