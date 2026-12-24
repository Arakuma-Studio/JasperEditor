//! AAC in parallel. ffmpeg's encoder runs on one core; AAC-LC frames depend on their neighbours only through the
//! window overlap (and the encoder's slowly moving rate and psychoacoustic state), so the programme is encoded in
//! fixed pieces, each started `PRE` frames early to settle that state. Pieces join at a frame where both encodes chose
//! the same window sequence and shape for the frame before it: there the decoder's overlap-add is the one either
//! encode alone would give. The grid is fixed: the bytes do not depend on the machine's core count.
use crate::pipe;
use jasper_audio_dsp::par;

pub const FRAME: usize = 1024;
/// Frames per piece (about 16 s at 48 kHz).
const PIECE: usize = 750;
const PRE: usize = 24;
/// Frames a piece runs past its end: room to pick a join.
const POST: usize = 8;

pub struct Encoded {
    /// Raw AAC frames (no ADTS headers) in order; frame `i` ends at sample `i * 1024` (frame 0 is priming).
    pub frames: Vec<Vec<u8>>,
    pub header: [u8; 7],
    /// Joins without a frame where both sides agree (none is expected; a click risk the decoded check would hear).
    pub rough: usize,
    /// Frame index of every join.
    pub joins: Vec<usize>,
}

/// Window sequence and shape of every channel of a raw data block (stereo pair or single channel).
fn windows(f: &[u8]) -> Option<[u8; 2]> {
    let bit = |i: usize| f.get(i / 8).map(|b| (b >> (7 - i % 8)) & 1);
    let bits =
        |i: usize, n: usize| (i..i + n).try_fold(0u32, |v, k| bit(k).map(|b| v << 1 | b as u32));
    match bits(0, 3)? {
        1 if bit(7)? == 1 => {
            let w = bits(9, 3)? as u8; // element id 3, tag 4, common_window, reserved, sequence 2, shape 1
            Some([w, w])
        }
        // separate windows: only the first channel's can be read without decoding the spectrum
        1 => Some([bits(8 + 8 + 1, 3)? as u8, 0x80]),
        0 => Some([bits(7 + 8 + 1, 3)? as u8, 0]),
        _ => None,
    }
}

fn split_adts(b: &[u8]) -> Vec<&[u8]> {
    let mut out = Vec::new();
    let mut i = 0;
    while i + 7 <= b.len() && b[i] == 0xff && b[i + 1] & 0xf0 == 0xf0 {
        let len =
            ((b[i + 3] as usize & 3) << 11) | (b[i + 4] as usize) << 3 | (b[i + 5] as usize) >> 5;
        if len < 7 || i + len > b.len() {
            break;
        }
        out.push(&b[i..i + len]);
        i += len;
    }
    out
}

pub fn encode(ffmpeg: &str, sr: u32, l: &[f32], r: &[f32], kbps: u32) -> Result<Encoded, String> {
    let n = l.len();
    let total = n.div_ceil(FRAME) + 1; // with the priming frame
    let pieces = total.div_ceil(PIECE);
    let parts = par::map(pieces, |p| -> Result<(usize, Vec<u8>), String> {
        let first = (p * PIECE).saturating_sub(if p == 0 { 0 } else { PRE });
        // frame i covers the 2048 samples that end at i * 1024
        let end = (((p + 1) * PIECE + POST) * FRAME).min(n);
        let from = (first * FRAME).min(n);
        let mut x = Vec::with_capacity((end - from) * 2);
        for (a, b) in l[from..end].iter().zip(&r[from..end]) {
            x.push(*a);
            x.push(*b);
        }
        let a = pipe::args(&[
            "-f",
            "f32le",
            "-ar",
            &sr.to_string(),
            "-ac",
            "2",
            "-i",
            "pipe:0",
            "-af",
            "aformat=sample_fmts=fltp:channel_layouts=stereo",
            "-c:a",
            "aac",
            "-b:a",
            &format!("{kbps}k"),
            "-threads",
            "1",
            "-f",
            "adts",
            "pipe:1",
        ]);
        Ok((first, pipe::run(ffmpeg, &a, Some(pipe::bytes(&x)), 0)?))
    });
    let parts = parts.into_iter().collect::<Result<Vec<_>, _>>()?;
    let split: Vec<(usize, Vec<&[u8]>)> = parts.iter().map(|(f, b)| (*f, split_adts(b))).collect();
    let mut frames: Vec<Vec<u8>> = Vec::with_capacity(total);
    let mut rough = 0;
    let mut joins = Vec::new();
    let raw = |f: &[u8]| f[7..].to_vec();
    for (p, (first, list)) in split.iter().enumerate() {
        if p == 0 {
            frames.extend(list.iter().take(total).map(|f| raw(f)));
            continue;
        }
        // `frames` runs POST frames past this piece's start: join where the frame before has the same windows in both
        let at = p * PIECE;
        let agree = |i: usize| {
            let mine = list.get(i.checked_sub(first + 1)?)?;
            let w = windows(&mine[7..])?;
            (windows(frames.get(i - 1)?)? == w && w[1] & 0x80 == 0).then_some(i)
        };
        let join = (at..at + POST)
            .chain((at - PRE / 2..at).rev())
            .find_map(agree)
            .unwrap_or_else(|| {
                rough += 1;
                at
            });
        joins.push(join);
        frames.truncate(join);
        frames.extend(list.iter().skip(join - first).map(|f| raw(f)));
    }
    frames.truncate(total);
    let mut header = [0u8; 7];
    header.copy_from_slice(
        split
            .first()
            .and_then(|s| s.1.first())
            .ok_or("ffmpeg encoded nothing")?
            .get(..7)
            .unwrap(),
    );
    Ok(Encoded {
        frames,
        header,
        rough,
        joins,
    })
}

