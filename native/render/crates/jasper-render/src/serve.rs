//! The long-lived process. Messages both ways: u32 job, u32 kind, u32 length, then the bytes padded to 4 (little-endian).
//!
//! In, for any number of jobs mixed: the chunks of `transport.rs` with their own kinds (a job begins with its SETUP), and
//!   32 CANCEL   stops the job; it still ends with FAILED
//! Out:
//!   64 HELLO    JSON (job 0): version, protocol, what the machine can do
//!   65 PROGRESS JSON {frames}: drawn so far. Writing a range far ahead of it only costs memory (`MOST_AHEAD`).
//!   66 FILE     JSON {path, first, frames, bytes}: a complete file
//!   67 PICTURE  i32 frame, u32 width, u32 height, u32 format (0 = PNG, 1 = RGBA8), then the picture
//!   68 DONE     JSON report
//!   69 FAILED   JSON {code, message, detail?, retryable}
//! Ranges run one after the other on each of `workers` threads, stills on a thread of their own, so a picture does not wait
//! for an export. A thread without work for a while gives its GPU memory back; one whose device failed starts anew.
use crate::error::{Error, Result};
use crate::pipeline::{Event, Events, Machine, Options};
use crate::output::StillFormat;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicUsize, Ordering::SeqCst};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

/// Raised whenever a message, a field of the setup or the frame program changes its shape: a host and a program of
/// different numbers do not talk to each other.
pub const PROTOCOL: u32 = 1;

/// Bytes of a job that may wait to be read.
const MOST_AHEAD: usize = 1 << 30;
const LONGEST: usize = 512 << 20;

type Output = Arc<Mutex<Box<dyn Write + Send>>>;

fn send(out: &Output, job: u32, kind: u32, parts: &[&[u8]]) {
    let n: usize = parts.iter().map(|p| p.len()).sum();
    let mut o = out.lock().unwrap_or_else(PoisonError::into_inner);
    let mut head = [0u8; 12];
    for (i, v) in [job, kind, n as u32].into_iter().enumerate() {
        head[i * 4..][..4].copy_from_slice(&v.to_le_bytes());
    }
    let r = o.write_all(&head).and_then(|()| parts.iter().try_for_each(|p| o.write_all(p))).and_then(|()| o.write_all(&[0; 3][..n.wrapping_neg() & 3])).and_then(|()| o.flush());
    if r.is_err() {
        // Nobody listens any more.
        quit();
    }
}

/// Ends the process without the exit handlers of the drivers, which must not run while another thread is inside a driver.
pub fn quit() -> ! {
    // SAFETY: ends the process; what was to be written is written.
    unsafe { libc::_exit(0) }
}

fn say(out: &Output, job: u32, kind: u32, v: &Value) {
    send(out, job, kind, &[v.to_string().as_bytes()]);
}

/// The chunks of one job as a stream.
struct Input {
    rx: Receiver<Vec<u8>>,
    now: Vec<u8>,
    at: usize,
    waiting: Arc<AtomicUsize>,
    cancel: Arc<AtomicBool>,
}

impl Read for Input {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.at == self.now.len() {
            if self.cancel.load(SeqCst) {
                return Err(std::io::Error::other("the job was stopped"));
            }
            match self.rx.recv_timeout(Duration::from_millis(20)) {
                Ok(v) => {
                    self.waiting.fetch_sub(v.len(), SeqCst);
                    (self.now, self.at) = (v, 0);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Ok(0),
            }
        }
        let n = buf.len().min(self.now.len() - self.at);
        buf[..n].copy_from_slice(&self.now[self.at..][..n]);
        self.at += n;
        Ok(n)
    }
}

/// Why a job was stopped from outside.
const ASKED: u8 = 1;
const TOO_FAR: u8 = 2;

struct Job {
    id: u32,
    input: Input,
    why: Arc<AtomicU8>,
}

struct Open {
    tx: Sender<Vec<u8>>,
    waiting: Arc<AtomicUsize>,
    cancel: Arc<AtomicBool>,
    why: Arc<AtomicU8>,
}

impl Open {
    fn stop(&self, why: u8) {
        self.why.store(why, SeqCst);
        self.cancel.store(true, SeqCst);
    }
}

fn events(out: &Output, id: u32) -> Events {
    let out = out.clone();
    Events(Some(Arc::new(move |e| match e {
        Event::Progress(n) => say(&out, id, 65, &json!({ "frames": n })),
        Event::File { path, first, frames, bytes } => say(&out, id, 66, &json!({ "path": path, "first": first, "frames": frames, "bytes": bytes })),
        Event::Picture { frame, size, format, bytes } => {
            let words = [frame.cast_unsigned(), size.0, size.1, u32::from(format == StillFormat::Rgba)].map(u32::to_le_bytes);
            send(&out, id, 67, &[words.as_flattened(), &bytes]);
        }
    })))
}

