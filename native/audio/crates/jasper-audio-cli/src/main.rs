//! `jasper-audio export <job.json> [--wav <path>]`: mixes a job, normalises it and writes the AAC deliverable;
//! `jasper-audio pass <in.f32.wav> <gainDb> <ceilingDb> <out.wav>`: one delivery pass (for comparisons).
//! `jasper-audio encode <ffmpeg> <in.f32.wav> <kbps> <out.m4a>`: the parallel AAC encode alone.
//! `jasper-audio stems <job.json>`: the Mix and one stem per track from the same decodes, each measured.
//! Prints one JSON line with the timings and measurements.
mod aac;
mod decode;
mod job;
mod mix;
mod pipe;
use jasper_audio_dsp::{limiter, loudness, par};
use serde_json::{Value, json};
use std::time::Instant;

const HEADER: usize = 68;

fn read_wav(path: &str) -> Result<[Vec<f32>; 2], String> {
    let b = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    let d = b.get(HEADER..).ok_or("not a mix file")?;
    let n = d.len() / 8;
    let mut out = [vec![0f32; n], vec![0f32; n]];
    for (c, o) in out.iter_mut().enumerate() {
        par::chunks_mut(o, 1 << 18, |i, s| {
            for (k, v) in s.iter_mut().enumerate() {
                let at = ((i << 18) + k) * 8 + c * 4;
                *v = f32::from_le_bytes(d[at..at + 4].try_into().unwrap());
            }
        });
    }
    Ok(out)
}

/// The float32 WAV every export path muxes (the header `wavHeaderF32` writes for stereo).
fn write_wav(path: &str, sr: u32, l: &[f32], r: &[f32]) -> Result<(), String> {
    use std::os::unix::fs::FileExt;
    let data = l.len() * 8;
    let mut h = Vec::with_capacity(HEADER);
    h.extend(b"RIFF");
    h.extend(((60 + data).min(u32::MAX as usize) as u32).to_le_bytes());
    h.extend(b"WAVEfmt ");
    h.extend(40u32.to_le_bytes());
    h.extend(0xfffeu16.to_le_bytes());
    h.extend(2u16.to_le_bytes());
    h.extend(sr.to_le_bytes());
    h.extend((sr * 8).to_le_bytes());
    for v in [8u16, 32, 22, 32] {
        h.extend(v.to_le_bytes());
    }
    h.extend(3u32.to_le_bytes());
    h.extend([
        3, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71,
    ]);
    h.extend(b"data");
    h.extend((data.min(u32::MAX as usize) as u32).to_le_bytes());
    let f = std::fs::File::create(path).map_err(|e| format!("{path}: {e}"))?;
    f.set_len((HEADER + data) as u64)
        .map_err(|e| e.to_string())?;
    f.write_all_at(&h, 0).map_err(|e| e.to_string())?;
    const B: usize = 1 << 17;
    par::map(l.len().div_ceil(B), |b| {
        let (a, z) = (b * B, ((b + 1) * B).min(l.len()));
        let x: Vec<f32> = l[a..z]
            .iter()
            .zip(&r[a..z])
            .flat_map(|(a, b)| [*a, *b])
            .collect();
        f.write_all_at(pipe::bytes(&x), (HEADER + a * 8) as u64)
            .map_err(|e| e.to_string())
    })
    .into_iter()
    .collect()
}

fn summary(s: &loudness::Summary) -> Value {
    json!({"integrated": s.integrated, "lra": s.lra, "truePeakDb": s.true_peak_db, "samplePeakDb": s.sample_peak_db,
		"maxMomentary": s.max_momentary, "maxShortTerm": s.max_short_term})
}

fn limiter_params(ceiling_db: f64) -> limiter::Params {
    limiter::Params {
        ceiling_db,
        lookahead_ms: 5.0,
        release_ms: 100.0,
    }
}

struct Laps(Instant, Vec<(String, f64)>);
impl Laps {
    fn lap(&mut self, k: &str) {
        let ms = self.0.elapsed().as_secs_f64() * 1000.0;
        self.0 = Instant::now();
        match self.1.iter_mut().find(|x| x.0 == k) {
            Some(x) => x.1 += ms,
            None => self.1.push((k.into(), ms)),
        }
    }
    fn json(&self) -> Value {
        Value::Object(
            self.1
                .iter()
                .map(|(k, v)| (k.clone(), json!((v * 10.0).round() / 10.0)))
                .collect(),
        )
    }
}

