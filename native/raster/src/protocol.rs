// The process side: length-prefixed messages on stdin and stdout, a pool of drawing threads between them.
// Both ways a message is: u32 JSON length, u32 body length (little-endian), the JSON, the body.
//
// Requests: {id, op, urgent?, …}
//   draw     {pictures: [Picture + {key?}], cache?: dir, pixels?: bool}   one reply per picture: {id, i, width, height,
//            source: "drawn"|"disk"} and the pixels as the body (none with `pixels: false`: a prefetch)
//   measure  {items: [{scene, pieces?}]}                                 one reply per item: {id, i, measured}
// `fonts` (both): the file of every font name in the scenes.
//   cancel   {cancel: id}                                                what has not started is dropped
// A reply may instead carry {id, i, refused: {code, detail}}. After the last one: {id, done: true}.
use crate::{cache, measure, picture, scene::FontFiles, Refusal, RASTER_VERSION};
use serde::Deserialize;
use serde_json::{json, value::RawValue, Value};
use std::{
    collections::{HashSet, VecDeque},
    io::{self, Read, Write},
    panic::{catch_unwind, AssertUnwindSafe},
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
};

/// Longest JSON of one message.
const MAX_JSON: usize = 64 * 1024 * 1024;
/// Skia's own limit (2 MB) holds a few large letters per thread: they would be made again for every picture.
const GLYPH_CACHE: usize = 64 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: u64,
    op: String,
    #[serde(default)]
    urgent: bool,
    #[serde(default)]
    pictures: Vec<Box<RawValue>>,
    #[serde(default)]
    items: Vec<Box<RawValue>>,
    #[serde(default)]
    fonts: FontFiles,
    #[serde(default)]
    cache: Option<PathBuf>,
    #[serde(default = "yes")]
    pixels: bool,
    #[serde(default)]
    cancel: Option<u64>,
}
fn yes() -> bool {
    true
}

struct Batch {
    id: u64,
    fonts: FontFiles,
    cache: Option<PathBuf>,
    pixels: bool,
    left: AtomicUsize,
}

/// Read by the thread that does it: one unreadable item spoils no other.
enum Work {
    Draw(Box<RawValue>),
    Measure(Box<RawValue>),
}
struct Job {
    batch: Arc<Batch>,
    index: usize,
    work: Work,
}

#[derive(Default)]
struct Queue {
    urgent: VecDeque<Job>,
    rest: VecDeque<Job>,
    cancelled: HashSet<u64>,
    closed: bool,
}

struct Shared {
    queue: Mutex<Queue>,
    ready: Condvar,
    out: Mutex<io::Stdout>,
}

impl Shared {
    fn send(&self, head: &Value, body: &[u8]) {
        let head = head.to_string();
        let mut out = self.out.lock().unwrap_or_else(|e| e.into_inner());
        let mut lengths = [0u8; 8];
        lengths[..4].copy_from_slice(&(head.len() as u32).to_le_bytes());
        lengths[4..].copy_from_slice(&(body.len() as u32).to_le_bytes());
        // The reader is gone: nobody is left to draw for.
        let sent = out.write_all(&lengths).and_then(|_| out.write_all(head.as_bytes())).and_then(|_| out.write_all(body)).and_then(|_| out.flush());
        if sent.is_err() {
            std::process::exit(0);
        }
    }

    fn worker(&self) {
        loop {
            let (job, cancelled) = {
                let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                loop {
                    if let Some(j) = q.urgent.pop_front().or_else(|| q.rest.pop_front()) {
                        let c = q.cancelled.contains(&j.batch.id);
                        break (j, c);
                    }
                    if q.closed {
                        return;
                    }
                    q = self.ready.wait(q).unwrap_or_else(|e| e.into_inner());
                }
            };
            let (id, i) = (job.batch.id, job.index);
            if !cancelled {
                let done = catch_unwind(AssertUnwindSafe(|| run(&job)))
                    .unwrap_or_else(|_| Err(Refusal::new("internal", "the rasteriser panicked on this picture")));
                match done {
                    Ok(Answer { mut head, pixels, store }) => {
                        head["id"] = json!(id);
                        head["i"] = json!(i);
                        self.send(&head, if job.batch.pixels { &pixels } else { &[] });
                        // After the answer: someone may be typing. A full disk only costs the reuse.
                        if let Some((s, dir)) = store.zip(job.batch.cache.as_deref()) {
                            if let Err(e) = cache::write(dir, &s.key, s.width, s.height, &pixels, s.system_fonts) {
                                eprintln!("a picture was not stored: {e}");
                            }
                        }
                    }
                    Err(r) => self.send(&json!({"id": id, "i": i, "refused": r}), &[]),
                }
            }
            if job.batch.left.fetch_sub(1, Ordering::AcqRel) == 1 {
                self.queue.lock().unwrap_or_else(|e| e.into_inner()).cancelled.remove(&id);
                self.send(&json!({"id": id, "done": true}), &[]);
            }
        }
    }
}

#[derive(Deserialize)]
struct Named {
    #[serde(default)]
    key: Option<String>,
}

