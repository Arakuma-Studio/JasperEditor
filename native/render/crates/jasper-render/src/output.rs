//! Where finished frames go: MP4 files (whole or in chunks), an ffmpeg encoder, pictures.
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
    Ffmpeg(ff::FileWriter, Vec<u8>, PathBuf),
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

/// Encoded packets into one file, or into a file per chunk. A file has its name only once it is complete.
pub struct Files {
    pub path: PathBuf,
    /// `path` is a folder: `c000000.mp4` holds the frames from sequence frame 0 on.
    pub every: Option<u64>,
    pub codec: Codec,
    pub size: (u32, u32),
    pub fps: (u32, u32),
    pub headers: Vec<u8>,
    /// Sequence frame of the first picture.
    pub first: i64,
    pub events: Events,
    now: Option<(Mp4Writer, u64, PathBuf)>,
    frames: u64,
}

impl Files {
    pub fn new(path: PathBuf, every: Option<u64>, codec: Codec, size: (u32, u32), fps: (u32, u32), first: i64, events: Events) -> Self {
        Self { path, every, codec, size, fps, headers: vec![], first, events, now: None, frames: 0 }
    }

    pub fn packet(&mut self, p: &Packet) -> Result<()> {
        let next = self.now.as_ref().is_none_or(|n| p.key && self.every.is_some_and(|e| p.ts >= n.1 + e));
        if next {
            self.close()?;
            let path = if self.every.is_some() { self.path.join(format!("c{:06}.mp4", self.first + p.ts as i64)) } else { self.path.clone() };
            self.now = Some((Mp4Writer::create(&part(&path), self.codec, self.size, self.fps, self.headers.clone())?, p.ts, path));
        }
        match &mut self.now {
            Some((w, start, _)) => w.packet(p.data, p.ts.checked_sub(*start).ok_or_else(|| Error::new("E_FRAME_ORDER", "a packet of an earlier chunk"))?, p.key),
            None => Err(Error::new("E_INTERNAL", "no output file")),
        }
    }

    fn close(&mut self) -> Result<()> {
        let Some((w, start, path)) = self.now.take() else { return Ok(()) };
        let frames = w.finish()?;
        std::fs::rename(part(&path), &path)?;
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
    std::fs::write(&p, &bytes)?;
    std::fs::rename(p, &path)?;
    events.send(Event::File { path, first: frame.into(), frames: 1, bytes: bytes.len() as u64 });
    Ok(())
}
