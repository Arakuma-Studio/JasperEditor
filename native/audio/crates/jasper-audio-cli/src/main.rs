//! `jasper-audio session`: the audio engine's render process. The first line of stdin is a job (`job.rs`), every other
//! line a request, answered by one line of stdout: `{"id", "result"}` or `{"id", "error"}`. When stdin ends it stops
//! what it is doing, writes what later sessions can use, and ends.
//! `apps/engine/src/audio/native/session.ts` is the other side.
mod aac;
mod files;
mod fx;
mod job;
mod lane;
mod mix;
mod pack;
mod plan;
mod proc;
mod programme;
#[cfg(test)]
mod tests;

use jasper_audio_dsp::loudness::Summary;
use programme::{Pass, Programme, Stream};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{BufRead, Read, Write};
use std::sync::Arc;

/// Longest line of input.
const MAX_LINE: u64 = 1 << 30;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Op {
    /// Mixes the job's clips (or some of them) and measures the mix; the later requests are about it.
    Mix {
        #[serde(default)]
        clips: Option<Vec<usize>>,
    },
    /// Measures a delivery pass.
    Pass { pass: Pass },
    /// The limiter's gain reduction in a delivery pass.
    Reduction { pass: Pass },
    /// Writes the mix, or a delivery pass over it, as a float32 WAV.
    Wav {
        #[serde(default)]
        pass: Option<Pass>,
        out: String,
    },
    /// Writes samples `[from, to)` of the mix of some clips as interleaved float32 (no header).
    Stem {
        clips: Vec<usize>,
        from: usize,
        to: usize,
        out: String,
    },
    /// Decodes the sources of every clip (those that are not there yet).
    Decode,
    /// Encodes the mix, or a delivery pass over it, as AAC in an M4A and measures it decoded.
    #[serde(rename_all = "camelCase")]
    Aac {
        #[serde(default)]
        pass: Option<Pass>,
        codec: Vec<String>,
        out: String,
        /// Hops whose true peak passes this level are listed.
        over_db: f64,
    },
    /// Measures what ffmpeg writes for `args`.
    #[serde(rename_all = "camelCase")]
    Decoded {
        args: Vec<String>,
        channels: usize,
        sample_rate: u32,
        over_db: f64,
    },
    /// Reads, and with `value` replaces, a text kept between runs.
    Note {
        name: String,
        #[serde(default)]
        value: Option<String>,
    },
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    #[serde(flatten)]
    op: Op,
}

struct Session {
    p: Programme,
    mix: Option<Arc<Stream>>,
    /// The last pass, by its settings: a pass is measured, written and encoded in separate requests.
    pass: Option<(String, Arc<Stream>)>,
}

fn summary(s: &Summary) -> Value {
    // (JSON has no infinity: null)
    json!({"integrated": s.integrated, "lra": s.lra, "truePeakDb": s.true_peak_db, "samplePeakDb": s.sample_peak_db,
        "maxMomentary": s.max_momentary, "maxShortTerm": s.max_short_term})
}

fn decoded(d: &aac::Decoded) -> Value {
    let hops: Vec<Value> = d
        .hops
        .iter()
        .map(|(h, p)| json!([h, 20.0 * p.log10()]))
        .collect();
    json!({"loudness": summary(&d.loudness), "hops": hops, "samples": d.samples})
}

fn level(db: f64) -> f64 {
    let v = 10f64.powf(db / 20.0);
    if v.is_finite() { v } else { f64::MAX }
}

impl Session {
    fn new(job: job::Job) -> Result<Session, String> {
        Ok(Session {
            p: Programme::new(job)?,
            mix: None,
            pass: None,
        })
    }

    fn mix(&mut self) -> Result<Arc<Stream>, String> {
        if let Some(m) = &self.mix {
            return Ok(m.clone());
        }
        let m = Arc::new(self.p.mix(None)?);
        self.mix = Some(m.clone());
        Ok(m)
    }

    fn pass(&mut self, p: &Pass) -> Result<Arc<Stream>, String> {
        let name = format!("{} {} {:?}", p.gain_db, p.ceiling_db, p.correction);
        if let Some((n, s)) = &self.pass {
            if *n == name {
                return Ok(s.clone());
            }
        }
        let mix = self.mix()?;
        let s = Arc::new(self.p.pass(&mix, p)?);
        self.pass = Some((name, s.clone()));
        Ok(s)
    }

    /// A delivery pass, or the mix.
    fn signal(&mut self, p: Option<&Pass>) -> Result<Arc<Stream>, String> {
        match p {
            Some(p) => self.pass(p),
            None => self.mix(),
        }
    }

