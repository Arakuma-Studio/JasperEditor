use jasper_render::error::{Error, Result};
use jasper_render::gl::{Context, Device};
use jasper_render::{bench, cuda, nvdec, nvenc, pipeline, serve};
use std::io::{Read, Write};
use std::path::Path;

const USAGE: &str = "usage:
  jasper-render probe                                     what this machine can do, as JSON
  jasper-render render [options] < range                  renders a frame range (see src/transport.rs)
  jasper-render serve [options] [--workers N] [--idle SECONDS]   renders jobs from stdin until it ends (see src/serve.rs)
      --device auto|nvidia|any|software  --batch N  --window N  --gpu-lanes N  --cpu-lanes N  --cpu-threads N  --stock N  --stock-host N  --memory MB  --host-memory MB  --discard 1  --lenient 1
  jasper-render compile < programs.jsonl                  compiles {id, fragment, vertex} lines, reports failures
  jasper-render convert rgba|nv12 <w> <h> < raw > raw   converts one picture to that layout
  jasper-render bench decode <sessions> <frames> <file>...
  jasper-render bench pictures <frames> <file> > raw      what NVDEC gives
  jasper-render bench encode <sessions> <frames> <pool frames> <file> <settings json> [out.mp4]";

fn num(s: Option<&String>) -> Result<u32> {
    s.and_then(|s| s.parse().ok()).filter(|n| *n > 0).ok_or_else(|| Error::new("E_USAGE", USAGE))
}

fn run(a: &[String]) -> Result<serde_json::Value> {
    let usage = || Error::new("E_USAGE", USAGE);
    match (a.first().map(String::as_str), a.get(1).map(String::as_str)) {
        (Some("convert"), Some(to)) => {
            let mut data = Vec::new();
            std::io::stdin().take(1 << 30).read_to_end(&mut data)?;
            let out = jasper_render::gl::yuv::convert(&Context::new(Device::Any)?, to == "nv12", (num(a.get(2))?, num(a.get(3))?), &data)?;
            std::io::stdout().write_all(&out)?;
            std::process::exit(0);
        }
        (Some("bench"), Some("decode")) => {
            let files: Vec<&Path> = a.get(4..).unwrap_or_default().iter().map(Path::new).collect();
            if files.is_empty() {
                return Err(usage());
            }
            let fps = bench::decode(&files, num(a.get(3))?, num(a.get(2))? as usize)?;
            Ok(serde_json::json!({ "fps": fps }))
        }
        (Some("bench"), Some("pictures")) => {
            bench::pictures(Path::new(a.get(3).ok_or_else(usage)?), num(a.get(2))?)?;
            std::process::exit(0);
        }
        (Some("bench"), Some("encode")) => {
            let set: nvenc::Settings = serde_json::from_str(a.get(6).ok_or_else(usage)?).map_err(|e| Error::new("E_JOB_INVALID", e.to_string()))?;
            let frames = num(a.get(3))?;
            let sessions = num(a.get(2))?;
            let (fps, bytes) = bench::encode(Path::new(a.get(5).ok_or_else(usage)?), num(a.get(4))?, frames, sessions as usize, &set, a.get(7).map(Path::new))?;
            Ok(serde_json::json!({ "fps": fps, "mbps": bytes as f64 * 8.0 * 60.0 / (frames as f64 * sessions as f64) / 1e6 }))
        }
        (Some("render"), _) => {
            let opt = options(&a[1..])?;
            let report = pipeline::render(&mut std::io::BufReader::with_capacity(1 << 20, std::io::stdin()), &opt)?;
            serde_json::to_value(report).map_err(|e| Error::new("E_INTERNAL", e.to_string()))
        }
        (Some("serve"), _) => {
            let (mut rest, mut workers, mut idle) = (vec![], 1, 60);
            for pair in a[1..].chunks(2) {
                match pair[0].as_str() {
                    "--workers" => workers = num(pair.get(1))?.min(4),
                    "--idle" => idle = num(pair.get(1))?,
                    _ => rest.extend_from_slice(pair),
                }
            }
            let mut hello = probe();
            hello["version"] = env!("CARGO_PKG_VERSION").into();
            hello["protocol"] = serve::PROTOCOL.into();
            let input = &mut std::io::BufReader::with_capacity(1 << 20, std::io::stdin());
            serve::serve(input, Box::new(std::io::BufWriter::with_capacity(1 << 20, std::io::stdout())), &options(&rest)?, workers as usize, std::time::Duration::from_secs(idle.into()), &hello)?;
            serve::quit();
        }
        (Some("probe"), _) => Ok(probe()),
        (Some("compile"), _) => compile(if a.get(1).is_some_and(|d| d == "software") { Device::Software } else { Device::Any }),
        _ => Err(usage()),
    }
}

