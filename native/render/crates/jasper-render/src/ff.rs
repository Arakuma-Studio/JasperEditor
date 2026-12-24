//! ffmpeg as a separate process: decoding what the GPU cannot (ProRes, PNG, alpha), software decoding of compressed
//! access units next to NVDEC, and encoding when there is no NVENC. Frames travel as raw video through pipes.
use crate::demux::Codec;
use crate::error::{Error, Result};
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::thread::JoinHandle;

fn tool(var: &str, name: &str) -> String {
    std::env::var(var).unwrap_or_else(|_| name.to_string())
}

pub fn command() -> Command {
    let mut c = Command::new(tool("JASPER_FFMPEG", "ffmpeg"));
    c.args(["-hide_banner", "-nostdin", "-loglevel", "error"]);
    c
}

/// A running ffmpeg; killed when dropped before it ended.
pub struct Process {
    child: Child,
    log: Option<JoinHandle<String>>,
}

fn read_log(mut e: ChildStderr) -> JoinHandle<String> {
    std::thread::spawn(move || {
        let mut text = Vec::new();
        let mut buf = [0u8; 4096];
        while let Ok(n) = e.read(&mut buf) {
            if n == 0 {
                break;
            }
            if text.len() < 16384 {
                text.extend_from_slice(&buf[..n]);
            }
        }
        String::from_utf8_lossy(&text).trim().to_string()
    })
}

impl Process {
    pub fn start(mut c: Command, input: bool, output: bool) -> Result<(Self, Option<ChildStdin>, Option<ChildStdout>)> {
        c.stdin(if input { Stdio::piped() } else { Stdio::null() });
        c.stdout(if output { Stdio::piped() } else { Stdio::null() });
        c.stderr(Stdio::piped());
        let mut child = c.spawn().map_err(|e| Error::new("E_FFMPEG", format!("cannot start ffmpeg: {e}")))?;
        for fd in [child.stdin.as_ref().map(std::os::fd::AsRawFd::as_raw_fd), child.stdout.as_ref().map(std::os::fd::AsRawFd::as_raw_fd)].into_iter().flatten() {
            // Bigger pipes mean fewer switches between the processes; a refusal changes nothing.
            // SAFETY: open descriptor owned by the child handle.
            unsafe { libc::fcntl(fd, libc::F_SETPIPE_SZ, 1 << 20) };
        }
        let (i, o) = (child.stdin.take(), child.stdout.take());
        let log = child.stderr.take().map(read_log);
        Ok((Self { child, log }, i, o))
    }

    /// Waits for the end; a failed exit becomes an error with ffmpeg's own words.
    pub fn finish(mut self) -> Result<()> {
        let status = self.child.wait()?;
        let log = self.log.take().and_then(|l| l.join().ok()).unwrap_or_default();
        if status.success() { Ok(()) } else { Err(Error::new("E_FFMPEG", format!("ffmpeg ended with {status}")).detail(log)) }
    }

    fn failure(mut self, what: &str) -> Error {
        let _ = self.child.kill();
        let _ = self.child.wait();
        Error::new("E_FFMPEG", what).detail(self.log.take().and_then(|l| l.join().ok()).unwrap_or_default())
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        if let Ok(None) = self.child.try_wait() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

/// Pixel layouts read from ffmpeg.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pixels {
    Nv12,
    Rgba,
}

impl Pixels {
    pub fn frame_bytes(self, w: u32, h: u32) -> usize {
        let n = w as usize * h as usize;
        if self == Pixels::Nv12 { n * 3 / 2 } else { n * 4 }
    }
    fn name(self) -> &'static str {
        if self == Pixels::Nv12 { "nv12" } else { "rgba" }
    }
}

/// Decodes a file from `start` seconds; frames are read one after the other.
pub struct FileReader {
    process: Option<Process>,
    out: ChildStdout,
    bytes: usize,
}

