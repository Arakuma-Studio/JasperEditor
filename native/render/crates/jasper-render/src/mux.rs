//! Writes one H.264/HEVC track into an MP4 file. Packets of several closed segments follow each other, which is how
//! parallel encoder sessions (and copied ranges) are joined without another process.
use crate::color::OutputColor;
use crate::demux::Codec;
use crate::error::{Error, Result};
use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::Path;

pub struct Mp4Writer {
    out: BufWriter<File>,
    codec: Codec,
    size: (u32, u32),
    fps: (u32, u32),
    headers: Vec<u8>,
    sizes: Vec<u32>,
    /// Display index of each packet, in decode order.
    pts: Vec<u64>,
    keys: Vec<u32>,
    mdat: u64,
    buf: Vec<u8>,
    /// Bits per sample.
    depth: u8,
    color: OutputColor,
    /// HDR metadata as a unit in front of every key picture.
    sei: Vec<u8>,
}

/// NAL units of an Annex B buffer, without start codes.
pub fn nals(data: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 3 <= data.len() {
        if data[i + 2] > 1 {
            i += 3;
        } else if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            starts.push(i);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::with_capacity(starts.len());
    for (k, &s) in starts.iter().enumerate() {
        let mut end = starts.get(k + 1).copied().unwrap_or(data.len());
        while end > s + 3 && data[end - 1] == 0 {
            end -= 1;
        }
        out.push(&data[s + 3..end]);
    }
    out
}

fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(body.len() + 8);
    v.extend_from_slice(&(body.len() as u32 + 8).to_be_bytes());
    v.extend_from_slice(kind);
    v.extend_from_slice(body);
    v
}
fn full(kind: &[u8; 4], flags: u32, body: &[u8]) -> Vec<u8> {
    boxed(kind, &[&flags.to_be_bytes(), body].concat())
}
fn words(w: &[u32]) -> Vec<u8> {
    w.iter().flat_map(|x| x.to_be_bytes()).collect()
}
const MATRIX: [u32; 9] = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

impl Mp4Writer {
    pub fn create(path: &Path, codec: Codec, size: (u32, u32), fps: (u32, u32), depth: u8, color: &OutputColor, headers: Vec<u8>) -> Result<Self> {
        if !matches!(codec, Codec::H264 | Codec::Hevc) {
            return Err(Error::new("E_JOB_INVALID", "only H.264 and HEVC are written"));
        }
        let mut out = BufWriter::with_capacity(1 << 20, File::create(path)?);
        let brand: &[u8] = if codec == Codec::H264 { b"isom\0\0\x02\0isomiso2avc1mp41" } else { b"isom\0\0\x02\0isomiso2hvc1mp41" };
        let ftyp = boxed(b"ftyp", brand);
        out.write_all(&ftyp)?;
        // 64-bit size, patched by `finish`.
        out.write_all(&[0, 0, 0, 1, b'm', b'd', b'a', b't', 0, 0, 0, 0, 0, 0, 0, 0])?;
        Ok(Self { out, codec, size, fps, headers, sizes: vec![], pts: vec![], keys: vec![], mdat: ftyp.len() as u64, buf: vec![], depth, color: color.clone(), sei: if codec == Codec::Hevc { color.sei() } else { vec![] } })
    }

    /// Adds an Annex B access unit in decode order; `pts` counts output frames.
    pub fn packet(&mut self, data: &[u8], pts: u64, key: bool) -> Result<()> {
        self.buf.clear();
        for n in Some(&self.sei[..]).filter(|s| key && !s.is_empty()).into_iter().chain(nals(data)) {
            self.buf.extend_from_slice(&(n.len() as u32).to_be_bytes());
            self.buf.extend_from_slice(n);
        }
        self.out.write_all(&self.buf)?;
        self.sizes.push(self.buf.len() as u32);
        self.pts.push(pts);
        if key {
            self.keys.push(self.sizes.len() as u32);
        }
        Ok(())
    }