fn options(a: &[String]) -> Result<pipeline::Options> {
    let mut o = pipeline::Options::default();
    for pair in a.chunks(2) {
        let n = || num(pair.get(1));
        match pair[0].as_str() {
            "--device" => {
                o.device = match pair.get(1).map(String::as_str) {
                    Some("auto") => None,
                    Some("nvidia") => Some(Device::Cuda(0)),
                    Some("any") => Some(Device::Any),
                    Some("software") => Some(Device::Software),
                    _ => return Err(Error::new("E_USAGE", USAGE)),
                }
            }
            "--batch" => o.batch = n()?.min(16) as usize,
            "--window" => o.window = n()?.min(100_000) as usize,
            "--gpu-lanes" => o.pool.gpu_lanes = n()?.min(64) as usize,
            "--cpu-lanes" => o.pool.cpu_lanes = n()?.min(64) as usize,
            "--cpu-threads" => o.pool.cpu_threads = n()?.min(64),
            "--stock-host" => o.pool.stock_host = n()?.min(2048) as usize,
            "--host-memory" => o.pool.host_memory = u64::from(n()?.clamp(64, 1 << 20)) << 20,
            "--memory" => o.memory = u64::from(n()?.clamp(256, 1 << 20)) << 20,
            "--lenient" => o.lenient = n()? == 1,
            "--discard" => o.discard = n()? == 1,
            "--stock" => o.pool.stock = n()?.min(1024) as usize,
            _ => return Err(Error::new("E_USAGE", USAGE)),
        }
    }
    Ok(o)
}

fn compile(device: Device) -> Result<serde_json::Value> {
    #[derive(serde::Deserialize)]
    struct Line {
        id: String,
        fragment: String,
        vertex: Option<String>,
    }
    let cx = Context::new(device)?;
    let mut programs = jasper_render::gl::Programs::default();
    let (mut ok, mut failed) = (0, vec![]);
    let start = std::time::Instant::now();
    for line in std::io::stdin().lines() {
        let l: Line = serde_json::from_str(&line?).map_err(|e| Error::new("E_JOB_INVALID", e.to_string()))?;
        match programs.get(&cx, &l.fragment, l.vertex.as_deref()) {
            Ok(_) => ok += 1,
            Err(e) => failed.push(serde_json::json!({ "id": l.id, "error": e })),
        }
    }
    Ok(serde_json::json!({ "renderer": cx.renderer, "compiled": ok, "seconds": start.elapsed().as_secs_f64(), "failed": failed }))
}

fn probe() -> serde_json::Value {
    let text = |r: Result<String>| r.map_or_else(|e| serde_json::json!({ "ok": false, "error": e }), |s| serde_json::json!({ "ok": true, "name": s }));
    let c = cuda::Cuda::open(0);
    let with = |f: &dyn Fn(&std::sync::Arc<cuda::Cuda>) -> Result<()>| match &c {
        Ok(c) => f(c).map(|()| c.name.clone()),
        Err(e) => Err(e.clone()),
    };
    let gl = |d| text(Context::new(d).map(|c| format!("{} | {}", c.renderer, c.version)));
    let memory = c.as_ref().ok().and_then(|c| c.memory().ok());
    let largest = |codec| c.as_ref().ok().and_then(|c| nvenc::Nvenc::open(c).ok()?.largest(codec).ok()).map(|(w, h)| serde_json::json!({ "maxWidth": w, "maxHeight": h, "minWidth": nvenc::SMALLEST.0, "minHeight": nvenc::SMALLEST.1 }));
    serde_json::json!({
        "gpuMemory": memory.map(|(free, total)| serde_json::json!({ "free": free, "total": total })),
        "encoders": { "h264": largest(jasper_render::demux::Codec::H264), "hevc": largest(jasper_render::demux::Codec::Hevc) },
        "cuda": text(with(&|_| Ok(()))),
        "nvdec": text(with(&|c| nvdec::Nvdec::open(c).map(|_| ()))),
        "nvenc": text(with(&|c| nvenc::Nvenc::open(c).map(|_| ()))),
        "glNvidia": gl(Device::Cuda(0)),
        "glAny": gl(Device::Any),
        "glSoftware": gl(Device::Software),
    })
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(v) => println!("{v}"),
        Err(e) => {
            eprintln!("{}", serde_json::to_string(&e).unwrap_or_else(|_| e.to_string()));
            std::process::exit(1);
        }
    }
}