fn pass(a: &[String]) -> Result<Value, String> {
    let num = |i: usize| {
        a.get(i)
            .and_then(|v| v.parse::<f64>().ok())
            .ok_or("usage: pass <in> <gainDb> <ceilingDb> <out>")
    };
    let mut t = Laps(Instant::now(), vec![]);
    let x = read_wav(&a[0])?;
    t.lap("read");
    let before = loudness::measure(48000.0, &[&x[0], &x[1]], true);
    t.lap("measureInput");
    let y = limiter::limit(
        48000.0,
        &[&x[0], &x[1]],
        10f64.powf(num(1)? / 20.0),
        limiter_params(num(2)?),
    );
    t.lap("limit");
    let m = loudness::measure(48000.0, &[&y.planar[0], &y.planar[1]], true);
    t.lap("measureOutput");
    write_wav(
        a.get(3).ok_or("no output")?,
        48000,
        &y.planar[0],
        &y.planar[1],
    )?;
    t.lap("write");
    Ok(
        json!({"timings": t.json(), "before": summary(&before.summary), "after": summary(&m.summary),
		"repaired": y.repaired, "unmet": [before.unmet, m.unmet]}),
    )
}

fn encode(a: &[String]) -> Result<Value, String> {
    let mut t = Laps(Instant::now(), vec![]);
    let x = read_wav(&a[1])?;
    t.lap("read");
    let e = aac::encode(
        &a[0],
        48000,
        &x[0],
        &x[1],
        a[2].parse().map_err(|_| "bad bit rate")?,
    )?;
    t.lap("encode");
    std::fs::write(&a[3], aac::m4a(&e, 48000, x[0].len())).map_err(|e| e.to_string())?;
    Ok(
        json!({"timings": t.json(), "frames": e.frames.len(), "joins": e.joins, "roughJoins": e.rough}),
    )
}

/// The delivery search of `solveDelivery` (`apps/engine/src/audio/deliver.ts`): the gain that lands the PCM aim under
/// the ceiling, then the encode, its decoded check, and lower ceilings while the codec's overshoot passes the target.
fn deliver(
    job: &job::Job,
    d: &job::Delivery,
    x: &[Vec<f32>; 2],
    before: &loudness::Summary,
    t: &mut Laps,
) -> Result<Value, String> {
    let sr = job.sample_rate as f64;
    let input = [&x[0][..], &x[1][..]];
    let plain = d.target_lufs - before.integrated;
    let mut aim = d.target_lufs + d.loss_lu;
    let mut ceiling = d.true_peak_db - d.headroom_db;
    let (mut passes, mut encodes, mut rough, mut unmet, mut repaired) = (0, 0, 0, 0, 0);
    let mut points: Vec<(f64, f64)> = Vec::new(); // the limiter's scale-free curve: gain - ceiling, loudness - ceiling
    loop {
        // converge on the aim
        let mut gain = plain + (aim - d.target_lufs);
        let mut best: Option<(f64, limiter::Limited, loudness::Summary)> = None;
        for _ in 0..8 {
            if !points.is_empty() {
                let want = aim - ceiling;
                let mut p = points.clone();
                p.sort_by(|a, b| (a.1 - want).abs().total_cmp(&(b.1 - want).abs()));
                let a = p[0];
                let s = p
                    .iter()
                    .find(|b| (b.0 - a.0).abs() > 1e-6)
                    .map_or(1.0, |b| (a.1 - b.1) / (a.0 - b.0));
                gain =
                    (a.0 + (want - a.1) / s.clamp(0.1, 1.0)).min(plain + 6.0 - ceiling) + ceiling;
            }
            let y = limiter::limit(sr, &input, 10f64.powf(gain / 20.0), limiter_params(ceiling));
            t.lap("limit");
            let m = loudness::measure(sr, &[&y.planar[0], &y.planar[1]], false);
            t.lap("measure");
            passes += 1;
            unmet += m.unmet;
            repaired += y.repaired;
            let m = m.summary;
            points.push((gain - ceiling, m.integrated - ceiling));
            let err = (aim - m.integrated).abs();
            if best
                .as_ref()
                .is_none_or(|b| err < (aim - b.2.integrated).abs())
            {
                best = Some((gain, y, m));
            }
            if err <= 0.02 || gain >= plain + 6.0 {
                break;
            }
        }
        let (gain, y, pcm) = best.unwrap();
        let e = aac::encode(
            &job.ffmpeg,
            job.sample_rate,
            &y.planar[0],
            &y.planar[1],
            d.bitrate_kbps,
        )?;
        encodes += 1;
        rough += e.rough;
        t.lap("aacEncode");
        let dec = aac::decode(&job.ffmpeg, &e, x[0].len())?;
        t.lap("aacDecode");
        let m = loudness::measure(sr, &[&dec[0], &dec[1]], true).summary;
        t.lap("measureDecoded");
        let over = m.true_peak_db - (d.true_peak_db - 0.1);
        let err = d.target_lufs - m.integrated;
        let met = over <= 0.0 && err.abs() <= 0.2;
        if met || encodes >= 8 {
            std::fs::write(&d.out, aac::m4a(&e, job.sample_rate, x[0].len()))
                .map_err(|e| e.to_string())?;
            t.lap("writeM4a");
            return Ok(
                json!({"met": met, "gainDb": gain, "ceilingDb": ceiling, "passes": passes, "encodes": encodes,
				"roughJoins": rough, "unmet": unmet, "repaired": repaired, "pcm": summary(&pcm), "decoded": summary(&m)}),
            );
        }
        if over > 0.0 {
            ceiling -= 0.5;
        }
        if err.abs() > 0.2 {
            aim += err;
        }
    }
}

