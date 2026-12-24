//! MP4/MOV sample index: exact frame addressing without a demuxer process. Other containers are first copied into an
//! MP4 by ffmpeg (`ff::remux`). Every size and count comes from an untrusted file and is checked against the file.
use crate::error::{Error, Result};
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::Path;

/// Largest `moov` accepted: about 20 hours of 60 fps video.
const MAX_MOOV: u64 = 256 << 20;
const MAX_SAMPLE: u32 = 64 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    H264,
    Hevc,
    Av1,
    Vp9,
    /// Only the index is of use (ProRes…): ffmpeg decodes the file.
    Other,
}

#[derive(Debug, Clone, Copy)]
pub struct Sample {
    pub offset: u64,
    pub size: u32,
    pub key: bool,
    /// Composition time in track units (without the edit list).
    pub pts: i64,
}

/// H.273 code points and the range flag.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Color {
    pub primaries: u8,
    pub transfer: u8,
    pub matrix: u8,
    pub full_range: bool,
}

pub struct Video {
    file: File,
    pub codec: Codec,
    pub width: u32,
    pub height: u32,
    pub timescale: u32,
    pub color: Option<Color>,
    /// Samples in decode order.
    pub samples: Vec<Sample>,
    /// Display order: `order[frame]` = sample index.
    pub order: Vec<u32>,
    /// Inverse of `order`.
    pub frame_of: Vec<u32>,
    /// Parameter sets in Annex B form, sent before the first sample of every run.
    pub headers: Vec<u8>,
    nal_len: usize,
    /// Bits per sample of a 4:2:0 H.264 or HEVC stream; 0 = something else.
    pub depth: u32,
    /// Some frames last a tick more than others.
    uneven: bool,
}

fn bad(msg: impl Into<String>) -> Error {
    Error::new("E_MEDIA_INVALID", msg)
}

struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        if n > self.0.len() {
            return Err(bad("truncated MP4 box"));
        }
        let (a, b) = self.0.split_at(n);
        self.0 = b;
        Ok(a)
    }
    fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16> {
        let b = self.take(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }
    fn u32(&mut self) -> Result<u32> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn u64(&mut self) -> Result<u64> {
        Ok(((self.u32()? as u64) << 32) | self.u32()? as u64)
    }
    /// The next child box: type and payload.
    fn next_box(&mut self) -> Result<Option<([u8; 4], &'a [u8])>> {
        if self.0.len() < 8 {
            return Ok(None);
        }
        let mut size = self.u32()? as u64;
        let t = self.take(4)?;
        let kind = [t[0], t[1], t[2], t[3]];
        let mut head = 8;
        if size == 1 {
            size = self.u64()?;
            head = 16;
        } else if size == 0 {
            size = self.0.len() as u64 + 8;
        }
        let body = size.checked_sub(head).ok_or_else(|| bad("MP4 box smaller than its header"))?;
        Ok(Some((kind, self.take(usize::try_from(body).map_err(|_| bad("MP4 box too large"))?)?)))
    }
}

fn find<'a>(data: &'a [u8], path: &[&[u8; 4]]) -> Result<Option<&'a [u8]>> {
    let Some((first, rest)) = path.split_first() else { return Ok(Some(data)) };
    let mut r = Reader(data);
    while let Some((kind, body)) = r.next_box()? {
        if &kind == *first {
            return find(body, rest);
        }
    }
    Ok(None)
}

fn need<'a>(data: &'a [u8], path: &[&[u8; 4]]) -> Result<&'a [u8]> {
    find(data, path)?.ok_or_else(|| bad(format!("MP4 without a {} box", String::from_utf8_lossy(path[path.len() - 1]))))
}

/// A table with a 32-bit entry count whose entries of `size` bytes must be present in the box.
fn table<'a>(r: &mut Reader<'a>, size: usize) -> Result<std::slice::ChunksExact<'a, u8>> {
    let n = r.u32()? as usize;
    let bytes = n.checked_mul(size).ok_or_else(|| bad("MP4 table too large"))?;
    Ok(r.take(bytes)?.chunks_exact(size))
}
fn be32(b: &[u8]) -> u32 {
    u32::from_be_bytes([b[0], b[1], b[2], b[3]])
}