    pub fn frames(&self) -> usize {
        self.sizes.len()
    }

    fn config(&self) -> Result<(Vec<u8>, &'static [u8; 4])> {
        let nals = nals(&self.headers);
        let bad = || Error::new("E_ENCODER", "the encoder gave no parameter sets");
        if self.codec == Codec::H264 {
            let sps: Vec<_> = nals.iter().filter(|n| n.first().is_some_and(|h| h & 31 == 7)).collect();
            let pps: Vec<_> = nals.iter().filter(|n| n.first().is_some_and(|h| h & 31 == 8)).collect();
            let s = sps.first().filter(|s| s.len() > 3 && !pps.is_empty()).ok_or_else(bad)?;
            let mut c = vec![1, s[1], s[2], s[3], 0xff, 0xe0 | sps.len() as u8];
            for n in &sps {
                c.extend_from_slice(&(n.len() as u16).to_be_bytes());
                c.extend_from_slice(n);
            }
            c.push(pps.len() as u8);
            for n in &pps {
                c.extend_from_slice(&(n.len() as u16).to_be_bytes());
                c.extend_from_slice(n);
            }
            if s[1] >= 100 {
                c.extend_from_slice(&[0xfd, 0xf8, 0xf8, 0]);
            }
            return Ok((boxed(b"avcC", &c), b"avc1"));
        }
        let of = |t: u8| nals.iter().filter(move |n| n.first().is_some_and(|h| h >> 1 & 63 == t)).collect::<Vec<_>>();
        let (vps, sps, pps) = (of(32), of(33), of(34));
        let s = sps.first().filter(|s| s.len() > 15 && !vps.is_empty() && !pps.is_empty()).ok_or_else(bad)?;
        // profile_tier_level follows the first payload byte; undo the emulation prevention.
        let mut ptl = Vec::new();
        for &b in &s[3..] {
            if !(b == 3 && ptl.ends_with(&[0, 0])) {
                ptl.push(b);
            }
        }
        if ptl.len() < 12 {
            return Err(bad());
        }
        let mut c = vec![1];
        c.extend_from_slice(&ptl[..12]);
        let depth = 0xf8 | (self.depth - 8) & 7;
        c.extend_from_slice(&[0xf0, 0, 0xfc, 0xfd, depth, depth, 0, 0, 0x0f, 3]);
        for (t, list) in [(32, vps), (33, sps), (34, pps)] {
            c.push(0x80 | t);
            c.extend_from_slice(&(list.len() as u16).to_be_bytes());
            for n in list {
                c.extend_from_slice(&(n.len() as u16).to_be_bytes());
                c.extend_from_slice(n);
            }
        }
        Ok((boxed(b"hvcC", &c), b"hvc1"))
    }

