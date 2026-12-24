//! The colour of the output: what the file says about itself, the table from the working space to it, and HDR metadata.
use crate::error::{Error, Result};
use serde::Deserialize;
use std::path::PathBuf;

/// ITU-T H.273 code points, BT.709 unless said otherwise.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct OutputColor {
    pub primaries: u8,
    pub transfer: u8,
    /// 1 = BT.709, 9 = BT.2020.
    pub matrix: u8,
    /// A `.cube` file from the colours of the frame program to those of the output, read with tetrahedral interpolation.
    pub lut: Option<PathBuf>,
    pub mastering: Option<Mastering>,
    pub max_cll: Option<u16>,
    pub max_fall: Option<u16>,
}

/// The display the video was graded on: CIE xy of its primaries, and cd/m2.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Mastering {
    pub red: [f64; 2],
    pub green: [f64; 2],
    pub blue: [f64; 2],
    pub white: [f64; 2],
    pub max_nits: f64,
    pub min_nits: f64,
}

impl Default for OutputColor {
    fn default() -> Self {
        Self { primaries: 1, transfer: 1, matrix: 1, lut: None, mastering: None, max_cll: None, max_fall: None }
    }
}

impl OutputColor {
    pub fn check(&self) -> Result<()> {
        let names = [name(PRIMARIES, self.primaries), name(TRANSFERS, self.transfer), name(MATRICES, self.matrix)];
        if names.contains(&None) {
            return Err(Error::new("E_JOB_INVALID", format!("output colours {}/{}/{} are not known", self.primaries, self.transfer, self.matrix)));
        }
        Ok(())
    }

    /// The names ffmpeg has for the codes: primaries, transfer, matrix.
    pub fn names(&self) -> [&'static str; 3] {
        [name(PRIMARIES, self.primaries), name(TRANSFERS, self.transfer), name(MATRICES, self.matrix)].map(|n| n.unwrap_or("bt709"))
    }

    /// Kr, Kb of the matrix.
    pub fn weights(&self) -> [f32; 2] {
        if self.matrix == 9 { [0.2627, 0.0593] } else { [0.2126, 0.0722] }
    }

    /// The payload of a mastering display colour volume: G, B, R, white in 1/50000 and luminance in 1/10000 cd/m2.
    pub fn mdcv(&self) -> Option<Vec<u8>> {
        let m = self.mastering?;
        let mut v: Vec<u8> = [m.green, m.blue, m.red, m.white].iter().flatten().flat_map(|x| ((x * 50000.0).round() as u16).to_be_bytes()).collect();
        [m.max_nits, m.min_nits].iter().for_each(|x| v.extend_from_slice(&((x * 10000.0).round() as u32).to_be_bytes()));
        Some(v)
    }

    /// The payload of the content light level.
    pub fn clli(&self) -> Option<Vec<u8>> {
        (self.max_cll.is_some() || self.max_fall.is_some()).then(|| [self.max_cll.unwrap_or(0), self.max_fall.unwrap_or(0)].iter().flat_map(|x| x.to_be_bytes()).collect())
    }

    /// Both as an HEVC prefix SEI unit; empty without metadata.
    pub fn sei(&self) -> Vec<u8> {
        let mut body = vec![];
        for (kind, p) in [(137, self.mdcv()), (144, self.clli())] {
            if let Some(p) = p {
                body.extend_from_slice(&[kind, p.len() as u8]);
                body.extend(p);
            }
        }
        if body.is_empty() {
            return body;
        }
        body.push(0x80);
        let mut v = vec![39 << 1, 1];
        for b in body {
            // Emulation prevention.
            if b <= 3 && v.len() > 3 && v.ends_with(&[0, 0]) {
                v.push(3);
            }
            v.push(b);
        }
        v
    }

    pub fn table(&self) -> Result<Option<Cube>> {
        let Some(p) = &self.lut else { return Ok(None) };
        let bad = |m: String| Error::new("E_JOB_INVALID", format!("the output table: {m}"));
        if std::fs::metadata(p).map_err(|e| bad(e.to_string()))?.len() > 256 << 20 {
            return Err(bad("the file is too large".into()));
        }
        Cube::parse(&std::fs::read_to_string(p).map_err(|e| bad(e.to_string()))?).map(Some)
    }
}

type Names = &'static [(u8, &'static str)];
const PRIMARIES: Names = &[(1, "bt709"), (5, "bt470bg"), (6, "smpte170m"), (9, "bt2020"), (11, "smpte431"), (12, "smpte432")];
const TRANSFERS: Names = &[(1, "bt709"), (4, "gamma22"), (5, "gamma28"), (6, "smpte170m"), (8, "linear"), (13, "iec61966-2-1"), (14, "bt2020-10"), (15, "bt2020-12"), (16, "smpte2084"), (18, "arib-std-b67")];
const MATRICES: Names = &[(1, "bt709"), (9, "bt2020nc")];
fn name(of: Names, code: u8) -> Option<&'static str> {
    of.iter().find(|n| n.0 == code).map(|n| n.1)
}

/// A 3D table over 0..1: RGB triples, red fastest.
#[derive(Debug, Clone, PartialEq)]
pub struct Cube {
    pub size: usize,
    pub values: Vec<f32>,
}

impl Cube {
    pub fn parse(text: &str) -> Result<Self> {
        let bad = |m: &str| Error::new("E_JOB_INVALID", format!("the output table: {m}"));
        let (mut size, mut values) = (0, vec![]);
        for line in text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with(['#', 'T'])) {
            let mut words = line.split_ascii_whitespace();
            match words.clone().next() {
                Some("LUT_3D_SIZE") => size = words.nth(1).and_then(|w| w.parse().ok()).filter(|n| (2..=129).contains(n)).ok_or_else(|| bad("its size is not 2 to 129"))?,
                Some("DOMAIN_MIN") if words.clone().skip(1).all(|w| w.parse() == Ok(0.0f32)) => {}
                Some("DOMAIN_MAX") if words.clone().skip(1).all(|w| w.parse() == Ok(1.0f32)) => {}
                _ => {
                    for _ in 0..3 {
                        values.push(words.next().and_then(|w| w.parse::<f32>().ok()).filter(|v| v.is_finite()).ok_or_else(|| bad("a line is not understood"))?);
                    }
                    if size == 0 || values.len() > size * size * size * 3 {
                        return Err(bad("more values than its size says"));
                    }
                }
            }
        }
        if size == 0 || values.len() != size * size * size * 3 {
            return Err(bad("fewer values than its size says"));
        }
        Ok(Self { size, values })
    }
}