fn read_moov(file: &File) -> Result<Vec<u8>> {
    let len = file.metadata()?.len();
    let mut at = 0u64;
    while at + 8 <= len {
        let mut h = [0u8; 16];
        let n = file.read_at(&mut h, at)?;
        if n < 8 {
            break;
        }
        let mut size = be32(&h) as u64;
        let mut head = 8;
        if size == 1 && n >= 16 {
            size = u64::from_be_bytes([h[8], h[9], h[10], h[11], h[12], h[13], h[14], h[15]]);
            head = 16;
        } else if size == 0 {
            size = len - at;
        }
        if size < head || size > len - at {
            return Err(bad("damaged MP4 box sizes"));
        }
        if &h[4..8] == b"moov" {
            if size > MAX_MOOV {
                return Err(bad("MP4 index too large"));
            }
            let mut buf = vec![0; (size - head) as usize];
            file.read_exact_at(&mut buf, at + head)?;
            return Ok(buf);
        }
        at += size;
    }
    Err(bad("not an MP4/MOV file with an index"))
}

impl Video {
    /// Opens the first video track.
    pub fn open(path: &Path) -> Result<Self> {
        let file = File::open(path).map_err(|e| Error::new("E_MEDIA_MISSING", format!("cannot open the media file: {e}")))?;
        let file_len = file.metadata()?.len();
        let moov = read_moov(&file)?;
        if find(&moov, &[b"mvex"])?.is_some() {
            return Err(Error::new("E_MEDIA_UNSUPPORTED", "fragmented MP4"));
        }
        let mut r = Reader(&moov);
        while let Some((kind, trak)) = r.next_box()? {
            if &kind != b"trak" {
                continue;
            }
            let hdlr = need(trak, &[b"mdia", b"hdlr"])?;
            if hdlr.get(8..12) == Some(b"vide") {
                return Self::track(file, file_len, trak);
            }
        }
        Err(bad("the file has no video track"))
    }