    /// Writes the index. Fails when the frames are not exactly 0..n once each.
    pub fn finish(mut self) -> Result<u64> {
        let n = self.sizes.len();
        let mut seen = vec![false; n];
        for &p in &self.pts {
            match seen.get_mut(p as usize) {
                Some(s) if !*s => *s = true,
                _ => return Err(Error::new("E_FRAME_ORDER", format!("frame {p} is repeated or out of range ({n} frames)"))),
            }
        }
        if n == 0 {
            return Err(Error::new("E_FRAME_ORDER", "no frames were written"));
        }
        let delay = self.pts.iter().enumerate().map(|(i, &p)| (i as u64).saturating_sub(p)).max().unwrap_or(0) as u32;
        let (scale, step) = (self.fps.0, self.fps.1);
        let ticks = n as u64 * step as u64;
        let ticks = u32::try_from(ticks).map_err(|_| Error::new("E_JOB_INVALID", "the video is too long for its time base"))?;
        let movie = (ticks as u64 * 1000 / scale as u64) as u32;
        let (w, h) = self.size;

        let (config, fourcc) = self.config()?;
        let mut entry = vec![0u8; 6];
        entry.extend_from_slice(&[0, 1]);
        entry.extend_from_slice(&[0; 16]);
        entry.extend_from_slice(&(w as u16).to_be_bytes());
        entry.extend_from_slice(&(h as u16).to_be_bytes());
        entry.extend_from_slice(&words(&[0x480000, 0x480000, 0]));
        entry.extend_from_slice(&[0, 1]);
        entry.extend_from_slice(&[0; 32]);
        entry.extend_from_slice(&[0, 24, 0xff, 0xff]);
        entry.extend_from_slice(&config);
        let c = &self.color;
        entry.extend_from_slice(&boxed(b"colr", &[b"nclx", &[0, c.primaries, 0, c.transfer, 0, c.matrix, 0][..]].concat()));
        for (kind, p) in [(b"mdcv", c.mdcv()), (b"clli", c.clli())] {
            if let Some(p) = p {
                entry.extend_from_slice(&boxed(kind, &p));
            }
        }
        entry.extend_from_slice(&boxed(b"pasp", &words(&[1, 1])));
        let stsd = full(b"stsd", 0, &[words(&[1]), boxed(fourcc, &entry)].concat());

        let mut ctts: Vec<(u32, u32)> = Vec::new();
        for (i, &p) in self.pts.iter().enumerate() {
            let off = (p + delay as u64 - i as u64) as u32 * step;
            match ctts.last_mut() {
                Some((c, o)) if *o == off => *c += 1,
                _ => ctts.push((1, off)),
            }
        }
        let mut stbl = vec![stsd, full(b"stts", 0, &words(&[1, n as u32, step]))];
        if delay > 0 {
            let mut b = words(&[ctts.len() as u32]);
            ctts.iter().for_each(|&(c, o)| b.extend_from_slice(&words(&[c, o])));
            stbl.push(full(b"ctts", 0, &b));
        }
        stbl.push(full(b"stss", 0, &[words(&[self.keys.len() as u32]), words(&self.keys)].concat()));
        stbl.push(full(b"stsc", 0, &words(&[1, 1, 1, 1])));
        stbl.push(full(b"stsz", 0, &[words(&[0, n as u32]), words(&self.sizes)].concat()));
        let mut at = self.mdat + 16;
        let mut co = words(&[n as u32]);
        for &s in &self.sizes {
            co.extend_from_slice(&at.to_be_bytes());
            at += s as u64;
        }
        stbl.push(full(b"co64", 0, &co));

        let minf = [full(b"vmhd", 1, &[0; 8]), boxed(b"dinf", &full(b"dref", 0, &[words(&[1]), full(b"url ", 1, &[])].concat())), boxed(b"stbl", &stbl.concat())].concat();
        let mdia = [full(b"mdhd", 0, &words(&[0, 0, scale, ticks, 0x55c40000])), full(b"hdlr", 0, &[words(&[0]), b"vide".to_vec(), vec![0; 12], b"VideoHandler\0".to_vec()].concat()), boxed(b"minf", &minf)].concat();
        let tkhd = full(b"tkhd", 3, &[words(&[0, 0, 1, 0, movie, 0, 0, 0, 0]), words(&MATRIX), words(&[w << 16, h << 16])].concat());
        let elst = full(b"elst", 0, &words(&[1, movie, delay * step, 0x10000]));
        let trak = boxed(b"trak", &[tkhd, boxed(b"edts", &elst), boxed(b"mdia", &mdia)].concat());
        let mvhd = full(b"mvhd", 0, &[words(&[0, 0, 1000, movie, 0x10000, 0x01000000, 0, 0]), words(&MATRIX), words(&[0, 0, 0, 0, 0, 0, 2])].concat());
        self.out.write_all(&boxed(b"moov", &[mvhd, trak].concat()))?;
        self.out.flush()?;
        let mut f = self.out.into_inner().map_err(|e| Error::from(e.into_error()))?;
        f.seek(SeekFrom::Start(self.mdat + 8))?;
        f.write_all(&(at - self.mdat).to_be_bytes())?;
        f.sync_all()?;
        Ok(n as u64)
    }
}