fn adts(h: &[u8; 7], f: &[u8], out: &mut Vec<u8>) {
    let len = f.len() + 7;
    let mut h = *h;
    h[3] = h[3] & 0xfc | (len >> 11) as u8 & 3;
    h[4] = (len >> 3) as u8;
    h[5] = (len << 5) as u8 | h[5] & 0x1f;
    out.extend_from_slice(&h);
    out.extend_from_slice(f);
}

/// Decodes the frames side by side: planar samples, aligned with the encoder's input, `n` long.
pub fn decode(ffmpeg: &str, e: &Encoded, n: usize) -> Result<[Vec<f32>; 2], String> {
    const D: usize = 1500;
    let total = e.frames.len();
    let parts = par::map(total.div_ceil(D), |p| -> Result<Vec<f32>, String> {
        let a = p * D;
        let pre = a.min(2);
        let mut b = Vec::new();
        for f in &e.frames[a - pre..(a + D).min(total)] {
            adts(&e.header, f, &mut b);
        }
        let args = pipe::args(&[
            "-f", "aac", "-i", "pipe:0", "-f", "f32le", "-ac", "2", "pipe:1",
        ]);
        let mut v = pipe::f32s(pipe::run(ffmpeg, &args, Some(&b), (D + 2) * FRAME * 8)?);
        v.drain(..(pre * FRAME * 2).min(v.len()));
        Ok(v)
    });
    let mut out = [Vec::with_capacity(n + FRAME), Vec::with_capacity(n + FRAME)];
    let mut skip = FRAME; // the priming frame's output
    for p in parts {
        let p = p?;
        for s in p[(skip * 2).min(p.len())..].chunks_exact(2) {
            out[0].push(s[0]);
            out[1].push(s[1]);
        }
        skip = 0;
    }
    for c in &mut out {
        c.resize(n, 0.0);
    }
    Ok(out)
}

