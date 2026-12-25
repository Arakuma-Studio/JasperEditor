//! Decoded audio on disk: interleaved f32le samples and a 16-byte footer (`JPCM1`, the number of samples), so a file cut
//! short by a crash is known and made again. Written under a temporary name and renamed.
//! `apps/engine/src/audio/pcm-files.ts` reads and writes the same files.
use crate::fx;
use crate::job::{Audio, Job, MAX_FX_SAMPLES, Make, PcmFile};
use crate::proc::Ffmpeg;
use jasper_audio_dsp::par;
use std::collections::{BTreeSet, HashSet};
use std::fs::File;
use std::io::Write;
use std::ops::Range;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

pub const MAGIC: &[u8; 8] = b"JPCM1\0\0\0";
pub const FOOTER: u64 = 16;

/// Reads at a position without moving a cursor, up to the end of the file.
pub fn read_at(f: &File, mut buf: &mut [u8], mut at: u64) -> std::io::Result<usize> {
    let want = buf.len();
    while !buf.is_empty() {
        #[cfg(unix)]
        let r = std::os::unix::fs::FileExt::read_at(f, buf, at);
        #[cfg(windows)]
        let r = std::os::windows::fs::FileExt::seek_read(f, buf, at);
        match r {
            Ok(0) => break,
            Ok(n) => {
                buf = &mut buf[n..];
                at += n as u64;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(want - buf.len())
}

/// Writes all of `buf` at a position.
pub fn write_at(f: &File, mut buf: &[u8], mut at: u64) -> std::io::Result<()> {
    while !buf.is_empty() {
        #[cfg(unix)]
        let r = std::os::unix::fs::FileExt::write_at(f, buf, at);
        #[cfg(windows)]
        let r = std::os::windows::fs::FileExt::seek_write(f, buf, at);
        match r {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(n) => {
                buf = &buf[n..];
                at += n as u64;
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// Writes a file through a temporary one beside it.
pub fn replace(
    path: &str,
    write: impl FnOnce(&mut std::io::BufWriter<File>) -> Result<(), String>,
) -> Result<(), String> {
    static N: AtomicU64 = AtomicU64::new(0);
    let tmp = format!(
        "{path}.{}-{}.partial",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    );
    let run = || {
        if let Some(d) = Path::new(path).parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        let mut w = std::io::BufWriter::with_capacity(
            1 << 20,
            File::create(&tmp).map_err(|e| e.to_string())?,
        );
        write(&mut w)?;
        w.flush().map_err(|e| e.to_string())?;
        drop(w);
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())
    };
    run().map_err(|e| {
        std::fs::remove_file(&tmp).ok();
        format!("{path}: {e}")
    })
}

pub fn footer(frames: u64) -> [u8; FOOTER as usize] {
    let mut b = [0u8; FOOTER as usize];
    b[..8].copy_from_slice(MAGIC);
    b[8..].copy_from_slice(&frames.to_le_bytes());
    b
}

/// The samples in a complete file; None: missing or cut short.
pub fn frames_of(f: &File, channels: usize) -> Option<u64> {
    let data = f.metadata().ok()?.len().checked_sub(FOOTER)?;
    let mut b = [0u8; FOOTER as usize];
    if read_at(f, &mut b, data).ok()? < b.len() || &b[..8] != MAGIC {
        return None;
    }
    let n = u64::from_le_bytes(b[8..].try_into().ok()?);
    (n.checked_mul(4 * channels as u64)? == data).then_some(n)
}

/// Samples `[at, at + n)` of a file, split into channels; fewer at its end.
fn read(f: &PcmFile, at: u64, n: usize) -> Result<Vec<Vec<f32>>, String> {
    let err = |e: std::io::Error| format!("{}: {e}", f.path);
    let file = File::open(&f.path).map_err(err)?;
    let frames = frames_of(&file, f.channels).ok_or_else(|| format!("{}: cut short", f.path))?;
    let n = (n as u64).min(frames.saturating_sub(at)) as usize;
    let mut b = vec![0u8; n * f.channels * 4];
    let got = read_at(&file, &mut b, at * f.channels as u64 * 4).map_err(err)?;
    Ok(crate::proc::planar(&b[..got], f.channels))
}

/// The files a stretch of a clip reads and where in them it starts: all its samples are made from.
#[derive(serde::Serialize)]
pub struct Reads<'a> {
    #[serde(skip)]
    files: &'a [PcmFile],
    /// (a file's path names its content)
    paths: Vec<&'a str>,
    per: u64,
    /// The first sample of the stretch, from the start of the first file.
    from: i64,
    map: &'a [i32],
}

impl Audio {
    /// The files that samples `[at, at + n)` of the span read.
    pub fn files(&self, at: i64, n: i64) -> Range<usize> {
        let (per, chunk) = (self.per as i64, self.chunk as i64);
        let k = |p: i64| (p.div_euclid(per) - chunk).clamp(0, self.count as i64) as usize;
        // (just after the start of a file, the one before is read too)
        let from = self.from + at - at.clamp(0, GUARD);
        let last = k(self.from + at + n - 1).saturating_add(1).min(self.count);
        let last = if self.from + at + n <= chunk * per {
            0
        } else {
            last
        };
        self.file + k(from).min(last)..self.file + last
    }

    /// Samples `[at, at + n)` of the span, to be read.
    pub fn reads<'a>(&'a self, files: &'a [PcmFile], at: i64, n: i64) -> Reads<'a> {
        let range = self.files(at, n);
        let first = self.chunk as i64 + (range.start - self.file) as i64;
        let files = &files[range];
        Reads {
            files,
            paths: files.iter().map(|f| &f.path[..]).collect(),
            per: self.per,
            from: self.from + at - first * self.per as i64,
            map: &self.map,
        }
    }
}

impl Reads<'_> {
    /// No file holds any of it.
    pub fn is_silent(&self) -> bool {
        self.files.is_empty()
    }

    /// Writes the samples `[at, at + n)` of the stretch into `out[channel]`. Where two files meet, the samples the first
    /// one holds past its end fade into the second's (they differ where a codec synthesises noise).
    pub fn read(&self, at: usize, out: &mut Vec<Vec<f32>>, n: usize) -> Result<(), String> {
        out.resize_with(self.map.len(), Vec::new);
        for o in out.iter_mut() {
            o.clear();
            o.resize(n, 0.0);
        }
        let per = self.per as i64;
        let mut i = 0;
        while i < n {
            let p = self.from + (at + i) as i64;
            if p < 0 {
                i += (-p).min((n - i) as i64) as usize;
                continue;
            }
            let k = (p / per) as usize;
            if k >= self.files.len() {
                break;
            }
            let inside = p % per;
            let run = ((per - inside) as usize).min(n - i);
            let x = read(&self.files[k], inside as u64, run)?;
            for (o, c) in out.iter_mut().zip(self.map) {
                if let Some(x) = usize::try_from(*c).ok().and_then(|c| x.get(c)) {
                    o[i..i + x.len()].copy_from_slice(x);
                }
            }
            // (a span that starts inside the guard has no file before it here to leave)
            if k > 0 && inside < GUARD {
                let g = ((GUARD - inside) as usize).min(run);
                let before = read(&self.files[k - 1], (per + inside) as u64, g)?;
                for (o, c) in out.iter_mut().zip(self.map) {
                    let Some(x) = usize::try_from(*c).ok().and_then(|c| before.get(c)) else {
                        continue;
                    };
                    for (j, (o, a)) in o[i..].iter_mut().zip(x).enumerate() {
                        if a != o {
                            let (a, b) = (*a as f64, *o as f64);
                            let w = (inside as f64 + j as f64 + 0.5) / GUARD as f64;
                            *o = (a + (b - a) * w) as f32;
                        }
                    }
                }
            }
            i += run;
        }
        Ok(())
    }
}

/// Samples of the next file at the end of each one (`CHUNK_GUARD` of source-pcm.ts).
const GUARD: i64 = 256;

/// Whether the file is there and whole; it then counts as used now (the cache removes the oldest first).
fn complete(f: &PcmFile) -> bool {
    File::open(&f.path).is_ok_and(|x| {
        let whole = frames_of(&x, f.channels).is_some();
        if whole {
            x.set_modified(std::time::SystemTime::now()).ok();
        }
        whole
    })
}

fn make(job: &Job, ff: &Ffmpeg, f: &PcmFile) -> Result<(), String> {
    match &f.make {
        Make::Given => Err(format!("{}: missing", f.path)),
        Make::Decode { args } => replace(&f.path, |w| {
            let frame = f.channels as u64 * 4;
            let mut left = f.frames * frame;
            let mut done = 0u64;
            ff.run(args, None, |b| {
                let k = left.min(b.len() as u64);
                left -= k;
                done += k;
                w.write_all(&b[..k as usize]).map_err(|e| e.to_string())
            })?;
            // (whole frames only)
            for _ in 0..(frame - done % frame) % frame {
                w.write_all(&[0]).map_err(|e| e.to_string())?;
            }
            w.write_all(&footer(done.div_ceil(frame)))
                .map_err(|e| e.to_string())
        }),
        Make::Fx { audio, chain } => {
            let mut x = Vec::new();
            let n = f.frames as usize;
            audio.reads(&job.files, 0, n as i64).read(0, &mut x, n)?;
            fx::run(chain, &mut x);
            replace(&f.path, |w| {
                for from in (0..f.frames as usize).step_by(1 << 16) {
                    let to = (from + (1 << 16)).min(f.frames as usize);
                    let part: Vec<&[f32]> = x.iter().map(|c| &c[from..to]).collect();
                    w.write_all(&crate::proc::interleaved(&part))
                        .map_err(|e| e.to_string())?;
                }
                w.write_all(&footer(f.frames)).map_err(|e| e.to_string())
            })
        }
    }
}

/// Makes the files among `wanted` that are missing; returns how many decoders ran.
pub fn ensure(job: &Job, ff: &Ffmpeg, wanted: BTreeSet<usize>) -> Result<usize, String> {
    let wanted: Vec<usize> = wanted.into_iter().collect();
    let missing: Vec<usize> = par::map(wanted.len(), |i| {
        (!complete(&job.files[wanted[i]])).then_some(wanted[i])
    })
    .into_iter()
    .flatten()
    .collect();
    // (two parts of a programme may name the same file)
    let mut names = HashSet::new();
    let missing: Vec<usize> = missing
        .into_iter()
        .filter(|i| names.insert(&job.files[*i].path))
        .collect();
    let is_fx = |i: &usize| matches!(job.files[*i].make, Make::Fx { .. });
    let (fx, decodes): (Vec<usize>, Vec<usize>) = missing.into_iter().partition(is_fx);
    let mut started = 0;
    if !fx.is_empty() {
        let sources = fx.iter().flat_map(|i| match &job.files[*i].make {
            Make::Fx { audio, .. } => audio.files(0, job.files[*i].frames as i64),
            _ => 0..0,
        });
        started += ensure(job, ff, sources.collect())?;
    }
    let run = |list: &[usize]| -> Result<(), String> {
        par::map_n(list.len(), par::processes(), |i| {
            make(job, ff, &job.files[list[i]])
        })
        .into_iter()
        .collect()
    };
    run(&decodes)?;
    // (an effect holds its whole clip: side by side only as many as the largest one allowed would take)
    let mut rest = &fx[..];
    while !rest.is_empty() {
        let mut held = 0;
        let fits = rest.iter().take_while(|i| {
            let f = &job.files[**i];
            held += f.frames * f.channels as u64;
            held <= MAX_FX_SAMPLES
        });
        let n = fits.count().max(1);
        run(&rest[..n])?;
        rest = &rest[n..];
    }
    Ok(started + decodes.len())
}