fn export(a: &[String]) -> Result<Value, String> {
    let t0 = Instant::now();
    let mut t = Laps(t0, vec![]);
    let job: job::Job = serde_json::from_slice(&std::fs::read(&a[0]).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    t.lap("job");
    let pcm = decode::decode(&job)?;
    t.lap("decode");
    let x = mix::mix(&job, &pcm, |_| true);
    let processes = pcm.processes;
    drop(pcm);
    t.lap("mix");
    let before = loudness::measure(job.sample_rate as f64, &[&x[0], &x[1]], true);
    t.lap("measureMix");
    if a.get(1).is_some_and(|v| v == "--wav") {
        write_wav(&a[2], job.sample_rate, &x[0], &x[1])?;
        t.lap("writeWav");
    }
    let d = match &job.delivery {
        Some(d) => deliver(&job, d, &x, &before.summary, &mut t)?,
        None => Value::Null,
    };
    Ok(
        json!({"totalMs": t0.elapsed().as_secs_f64() * 1000.0, "threads": par::threads(), "decoders": processes,
		"timings": t.json(), "mix": summary(&before.summary), "delivery": d}),
    )
}

fn stems(a: &[String]) -> Result<Value, String> {
    let t0 = Instant::now();
    let mut t = Laps(t0, vec![]);
    let job: job::Job = serde_json::from_slice(&std::fs::read(&a[0]).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let pcm = decode::decode(&job)?;
    t.lap("decode");
    let mut out = Vec::new();
    for s in 0..=job.tracks.len() {
        // stem 0 is the Mix
        let x = mix::mix(&job, &pcm, |c| s == 0 || c.track + 1 == s);
        t.lap("mix");
        let m = loudness::measure(job.sample_rate as f64, &[&x[0], &x[1]], true);
        t.lap("measure");
        out.push(summary(&m.summary));
    }
    Ok(
        json!({"totalMs": t0.elapsed().as_secs_f64() * 1000.0, "threads": par::threads(), "timings": t.json(),
        "stems": out}),
    )
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let r = match a.first().map(|s| s.as_str()) {
		Some("pass") if a.len() == 5 => pass(&a[1..]),
		Some("encode") if a.len() == 5 => encode(&a[1..]),
		Some("stems") if a.len() == 2 => stems(&a[1..]),
		Some("export") if a.len() >= 2 => export(&a[1..]),
		_ => Err("usage: jasper-audio export <job.json> [--wav <path>] | stems <job.json> | pass <in> <gainDb> <ceilingDb> <out> | encode <ffmpeg> <in> <kbps> <out>".into()),
	};
    match r {
        Ok(v) => println!("{v}"),
        Err(e) => {
            eprintln!("jasper-audio: {e}");
            std::process::exit(1);
        }
    }
}