/// An M4A of the frames: the priming frame cut by an edit list, as ffmpeg's muxer writes it.
pub fn m4a(e: &Encoded, sr: u32, n: usize) -> Vec<u8> {
    fn boxed(kind: &[u8; 4], parts: &[&[u8]]) -> Vec<u8> {
        let len = 8 + parts.iter().map(|p| p.len()).sum::<usize>();
        let mut b = (len as u32).to_be_bytes().to_vec();
        b.extend_from_slice(kind);
        for p in parts {
            b.extend_from_slice(p);
        }
        b
    }
    let u32s = |v: &[u32]| v.iter().flat_map(|x| x.to_be_bytes()).collect::<Vec<u8>>();
    let matrix = u32s(&[0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x4000_0000]);
    let ms = (n as u64 * 1000).div_ceil(sr as u64) as u32;
    let media = (n + FRAME) as u32;
    let count = e.frames.len() as u32;
    let bytes: usize = e.frames.iter().map(|f| f.len()).sum();
    let rate = (bytes as f64 * 8.0 * sr as f64 / n.max(1) as f64) as u32;
    let ftyp = boxed(b"ftyp", &[b"isom", &512u32.to_be_bytes(), b"isomiso2mp41"]);
    let (profile, sfi, ch) = (
        e.header[2] >> 6,
        (e.header[2] >> 2) & 15,
        (e.header[2] & 1) << 2 | e.header[3] >> 6,
    );
    let asc = [
        (profile + 1) << 3 | sfi >> 1,
        sfi << 7 | ch << 3,
        0x56,
        0xe5,
        0x00,
    ];
    let mut es = vec![
        0, 0, 0, 0, 3, 0x80, 0x80, 0x80, 0x25, 0, 1, 0, 4, 0x80, 0x80, 0x80, 0x17, 0x40, 0x15, 0,
        0, 0,
    ];
    es.extend(u32s(&[rate, rate]));
    es.extend([5, 0x80, 0x80, 0x80, 5]);
    es.extend(asc);
    es.extend([6, 0x80, 0x80, 0x80, 1, 2]);
    let mut entry = vec![0, 0, 0, 0, 0, 0, 0, 1];
    entry.extend(u32s(&[0, 0, 2 << 16 | 16, 0, sr << 16]));
    let mp4a = boxed(b"mp4a", &[&entry, &boxed(b"esds", &[&es])]);
    let last = media - (count - 1) * FRAME as u32;
    let sizes = u32s(&e.frames.iter().map(|f| f.len() as u32).collect::<Vec<_>>());
    let table = |data_at: u32| {
        boxed(
            b"stbl",
            &[
                &boxed(b"stsd", &[&u32s(&[0, 1]), &mp4a]),
                &boxed(b"stts", &[&u32s(&[0, 2, count - 1, FRAME as u32, 1, last])]),
                &boxed(b"stsc", &[&u32s(&[0, 1, 1, count, 1])]),
                &boxed(b"stsz", &[&u32s(&[0, 0, count]), &sizes]),
                &boxed(b"stco", &[&u32s(&[0, 1, data_at])]),
            ],
        )
    };
    let data_at = (ftyp.len() + 8) as u32;
    let minf = boxed(
        b"minf",
        &[
            &boxed(b"smhd", &[&u32s(&[0, 0])]),
            &boxed(
                b"dinf",
                &[&boxed(
                    b"dref",
                    &[&u32s(&[0, 1]), &boxed(b"url ", &[&u32s(&[1])])],
                )],
            ),
            &table(data_at),
        ],
    );
    let mdia = boxed(
        b"mdia",
        &[
            &boxed(b"mdhd", &[&u32s(&[0, 0, 0, sr, media, 0x55c4_0000])]),
            &boxed(
                b"hdlr",
                &[&u32s(&[0, 0]), b"soun", &[0; 12], b"SoundHandler\0"],
            ),
            &minf,
        ],
    );
    let mut tkhd = u32s(&[3, 0, 0, 1, 0, ms, 0, 0, 0x1, 0x0100_0000]);
    tkhd.extend(&matrix);
    tkhd.extend(u32s(&[0, 0]));
    let trak = boxed(
        b"trak",
        &[
            &boxed(b"tkhd", &[&tkhd]),
            &boxed(
                b"edts",
                &[&boxed(
                    b"elst",
                    &[&u32s(&[0, 1, ms, FRAME as u32, 0x10000])],
                )],
            ),
            &mdia,
        ],
    );
    let mut mvhd = u32s(&[0, 0, 0, 1000, ms, 0x10000, 0x0100_0000, 0, 0]);
    mvhd.extend(&matrix);
    mvhd.extend(u32s(&[0, 0, 0, 0, 0, 0, 2]));
    let moov = boxed(b"moov", &[&boxed(b"mvhd", &[&mvhd]), &trak]);
    let mut out = ftyp;
    out.reserve(bytes + 8 + moov.len());
    out.extend_from_slice(&((bytes + 8) as u32).to_be_bytes());
    out.extend_from_slice(b"mdat");
    for f in &e.frames {
        out.extend_from_slice(f);
    }
    out.extend_from_slice(&moov);
    out
}