fn parse<T: serde::de::DeserializeOwned>(v: &RawValue) -> Result<T, Refusal> {
    serde_json::from_str(v.get()).map_err(|e| Refusal::new("invalid-request", e.to_string()))
}

#[derive(Default)]
struct Answer {
    head: Value,
    pixels: Vec<u8>,
    /// A new picture to keep on disk.
    store: Option<Store>,
}
struct Store {
    key: String,
    width: u32,
    height: u32,
    system_fonts: bool,
}

fn run(job: &Job) -> Result<Answer, Refusal> {
    match &job.work {
        Work::Measure(v) => {
            let mut item: measure::Item = parse(v)?;
            item.scene.locate(&job.batch.fonts)?;
            Ok(Answer { head: json!({ "measured": measure::measure(&item)? }), ..Default::default() })
        }
        Work::Draw(v) => {
            let head = |width: u32, height: u32, source: &str| json!({"width": width, "height": height, "source": source});
            let key = parse::<Named>(v)?.key.filter(|k| cache::valid_key(k));
            if let Some((dir, key)) = job.batch.cache.as_deref().zip(key.as_deref()) {
                if let Some((w, h)) = (!job.batch.pixels).then(|| cache::stored(dir, key)).flatten() {
                    return Ok(Answer { head: head(w, h, "disk"), ..Default::default() });
                }
                if let Some(s) = cache::read(dir, key) {
                    return Ok(Answer { head: head(s.width, s.height, "disk"), pixels: s.pixels, store: None });
                }
            }
            let mut p: picture::Picture = parse(v)?;
            p.scene.locate(&job.batch.fonts)?;
            let d = picture::draw(&p)?;
            let store = key.map(|key| Store { key, width: p.width, height: p.height, system_fonts: d.system_fonts });
            Ok(Answer { head: head(p.width, p.height, "drawn"), pixels: d.pixels, store })
        }
    }
}

pub fn serve(threads: usize) -> io::Result<()> {
    skia_safe::graphics::set_font_cache_limit(GLYPH_CACHE);
    let shared = Arc::new(Shared { queue: Mutex::default(), ready: Condvar::new(), out: Mutex::new(io::stdout()) });
    std::panic::set_hook(Box::new(|p| eprintln!("jasper-raster: {p}")));
    shared.send(&json!({"hello": "jasper-raster", "version": env!("CARGO_PKG_VERSION"), "rasterVersion": RASTER_VERSION}), &[]);
    let workers: Vec<_> = (0..threads.max(1))
        .map(|_| {
            let s = shared.clone();
            // Skia keeps large structures on the stack while it cuts paths.
            std::thread::Builder::new().stack_size(8 << 20).spawn(move || s.worker())
        })
        .collect::<Result<_, _>>()?;
    let mut input = io::stdin().lock();
    loop {
        let mut lengths = [0u8; 8];
        if input.read_exact(&mut lengths).is_err() {
            break;
        }
        let n = u32::from_le_bytes(lengths[..4].try_into().unwrap()) as usize;
        let body = u32::from_le_bytes(lengths[4..].try_into().unwrap());
        if n > MAX_JSON || body != 0 {
            return Err(io::Error::other("a malformed message"));
        }
        let mut buf = vec![0u8; n];
        input.read_exact(&mut buf)?;
        match serde_json::from_slice::<Request>(&buf) {
            Ok(r) => accept(&shared, r),
            Err(e) => {
                let id = serde_json::from_slice::<Value>(&buf).ok().and_then(|v| v["id"].as_u64());
                shared.send(&json!({"id": id, "refused": Refusal::new("invalid-request", e.to_string()), "done": true}), &[]);
            }
        }
    }
    shared.queue.lock().unwrap_or_else(|e| e.into_inner()).closed = true;
    shared.ready.notify_all();
    for w in workers {
        let _ = w.join();
    }
    Ok(())
}

fn accept(shared: &Shared, r: Request) {
    let work: Vec<Work> = match r.op.as_str() {
        "draw" => r.pictures.into_iter().map(Work::Draw).collect(),
        "measure" => r.items.into_iter().map(Work::Measure).collect(),
        "cancel" => {
            if let Some(id) = r.cancel {
                let mut q = shared.queue.lock().unwrap_or_else(|e| e.into_inner());
                if q.urgent.iter().chain(&q.rest).any(|j| j.batch.id == id) {
                    q.cancelled.insert(id);
                }
            }
            return;
        }
        op => {
            let why = Refusal::new("invalid-request", format!("unknown operation {op}"));
            return shared.send(&json!({"id": r.id, "refused": why, "done": true}), &[]);
        }
    };
    if work.is_empty() {
        return shared.send(&json!({"id": r.id, "done": true}), &[]);
    }
    let batch = Arc::new(Batch { id: r.id, fonts: r.fonts, cache: r.cache, pixels: r.pixels, left: AtomicUsize::new(work.len()) });
    let jobs = work.into_iter().enumerate().map(|(index, work)| Job { batch: batch.clone(), index, work });
    let mut q = shared.queue.lock().unwrap_or_else(|e| e.into_inner());
    if r.urgent { q.urgent.extend(jobs) } else { q.rest.extend(jobs) }
    drop(q);
    shared.ready.notify_all();
}