    fn track(file: File, file_len: u64, trak: &[u8]) -> Result<Self> {
        let mut mdhd = Reader(need(trak, &[b"mdia", b"mdhd"])?);
        let v = mdhd.u32()? >> 24;
        mdhd.take(if v == 1 { 16 } else { 8 })?;
        let timescale = mdhd.u32()?.max(1);
        let stbl = need(trak, &[b"mdia", b"minf", b"stbl"])?;

        let mut stsd = Reader(need(stbl, &[b"stsd"])?);
        stsd.take(4)?;
        if stsd.u32()? != 1 {
            return Err(Error::new("E_MEDIA_UNSUPPORTED", "video track with several sample descriptions"));
        }
        let (fourcc, entry) = stsd.next_box()?.ok_or_else(|| bad("empty sample description"))?;
        let codec = match &fourcc {
            b"avc1" | b"avc3" => Codec::H264,
            b"hvc1" | b"hev1" => Codec::Hevc,
            b"av01" => Codec::Av1,
            b"vp09" => Codec::Vp9,
            _ => Codec::Other,
        };
        let mut e = Reader(entry);
        e.take(24)?;
        let (width, height) = (e.u16()? as u32, e.u16()? as u32);
        if width == 0 || height == 0 {
            return Err(bad("video without a size"));
        }
        e.take(50)?;
        let boxes = e.0;
        let (mut headers, mut nal_len, mut depth) = (Vec::new(), 0, 0);
        match codec {
            Codec::H264 => {
                let mut c = Reader(need(boxes, &[b"avcC"])?);
                let profile = c.take(4)?[1];
                depth = if matches!(profile, 66 | 77 | 88 | 100) { 8 } else { 0 };
                nal_len = (c.u8()? & 3) as usize + 1;
                for mask in [0x1f, 0xff] {
                    for _ in 0..c.u8()? & mask {
                        let n = c.u16()? as usize;
                        headers.extend_from_slice(&[0, 0, 0, 1]);
                        headers.extend_from_slice(c.take(n)?);
                    }
                }
            }
            Codec::Hevc => {
                let mut c = Reader(need(boxes, &[b"hvcC"])?);
                let head = c.take(21)?;
                depth = if head[16] & 3 == 1 { 8 + u32::from(head[17] & 7) } else { 0 };
                nal_len = (c.u8()? & 3) as usize + 1;
                for _ in 0..c.u8()? {
                    c.u8()?;
                    for _ in 0..c.u16()? {
                        let n = c.u16()? as usize;
                        headers.extend_from_slice(&[0, 0, 0, 1]);
                        headers.extend_from_slice(c.take(n)?);
                    }
                }
            }
            Codec::Av1 => headers.extend_from_slice(need(boxes, &[b"av1C"])?.get(4..).unwrap_or_default()),
            Codec::Vp9 | Codec::Other => {}
        }
        let color = match find(boxes, &[b"colr"])? {
            Some(c) if matches!(c.get(..4), Some(b"nclx" | b"nclc")) => {
                let nclx = &c[..4] == b"nclx";
                let mut c = Reader(&c[4..]);
                Some(Color { primaries: c.u16()? as u8, transfer: c.u16()? as u8, matrix: c.u16()? as u8, full_range: nclx && c.u8().unwrap_or(0) & 0x80 != 0 })
            }
            _ => None,
        };

        // Sizes; the count is bounded by the box (or by the file for a constant size).
        let mut stsz = Reader(need(stbl, &[b"stsz"])?);
        stsz.take(4)?;
        let constant = stsz.u32()?;
        let mut samples: Vec<Sample> = if constant == 0 {
            table(&mut stsz, 4)?.map(|b| Sample { offset: 0, size: be32(b), key: false, pts: 0 }).collect()
        } else {
            let n = stsz.u32()? as u64;
            if n.saturating_mul(constant as u64) > file_len {
                return Err(bad("more samples than the file can hold"));
            }
            vec![Sample { offset: 0, size: constant, key: false, pts: 0 }; n as usize]
        };
        let count = samples.len();
        if count == 0 {
            return Err(bad("empty video track"));
        }

        let mut stts = Reader(need(stbl, &[b"stts"])?);
        stts.take(4)?;
        let (mut i, mut t) = (0, 0i64);
        for b in table(&mut stts, 8)? {
            let (n, d) = (be32(b) as usize, be32(&b[4..]) as i64);
            for s in samples.iter_mut().skip(i).take(n) {
                s.pts = t;
                t += d;
            }
            i = i.saturating_add(n);
        }
        if i < count {
            return Err(bad("time table shorter than the track"));
        }
        if let Some(b) = find(stbl, &[b"ctts"])? {
            let mut ctts = Reader(b);
            ctts.take(4)?;
            let mut i = 0usize;
            for b in table(&mut ctts, 8)? {
                let (n, d) = (be32(b) as usize, be32(&b[4..]) as i32 as i64);
                for s in samples.iter_mut().skip(i).take(n) {
                    s.pts += d;
                }
                i = i.saturating_add(n);
            }
        }
        match find(stbl, &[b"stss"])? {
            Some(b) => {
                let mut r = Reader(b);
                r.take(4)?;
                for b in table(&mut r, 4)? {
                    if let Some(s) = (be32(b) as usize).checked_sub(1).and_then(|k| samples.get_mut(k)) {
                        s.key = true;
                    }
                }
            }
            None => samples.iter_mut().for_each(|s| s.key = true),
        }
        if !samples[0].key {
            return Err(bad("the video does not start with a key frame"));
        }

        let chunks: Vec<u64> = if let Some(b) = find(stbl, &[b"co64"])? {
            let mut r = Reader(b);
            r.take(4)?;
            table(&mut r, 8)?.map(|b| ((be32(b) as u64) << 32) | be32(&b[4..]) as u64).collect()
        } else {
            let mut r = Reader(need(stbl, &[b"stco"])?);
            r.take(4)?;
            table(&mut r, 4)?.map(|b| be32(b) as u64).collect()
        };
        let mut r = Reader(need(stbl, &[b"stsc"])?);
        r.take(4)?;
        let stsc: Vec<(usize, usize)> = table(&mut r, 12)?.map(|b| (be32(b) as usize, be32(&b[4..]) as usize)).collect();
        let mut i = 0;
        for (k, &(first, per)) in stsc.iter().enumerate() {
            let end = stsc.get(k + 1).map_or(chunks.len() + 1, |n| n.0);
            for c in first..end {
                let Some(&base) = c.checked_sub(1).and_then(|c| chunks.get(c)) else { return Err(bad("damaged chunk table")) };
                let mut at = base;
                for _ in 0..per {
                    let Some(s) = samples.get_mut(i) else { break };
                    s.offset = at;
                    at = at.saturating_add(s.size as u64);
                    if at > file_len || s.size > MAX_SAMPLE {
                        return Err(bad("a frame lies outside the file"));
                    }
                    i += 1;
                }
            }
        }
        if i < count {
            return Err(bad("chunk table shorter than the track"));
        }

        let mut order: Vec<u32> = (0..count as u32).collect();
        order.sort_by_key(|&i| samples[i as usize].pts);
        let mut frame_of = vec![0u32; count];
        for (f, &s) in order.iter().enumerate() {
            frame_of[s as usize] = f as u32;
        }
        let gap = |w: &[u32]| samples[w[1] as usize].pts - samples[w[0] as usize].pts;
        let uneven = order.windows(2).any(|w| gap(w) != gap(&order[..2]));
        Ok(Self { file, codec, width, height, timescale, color, samples, order, frame_of, headers, nal_len, depth, uneven })
    }