impl FileReader {
    pub fn open(path: &Path, start: f64, pixels: Pixels, size: (u32, u32), fps: Option<(u32, u32)>, threads: u32) -> Result<Self> {
        let mut c = command();
        c.args(["-threads", &threads.to_string()]);
        if start > 0.0 {
            c.args(["-ss", &format!("{start:.6}")]);
        }
        c.arg("-i").arg(path).args(["-map", "0:v:0", "-an", "-sn"]);
        let rate = fps.map(|f| format!("fps={}/{},", f.0, f.1)).unwrap_or_default();
        // Exact conversion of tagged material; untagged HD is BT.709.
        c.args(["-vf", &format!("{rate}scale={}:{}:flags=bicubic+accurate_rnd+full_chroma_int+full_chroma_inp", size.0, size.1)]);
        c.args(["-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", pixels.name(), "-"]);
        let (process, _, out) = Process::start(c, false, true)?;
        let out = out.ok_or_else(|| Error::new("E_FFMPEG", "ffmpeg without output"))?;
        Ok(Self { process: Some(process), out, bytes: pixels.frame_bytes(size.0, size.1) })
    }

    /// The next frame, or `None` at the end of the file.
    pub fn next(&mut self, buf: &mut Vec<u8>) -> Result<bool> {
        buf.resize(self.bytes, 0);
        match self.out.read_exact(buf) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => match self.process.take() {
                Some(p) => p.finish().map(|()| false),
                None => Ok(false),
            },
            Err(e) => Err(self.process.take().map_or_else(|| e.into(), |p| p.failure("reading frames failed"))),
        }
    }
}

/// Software decoder for access units cut by our own demuxer. `skip` first frames in display order are not returned.
pub struct UnitDecoder {
    pub input: Option<ChildStdin>,
    process: Option<Process>,
    pub output: Option<ChildStdout>,
}

impl UnitDecoder {
    pub fn start(codec: Codec, skip: u32, threads: u32) -> Result<Self> {
        let f = match codec {
            Codec::H264 => "h264",
            Codec::Hevc => "hevc",
            _ => return Err(Error::new("E_MEDIA_UNSUPPORTED", "only H.264 and HEVC are decoded through pipes")),
        };
        let mut c = command();
        c.args(["-threads", &threads.to_string(), "-probesize", "32", "-analyzeduration", "0"]);
        // Strict: the picture order of streams that do not declare their reordering is taken from the DPB size
        // instead of being guessed from the first frames (which loses frames).
        // Output corrupt: the last pictures after an open-group key frame are held back otherwise; they are intact.
        c.args(["-strict", "strict", "-flags", "+output_corrupt", "-f", f, "-i", "-"]);
        c.args(["-vf", &format!("select=gte(n\\,{skip})"), "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "nv12", "-"]);
        let (process, input, output) = Process::start(c, true, true)?;
        Ok(Self { input, process: Some(process), output })
    }
    pub fn finish(mut self) -> Result<()> {
        self.input.take();
        self.output.take();
        self.process.take().map_or(Ok(()), Process::finish)
    }
}

/// Encodes NV12 frames with one of ffmpeg's own encoders into a file.
pub struct FileWriter {
    input: Option<ChildStdin>,
    process: Option<Process>,
}

impl FileWriter {
    pub fn create(path: &Path, size: (u32, u32), fps: (u32, u32), encoder: &[String]) -> Result<Self> {
        let mut c = command();
        c.args(["-f", "rawvideo", "-pix_fmt", "nv12", "-s", &format!("{}x{}", size.0, size.1), "-r", &format!("{}/{}", fps.0, fps.1)]);
        c.args(["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-i", "-"]);
        c.args(encoder).arg("-y").arg(path);
        let (process, input, _) = Process::start(c, true, false)?;
        Ok(Self { input, process: Some(process) })
    }
    pub fn frame(&mut self, data: &[u8]) -> Result<()> {
        let Some(i) = &mut self.input else { return Err(Error::new("E_INTERNAL", "encoder already closed")) };
        i.write_all(data).map_err(|e| self.process.take().map_or_else(|| e.into(), |p| p.failure("the encoder stopped")))
    }
    pub fn finish(mut self) -> Result<()> {
        self.input.take();
        self.process.take().map_or(Ok(()), Process::finish)
    }
}

/// Copies the video track of any container into an MP4 with an index, for the sample reader.
pub fn remux(from: &Path, to: &Path) -> Result<()> {
    let mut c = command();
    c.arg("-i").arg(from).args(["-map", "0:v:0", "-c", "copy", "-f", "mp4", "-y"]).arg(to);
    Process::start(c, false, false)?.0.finish()
}