    fn answer(&mut self, op: Op) -> Result<Value, String> {
        match op {
            Op::Mix { clips } => {
                self.pass = None;
                let m = Arc::new(self.p.mix(clips.as_deref())?);
                self.mix = Some(m.clone());
                let (s, at) = self.p.summary(&m);
                let id = format!("{:032x}", self.p.id(&m));
                Ok(
                    json!({"loudness": summary(&s), "truePeakAt": at, "id": id, "decoders": self.p.decoders()}),
                )
            }
            Op::Pass { pass } => {
                let s = self.pass(&pass)?;
                Ok(json!({"loudness": summary(&self.p.summary(&s).0)}))
            }
            Op::Reduction { pass } => {
                let s = self.pass(&pass)?;
                Ok(json!({"hops": self.p.reduction(&s)?}))
            }
            Op::Wav { pass, out } => {
                let s = self.signal(pass.as_ref())?;
                self.p.wav(&s, &out)?;
                Ok(json!({"loudness": summary(&self.p.summary(&s).0)}))
            }
            Op::Stem {
                clips,
                from,
                to,
                out,
            } => {
                self.p.stem(&clips, from, to, &out)?;
                Ok(json!({"decoders": self.p.decoders()}))
            }
            Op::Decode => {
                self.p.decode()?;
                Ok(json!({"decoders": self.p.decoders()}))
            }
            Op::Aac {
                pass,
                codec,
                out,
                over_db,
            } => {
                let s = self.signal(pass.as_ref())?;
                let t = std::time::Instant::now();
                let e = aac::encode(&self.p, &s, &codec)?;
                let encode_ms = t.elapsed().as_millis() as u64;
                let d = aac::check(&self.p, &e, level(over_db))?;
                let file = aac::m4a(&e, self.p.job.sample_rate, self.p.len())?;
                std::fs::write(&out, file).map_err(|e| format!("{out}: {e}"))?;
                let mut v = decoded(&d);
                v["joins"] = json!(e.joins.len());
                v["merged"] = json!(e.merged);
                v["encodeMs"] = json!(encode_ms);
                Ok(v)
            }
            Op::Decoded {
                args,
                channels,
                sample_rate,
                over_db,
            } => aac::measure_output(&self.p.ff, &args, channels, sample_rate, level(over_db))
                .map(|d| decoded(&d)),
            Op::Note { name, value } => {
                let key = pack::hash(("note", &name));
                let old = self
                    .p
                    .pack
                    .get(key)
                    .map(|v| String::from_utf8_lossy(&v).into_owned());
                if let Some(v) = value {
                    self.p.pack.put(key, v.into_bytes());
                }
                Ok(json!({ "value": old }))
            }
        }
    }
}

fn line(input: &mut impl BufRead) -> Result<Option<Vec<u8>>, String> {
    let mut b = Vec::new();
    let n = input
        .take(MAX_LINE)
        .read_until(b'\n', &mut b)
        .map_err(|e| format!("stdin: {e}"))?;
    if n as u64 == MAX_LINE {
        return Err("stdin: line too long".into());
    }
    Ok((n > 0).then_some(b))
}

/// The lines of stdin as they come: its end is noticed while a request is worked on.
fn lines() -> std::sync::mpsc::Receiver<Result<Vec<u8>, String>> {
    let (tx, rx) = std::sync::mpsc::sync_channel(16);
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        while let Some(l) = line(&mut input).transpose() {
            let bad = l.is_err();
            if tx.send(l).is_err() || bad {
                break;
            }
        }
        proc::stop();
    });
    rx
}

fn session() -> Result<(), String> {
    let input = lines();
    let mut out = std::io::stdout().lock();
    let mut say = |v: Value| -> Result<(), String> {
        writeln!(out, "{v}")
            .and_then(|_| out.flush())
            .map_err(|e| format!("stdout: {e}"))
    };
    let Ok(job) = input.recv() else {
        return Ok(());
    };
    let mut s = Session::new(job::Job::parse(&job?)?)?;
    for l in input {
        let r: Request = serde_json::from_slice(&l?).map_err(|e| format!("request: {e}"))?;
        let said = say(match s.answer(r.op) {
            Ok(v) => json!({"id": r.id, "result": v}),
            Err(e) => json!({"id": r.id, "error": e}),
        });
        if said.is_err() {
            break; // (nobody reads any more)
        }
    }
    s.p.pack.save()
}

fn main() {
    let r = match std::env::args().nth(1).as_deref() {
        Some("session") => session(),
        Some("version") => {
            println!("{}", job::VERSION);
            Ok(())
        }
        _ => Err("usage: jasper-audio session | version".into()),
    };
    if let Err(e) = r {
        eprintln!("jasper-audio: {e}");
        std::process::exit(1);
    }
}