    /// The picture a source use names, by integer time (flicks from the first picture): the nearest one, the earlier on a
    /// tie; or with `at` the last one that has started, half a tick of tolerance included when the duration of a frame
    /// is not a whole number of ticks.
    pub fn frame_at(&self, time: i64, at: bool) -> u32 {
        let first = self.pts(0);
        let (scale, count) = (i128::from(self.timescale), self.frames());
        // Twice the time in ticks, times the flicks of a second.
        let flicks = i128::from(crate::transport::FLICKS);
        let want = 2 * i128::from(time) * scale;
        let start = |f: u32| 2 * i128::from(self.pts(f) - first) * flicks;
        let slack = if at && self.uneven { flicks } else { 0 };
        let next = self.order.partition_point(|&s| 2 * i128::from(self.samples[s as usize].pts - first) * flicks <= want + slack) as u32;
        let f = next.saturating_sub(1);
        if at || next == 0 || next >= count {
            return f;
        }
        if start(next) - want < want - start(f) { next } else { f }
    }

    /// Seconds from the first picture.
    pub fn time(&self, frame: u32) -> f64 {
        (self.pts(frame) - self.pts(0)) as f64 / f64::from(self.timescale)
    }

    fn pts(&self, frame: u32) -> i64 {
        self.samples[self.order[frame as usize] as usize].pts
    }

    pub fn frames(&self) -> u32 {
        self.order.len() as u32
    }

    /// The sample to start decoding from to show `frame`: the last key frame not after it in both orders.
    pub fn key_before(&self, frame: u32) -> u32 {
        let s = self.order[frame as usize];
        let pts = self.samples[s as usize].pts;
        (0..=s).rev().find(|&k| self.samples[k as usize].key && self.samples[k as usize].pts <= pts).unwrap_or(0)
    }

    /// Frames that depend on the key frame `frame` is decoded from (at most 600 are counted).
    pub fn group(&self, frame: u32) -> u32 {
        let k = self.key_before(frame) as usize;
        self.samples[k + 1..].iter().take(599).position(|s| s.key).map_or_else(|| (self.samples.len() - k).min(600), |n| n + 1) as u32
    }

    /// Reads a sample into `out` as an Annex B access unit (H.264, HEVC) or as stored. Returns whether other frames
    /// may refer to it (false only for H.264 pictures with nal_ref_idc 0).
    pub fn read(&self, sample: u32, out: &mut Vec<u8>) -> Result<bool> {
        let s = self.samples[sample as usize];
        let start = out.len();
        out.resize(start + s.size as usize, 0);
        self.file.read_exact_at(&mut out[start..], s.offset)?;
        if self.nal_len == 0 {
            return Ok(true);
        }
        let mut reference = self.codec != Codec::H264;
        let data = &mut out[start..];
        if self.nal_len == 4 {
            // Same length as a start code: rewritten in place.
            let mut at = 0usize;
            while at + 4 < data.len() {
                let n = be32(&data[at..]) as usize;
                if n == 0 || n > data.len() - at - 4 {
                    return Err(bad(format!("damaged frame {sample}")));
                }
                data[at..at + 4].copy_from_slice(&[0, 0, 0, 1]);
                reference |= self.codec == Codec::H264 && matches!(data[at + 4] & 0x1f, 1..=5) && data[at + 4] & 0x60 != 0;
                at += 4 + n;
            }
        } else {
            let raw = out.split_off(start);
            let mut r = Reader(&raw);
            while r.0.len() > self.nal_len {
                let n = r.take(self.nal_len)?.iter().fold(0usize, |a, b| a << 8 | *b as usize);
                let nal = r.take(n)?;
                reference |= self.codec == Codec::H264 && nal.first().is_some_and(|h| matches!(h & 0x1f, 1..=5) && h & 0x60 != 0);
                out.extend_from_slice(&[0, 0, 0, 1]);
                out.extend_from_slice(nal);
            }
        }
        Ok(reference)
    }
}
