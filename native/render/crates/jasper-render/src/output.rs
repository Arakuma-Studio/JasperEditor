//! Where finished frames go: MP4 files (whole or in chunks), an ffmpeg encoder, pictures.
use crate::color::OutputColor;
use crate::demux::Codec;
use crate::error::{Error, Result};
use crate::ff;
use crate::mux::Mp4Writer;
use crate::nvenc::{Encoder, Packet};
use crate::pipeline::{Event, Events};
use serde::Deserialize;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StillFormat {
    #[default]
    Png,
    /// Opaque RGBA8, top row first.
    Rgba,
}

pub enum Out {
    Nvenc(Encoder, Arc<Mutex<Files>>),
    Ffmpeg(Piped, Vec<u8>),
    /// Pictures being compressed, a few at a time.
    Stills(Option<PathBuf>, StillFormat, VecDeque<JoinHandle<Result<()>>>),
    Nothing,
}

/// The same name with `.part` at its end, for a file that is still being written.
pub fn part(path: &Path) -> PathBuf {
    let mut p = path.as_os_str().to_owned();
    p.push(".part");
    p.into()
}

/// Where a new file starts, as numbers of output pictures.
#[derive(Debug, Clone)]
pub struct Cuts(Vec<u64>);

impl Cuts {
    /// From sequence frames in ascending order; those outside the range mean nothing.
    pub fn new(frames: &[i32], start: i32) -> Result<Self> {
        if frames.windows(2).any(|w| w[0] >= w[1]) {
            return Err(Error::new("E_JOB_INVALID", "the cuts are not in ascending order"));
        }
        Ok(Self(frames.iter().filter(|f| **f > start).map(|f| u64::from(f.abs_diff(start))).collect()))
    }
    pub fn at(&self, picture: u64) -> bool {
        self.0.binary_search(&picture).is_ok()
    }
}

fn chunk(dir: &Path, frame: i64, extension: &str) -> PathBuf {
    dir.join(format!("c{frame:06}.{extension}"))
}

/// Pictures into ffmpeg encoders, one after the other for each file.
pub struct Piped {
    /// A file; with `cuts` a folder.
    pub path: PathBuf,
    pub cuts: Option<Cuts>,
    /// Of the files between cuts.
    pub extension: String,
    pub size: (u32, u32),
    pub fps: (u32, u32),
    /// "nv12", "p010le", "rgba", "rgba64le" or planes.
    pub pixels: String,
    pub color: OutputColor,
    pub encoder: Vec<String>,
    pub first: i64,
    pub events: Events,
    pub now: Option<(ff::FileWriter, u64, PathBuf)>,
}

impl Piped {
    /// Opens the first file, so that a wrong encoder fails before anything is drawn.
    pub fn open(mut self) -> Result<Self> {
        if self.extension.is_empty() || !self.extension.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(Error::new("E_JOB_INVALID", "not a file extension"));
        }
        self.start(0)?;
        Ok(self)
    }

    fn start(&mut self, n: u64) -> Result<()> {
        let path = self.cuts.as_ref().map_or_else(|| self.path.clone(), |_| chunk(&self.path, self.first + n as i64, &self.extension));
        self.now = Some((ff::FileWriter::create(&part(&path), &path, self.size, self.fps, &self.pixels, &self.color, &self.encoder)?, n, path));
        Ok(())
    }

    /// Picture `n` of the output. `data` comes back as an old buffer.
    pub fn frame(&mut self, n: u64, data: &mut Vec<u8>) -> Result<()> {
        if n > 0 && self.cuts.as_ref().is_some_and(|c| c.at(n)) {
            self.close(n)?;
            self.start(n)?;
        }
        self.now.as_mut().map_or_else(|| Err(Error::new("E_INTERNAL", "no output file")), |w| w.0.frame(data))
    }

    /// Ends the file before picture `n`.
    pub fn close(&mut self, n: u64) -> Result<()> {
        let Some((w, start, path)) = self.now.take() else { return Ok(()) };
        w.finish()?;
        std::fs::rename(part(&path), &path)?;
        let bytes = std::fs::metadata(&path)?.len();
        self.events.send(Event::File { path, first: self.first + start as i64, frames: n - start, bytes });
        Ok(())
    }
}

