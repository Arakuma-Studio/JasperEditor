//! Results on stdout, one JSON object per line, in the order they were queued.
use serde::Serialize;
use std::io::Write;
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, sync_channel};
use std::thread::JoinHandle;

/// A frame's result in tracking px.
#[derive(Serialize)]
pub struct Tracked {
    pub values: Vec<f64>,
    pub confidence: f64,
    pub lost: bool,
}

#[derive(Serialize)]
struct FrameLine<'a> {
    frame: i64,
    #[serde(flatten)]
    r: &'a Tracked,
}

pub fn frame_line(frame: i64, r: &Tracked) -> String {
    serde_json::to_string(&FrameLine { frame, r }).expect("plain numbers")
}

enum Item {
    Line(String),
    Later(Receiver<String>),
}

/// Writes lines from its own thread; flushed whenever nothing more is waiting.
pub struct Output {
    tx: SyncSender<Item>,
    thread: JoinHandle<()>,
}

#[derive(Clone)]
pub struct Lines(SyncSender<Item>);

impl Lines {
    pub fn send(&self, line: String) {
        let _ = self.0.send(Item::Line(line));
    }
    /// Computes a line on the pool; it keeps its place in the order.
    pub fn compute(&self, f: impl FnOnce() -> String + Send + 'static) {
        let (tx, rx) = sync_channel(1);
        let _ = self.0.send(Item::Later(rx));
        rayon::spawn(move || {
            let _ = tx.send(f());
        });
    }
}

impl Output {
    pub fn new() -> Output {
        let (tx, rx) = sync_channel::<Item>(256);
        let thread = std::thread::spawn(move || {
            let mut out = std::io::BufWriter::with_capacity(1 << 16, std::io::stdout().lock());
            let mut next = rx.recv().ok();
            while let Some(item) = next {
                let line = match item {
                    Item::Line(l) => l,
                    Item::Later(r) => {
                        let _ = out.flush();
                        match r.recv() {
                            Ok(l) => l,
                            Err(_) => std::process::exit(4),
                        }
                    }
                };
                // The engine is gone: nobody wants the rest.
                if writeln!(out, "{line}").is_err() {
                    std::process::exit(5);
                }
                next = match rx.try_recv() {
                    Ok(i) => Some(i),
                    Err(TryRecvError::Disconnected) => None,
                    Err(TryRecvError::Empty) => {
                        if out.flush().is_err() {
                            std::process::exit(5);
                        }
                        rx.recv().ok()
                    }
                };
            }
            let _ = out.flush();
        });
        Output { tx, thread }
    }
    pub fn lines(&self) -> Lines {
        Lines(self.tx.clone())
    }
    pub fn finish(self) {
        drop(self.tx);
        let _ = self.thread.join();
    }
}
