//! ffmpeg as a child process: bytes in, bytes out, its messages on failure.
use std::io::{Read, Write};
use std::process::{Command, Stdio};

pub fn run(
    ffmpeg: &str,
    args: &[String],
    input: Option<&[u8]>,
    hint: usize,
) -> Result<Vec<u8>, String> {
    let mut child = Command::new(ffmpeg)
        .args(["-hide_banner", "-nostdin", "-loglevel", "error"])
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
    let mut out = Vec::with_capacity(hint);
    let (mut so, mut se) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let stdin = child.stdin.take();
    let mut err = String::new();
    std::thread::scope(|s| {
        if let (Some(mut si), Some(b)) = (stdin, input) {
            // (a child that stops early closes its pipe: its exit status says why)
            s.spawn(move || si.write_all(b).ok());
        }
        let e = s.spawn(|| se.read_to_string(&mut err).ok());
        so.read_to_end(&mut out).ok();
        e.join().ok();
    });
    let st = child.wait().map_err(|e| e.to_string())?;
    if !st.success() {
        return Err(format!("ffmpeg {st}: {}", err.trim()));
    }
    Ok(out)
}

pub fn args(s: &[&str]) -> Vec<String> {
    s.iter().map(|v| v.to_string()).collect()
}

pub fn f32s(b: Vec<u8>) -> Vec<f32> {
    b.chunks_exact(4)
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

/// The little-endian bytes of samples.
pub fn bytes(v: &[f32]) -> &[u8] {
    const { assert!(cfg!(target_endian = "little")) };
    // SAFETY: f32 has no padding and any byte is a valid u8
    unsafe { std::slice::from_raw_parts(v.as_ptr().cast(), v.len() * 4) }
}