fn worker(jobs: &Mutex<Receiver<Job>>, opt: &Options, idle: Duration, out: &Output, open: &Mutex<HashMap<u32, Open>>) {
    let mut machine: Option<Machine> = None;
    loop {
        let next = jobs.lock().unwrap_or_else(PoisonError::into_inner).recv_timeout(idle);
        let mut job = match next {
            Ok(j) => j,
            Err(RecvTimeoutError::Timeout) => {
                machine = None;
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => return,
        };
        let cancel = job.input.cancel.clone();
        let r = catch_unwind(AssertUnwindSafe(|| -> Result<_> {
            let m = match &mut machine {
                Some(m) => m,
                None => machine.insert(Machine::open(opt)?),
            };
            m.render(&mut job.input, &cancel, &events(out, job.id))
        }))
        .unwrap_or_else(|_| Err(Error::new("E_INTERNAL", "the renderer panicked").retryable()));
        open.lock().unwrap_or_else(PoisonError::into_inner).remove(&job.id);
        let r = r.map_err(|e| match job.why.load(SeqCst) {
            ASKED => Error::new("E_CANCELLED", "the render was stopped"),
            TOO_FAR => Error::new("E_JOB_INVALID", "the range was written too far ahead of the renderer"),
            _ => e,
        });
        match r {
            Ok(r) => send(out, job.id, 68, &[&serde_json::to_vec(&r).unwrap_or_default()]),
            Err(mut e) => {
                // Errors of the input leave the machine as it was; anything else may be the device.
                if !matches!(e.code, "E_CANCELLED" | "E_IO" | "E_DISK_FULL" | "E_MEDIA_MISSING" | "E_MEDIA_INVALID" | "E_BAKE" | "E_BAKE_MISSING" | "E_RASTER") {
                    machine = None;
                }
                if matches!(e.code, "E_CUDA" | "E_GL" | "E_GPU_MEMORY" | "E_ENCODER" | "E_ENCODER_SESSIONS" | "E_DEVICE_LOST") {
                    e = e.retryable();
                }
                say(out, job.id, 69, &serde_json::to_value(&e).unwrap_or_default());
            }
        }
    }
}

/// Reads jobs from `input` until it ends; whatever still runs then is stopped.
pub fn serve(input: &mut dyn Read, output: Box<dyn Write + Send>, opt: &Options, workers: usize, idle: Duration, hello: &Value) -> Result<()> {
    let out: Output = Arc::new(Mutex::new(output));
    say(&out, 0, 64, hello);
    let open: Mutex<HashMap<u32, Open>> = Mutex::default();
    let queue = || channel::<Job>();
    let ((ranges, ranges_in), (stills, stills_in)) = (queue(), queue());
    let (ranges_in, stills_in) = (Mutex::new(ranges_in), Mutex::new(stills_in));
    let opt = &Options { machines: workers.max(1), ..*opt };
    // Stills: a few decoders, one frame at a time.
    let few = Options { machines: 1, batch: 1, pool: crate::pool::Config { gpu_lanes: 4, cpu_lanes: 0, stock: 8, stock_host: 8, stock_rgba: 8, ..opt.pool }, memory: (opt.memory / 4).max(768 << 20), ..*opt };
    std::thread::scope(|sc| -> Result<()> {
        for _ in 0..workers.max(1) {
            sc.spawn(|| worker(&ranges_in, opt, idle, &out, &open));
        }
        sc.spawn(|| worker(&stills_in, &few, idle, &out, &open));
        let end = read_jobs(input, &out, &open, &ranges, &stills);
        for j in open.lock().unwrap_or_else(PoisonError::into_inner).values() {
            j.stop(ASKED);
        }
        drop((ranges, stills));
        end
    })
}

fn read_jobs(input: &mut dyn Read, out: &Output, open: &Mutex<HashMap<u32, Open>>, ranges: &Sender<Job>, stills: &Sender<Job>) -> Result<()> {
    loop {
        let mut head = [0u8; 12];
        match input.read_exact(&mut head) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(e) => return Err(e.into()),
        }
        let word = |i: usize| u32::from_le_bytes([head[i], head[i + 1], head[i + 2], head[i + 3]]);
        let (id, kind, len) = (word(0), word(4), word(8) as usize);
        if len > LONGEST {
            return Err(Error::new("E_JOB_INVALID", format!("a message of {len} bytes")));
        }
        // The chunk as the range reader expects it: kind, length, bytes, padding.
        let whole = 8 + len.next_multiple_of(4);
        let mut data = Vec::with_capacity(whole.min(1 << 20));
        data.extend_from_slice(&head[4..]);
        if input.take(whole as u64 - 8).read_to_end(&mut data)? + 8 != whole {
            return Ok(());
        }
        let mut jobs = open.lock().unwrap_or_else(PoisonError::into_inner);
        if kind == 32 {
            if let Some(j) = jobs.get(&id) {
                j.stop(ASKED);
            }
            continue;
        }
        if kind == 16 {
            #[derive(serde::Deserialize)]
            struct Peek {
                #[serde(default)]
                stills: bool,
            }
            let peek = serde_json::from_slice::<Peek>(&data[8..8 + len]);
            let (Ok(peek), false) = (peek, jobs.contains_key(&id)) else {
                drop(jobs);
                say(out, id, 69, &json!(Error::new("E_JOB_INVALID", "a setup that is not JSON, or for a job that already runs")));
                continue;
            };
            let (tx, rx) = channel();
            let j = Open { tx, waiting: Arc::default(), cancel: Arc::default(), why: Arc::default() };
            let job = Job { id, input: Input { rx, now: vec![], at: 0, waiting: j.waiting.clone(), cancel: j.cancel.clone() }, why: j.why.clone() };
            jobs.insert(id, j);
            // The workers live as long as this function runs.
            let _ = if peek.stills { stills.send(job) } else { ranges.send(job) };
        }
        // Chunks of a job that has ended are dropped.
        if let Some(j) = jobs.get(&id) {
            if j.waiting.fetch_add(data.len(), SeqCst) > MOST_AHEAD {
                j.stop(TOO_FAR);
            } else {
                // A job that no longer reads has failed and says so itself.
                let _ = j.tx.send(data);
            }
        }
    }
}
