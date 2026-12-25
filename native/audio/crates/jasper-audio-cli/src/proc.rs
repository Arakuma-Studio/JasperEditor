//! ffmpeg as a child process: bytes in, bytes out, its messages on failure.
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};

static STOP: AtomicBool = AtomicBool::new(false);

/// Nobody waits for results any more: everything under way ends with an error soon. What is finished stays.
pub fn stop() {
    STOP.store(true, Ordering::Relaxed);
}

pub fn go_on() -> Result<(), String> {
    if STOP.load(Ordering::Relaxed) {
        return Err("stopped".into());
    }
    Ok(())
}

/// How ffmpeg is started: the binary and the arguments in front of every run.
pub struct Ffmpeg {
    pub path: String,
    pub before: Vec<String>,
}

impl Ffmpeg {
    /// Runs ffmpeg with `args`; `input` goes to its stdin, `output` gets every piece of its stdout.
    pub fn run(
        &self,
        args: &[String],
        input: Option<&[u8]>,
        mut output: impl FnMut(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        go_on()?;
        let mut child = Command::new(&self.path)
            .args(&self.before)
            .args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("cannot start ffmpeg: {e}"))?;
        let (stdin, stdout, stderr) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let mut message = String::new();
        let written = std::thread::scope(|s| {
            if let (Some(mut pipe), Some(b)) = (stdin, input) {
                // (a child that stops early closes its pipe: its exit status says why)
                s.spawn(move || pipe.write_all(b).ok());
            }
            let text = s.spawn(move || {
                let mut b = Vec::new();
                if let Some(e) = stderr {
                    e.take(64 << 10).read_to_end(&mut b).ok();
                }
                String::from_utf8_lossy(&b).into_owned()
            });
            let mut r = Ok(());
            if let Some(mut out) = stdout {
                let mut buf = vec![0u8; 256 << 10];
                loop {
                    match out.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) if r.is_ok() => {
                            r = go_on().and_then(|_| output(&buf[..n]));
                            if r.is_err() {
                                child.kill().ok(); // (nothing reads the rest)
                            }
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(e) => {
                            r = Err(format!("ffmpeg: {e}"));
                            break;
                        }
                    }
                }
            }
            message = text.join().unwrap_or_default();
            r
        });
        let status = child.wait().map_err(|e| format!("ffmpeg: {e}"))?;
        written?;
        if status.success() {
            Ok(())
        } else {
            Err(format!("ffmpeg {status}: {}", message.trim()))
        }
    }

    pub fn collect(&self, args: &[String], input: Option<&[u8]>) -> Result<Vec<u8>, String> {
        let mut out = Vec::new();
        self.run(args, input, |b| {
            out.extend_from_slice(b);
            Ok(())
        })?;
        Ok(out)
    }
}

pub fn args(s: &[&str]) -> Vec<String> {
    s.iter().map(|v| v.to_string()).collect()
}

/// The little-endian bytes of interleaved samples.
pub fn interleaved(planar: &[&[f32]]) -> Vec<u8> {
    let n = planar.iter().map(|c| c.len()).min().unwrap_or(0);
    let mut b = Vec::with_capacity(n * planar.len() * 4);
    for i in 0..n {
        for c in planar {
            b.extend_from_slice(&c[i].to_le_bytes());
        }
    }
    b
}

/// Interleaved little-endian samples, split into channels.
pub fn planar(b: &[u8], channels: usize) -> Vec<Vec<f32>> {
    let mut out = vec![Vec::with_capacity(b.len() / (4 * channels.max(1))); channels];
    for frame in b.chunks_exact(4 * channels.max(1)) {
        for (o, s) in out.iter_mut().zip(frame.chunks_exact(4)) {
            o.push(f32::from_le_bytes([s[0], s[1], s[2], s[3]]));
        }
    }
    out
}