/// Encoded packets into one file, or into a file per chunk. A file has its name only once it is complete.
pub struct Files {
    pub path: PathBuf,
    /// `path` is a folder: `c000000.mp4` holds the frames from sequence frame 0 on.
    pub cuts: Option<Cuts>,
    pub codec: Codec,
    pub size: (u32, u32),
    pub fps: (u32, u32),
    /// Bits per sample.
    pub depth: u8,
    pub color: OutputColor,
    pub headers: Vec<u8>,
    /// Sequence frame of the first picture.
    pub first: i64,
    pub events: Events,
    now: Option<(Mp4Writer, u64, PathBuf)>,
    frames: u64,
}

impl Files {
    #[allow(clippy::too_many_arguments)] // A plain record.
    pub fn new(path: PathBuf, cuts: Option<Cuts>, codec: Codec, size: (u32, u32), fps: (u32, u32), depth: u8, color: OutputColor, first: i64, events: Events) -> Self {
        Self { path, cuts, codec, size, fps, depth, color, headers: vec![], first, events, now: None, frames: 0 }
    }

    pub fn packet(&mut self, p: &Packet) -> Result<()> {
        if self.now.is_none() || self.cuts.as_ref().is_some_and(|c| c.at(p.ts)) {
            self.close()?;
            let path = self.cuts.as_ref().map_or_else(|| self.path.clone(), |_| chunk(&self.path, self.first + p.ts as i64, "mp4"));
            self.now = Some((Mp4Writer::create(&part(&path), self.codec, self.size, self.fps, self.depth, &self.color, self.headers.clone())?, p.ts, path));
        }
        match &mut self.now {
            Some((w, start, _)) => w.packet(p.data, p.ts.checked_sub(*start).ok_or_else(|| Error::new("E_FRAME_ORDER", "a packet of an earlier chunk"))?, p.key),
            None => Err(Error::new("E_INTERNAL", "no output file")),
        }
    }

    fn close(&mut self) -> Result<()> {
        let Some((w, start, path)) = self.now.take() else { return Ok(()) };
        let frames = w.finish().and_then(|n| Ok(std::fs::rename(part(&path), &path).map(|()| n)?)).inspect_err(|_| {
            let _ = std::fs::remove_file(part(&path));
        })?;
        self.frames += frames;
        let bytes = std::fs::metadata(&path)?.len();
        self.events.send(Event::File { path, first: self.first + start as i64, frames, bytes });
        Ok(())
    }

    /// Ends the last file; all of them together hold `count` frames.
    pub fn finish(&mut self, count: u64) -> Result<()> {
        self.close()?;
        if self.frames != count {
            return Err(Error::new("E_FRAME_ORDER", format!("{} frames written instead of {count}", self.frames)));
        }
        Ok(())
    }
}

impl Drop for Files {
    fn drop(&mut self) {
        if let Some((_, _, p)) = self.now.take() {
            let _ = std::fs::remove_file(part(&p));
        }
    }
}

/// An opaque sRGB picture as a PNG file.
fn png(size: (u32, u32), rgba: &[u8]) -> Result<Vec<u8>> {
    let rgb: Vec<u8> = rgba.chunks_exact(4).flat_map(|p| [p[0], p[1], p[2]]).collect();
    let mut out = Vec::with_capacity(rgb.len() / 2);
    let mut e = png::Encoder::new(&mut out, size.0, size.1);
    e.set_color(png::ColorType::Rgb);
    e.set_compression(png::Compression::Fast);
    e.write_header().and_then(|mut w| w.write_image_data(&rgb).and_then(|()| w.finish())).map_err(|e| Error::new("E_IO", format!("cannot write a picture: {e}")))?;
    Ok(out)
}

/// Compresses and delivers one still: a file in `dir`, or an event.
pub fn still(dir: Option<&Path>, format: StillFormat, frame: i32, size: (u32, u32), rgba: Vec<u8>, events: &Events) -> Result<()> {
    let bytes = if format == StillFormat::Png { png(size, &rgba)? } else { rgba };
    let Some(dir) = dir else {
        events.send(Event::Picture { frame, size, format, bytes });
        return Ok(());
    };
    let path = dir.join(format!("f{frame:06}.{}", if format == StillFormat::Png { "png" } else { "rgba" }));
    let p = part(&path);
    std::fs::write(&p, &bytes).and_then(|()| std::fs::rename(&p, &path)).inspect_err(|_| {
        let _ = std::fs::remove_file(&p);
    })?;
    events.send(Event::File { path, first: frame.into(), frames: 1, bytes: bytes.len() as u64 });
    Ok(())
}
