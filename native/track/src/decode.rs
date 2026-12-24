//! Raw frames from an FFmpeg process. The engine builds the command lines (its frame selection, protocol and filter
//! rules); FFmpeg stays a separate executable.
use serde::Deserialize;
use std::io::Read;
use std::process::{Child, ChildStdout, Command, Stdio};
use std::thread::JoinHandle;

/// A job failure: `code` is the engine's error code.
#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}
pub fn fail(code: &'static str, message: impl Into<String>) -> Failure {
    Failure {
        code,
        message: message.into(),
    }
}

/// Consecutive source frames `first …` of one FFmpeg run.
#[derive(Deserialize, Clone)]
pub struct Span {
    pub first: i64,
    pub count: usize,
    pub args: Vec<String>,
}

pub struct Frames {
    child: Child,
    out: ChildStdout,
    err: Option<JoinHandle<String>>,
    bytes: usize,
    ended: bool,
}

#[cfg(target_os = "linux")]
fn widen(out: &ChildStdout) {
    use std::os::fd::AsRawFd;
    unsafe extern "C" {
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }
    const F_SETPIPE_SZ: i32 = 1031;
    // A larger pipe saves wake-ups; refusal leaves the default size.
    // SAFETY: a plain system call on our own descriptor.
    unsafe { fcntl(out.as_raw_fd(), F_SETPIPE_SZ, 1i32 << 20) };
}
#[cfg(not(target_os = "linux"))]
fn widen(_: &ChildStdout) {}

impl Frames {
    pub fn open(ffmpeg: &str, args: &[String], bytes: usize) -> Result<Frames, Failure> {
        let mut child = Command::new(ffmpeg)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| fail("BINARY_MISSING", format!("Cannot run ffmpeg: {e}")))?;
        let out = child.stdout.take().expect("piped");
        widen(&out);
        let mut pipe = child.stderr.take().expect("piped");
        let err = std::thread::spawn(move || {
            let mut tail: Vec<u8> = vec![];
            let mut buf = [0u8; 4096];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                tail.extend_from_slice(&buf[..n]);
                if tail.len() > 8000 {
                    tail.drain(..tail.len() - 4000);
                }
            }
            String::from_utf8_lossy(&tail).trim().to_string()
        });
        Ok(Frames {
            child,
            out,
            err: Some(err),
            bytes,
            ended: false,
        })
    }

    /// The next frame; `None` at the end of the file. A failed FFmpeg run is an error.
    pub fn next(&mut self) -> Result<Option<Vec<u8>>, Failure> {
        if self.ended {
            return Ok(None);
        }
        let mut px = Vec::with_capacity(self.bytes);
        let got = (&mut self.out).take(self.bytes as u64).read_to_end(&mut px);
        if got.is_ok() && px.len() == self.bytes {
            return Ok(Some(px));
        }
        self.ended = true;
        let status = self
            .child
            .wait()
            .map_err(|e| fail("TOOL_FAILED", e.to_string()))?;
        let text = self
            .err
            .take()
            .and_then(|t| t.join().ok())
            .unwrap_or_default();
        if !status.success() {
            return Err(fail("TOOL_FAILED", format!("ffmpeg {status}: {text}")));
        }
        Ok(None)
    }
}

impl Drop for Frames {
    fn drop(&mut self) {
        if !self.ended {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

/// All the frames of a (short) span.
pub fn read_span(ffmpeg: &str, s: &Span, bytes: usize) -> Result<Vec<Vec<u8>>, Failure> {
    let mut f = Frames::open(ffmpeg, &s.args, bytes)?;
    let mut out = vec![];
    while let Some(px) = f.next()? {
        out.push(px);
    }
    Ok(out)
}
