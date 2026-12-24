//! ffmpeg as a separate process: decoding what the GPU cannot (ProRes, PNG, alpha), software decoding of compressed
//! access units next to NVDEC, and encoding when there is no NVENC. Frames travel as raw video through pipes.
use crate::color::OutputColor;
use crate::demux::{Codec, Video};
use crate::error::{Error, Result, code_of};
use crate::transport::{Matrix, Range, VideoColor};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::Arc;
use std::sync::mpsc::{Receiver, SyncSender, channel, sync_channel};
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
        if status.success() { Ok(()) } else { Err(Error::new(code_of(&log, "E_FFMPEG"), format!("ffmpeg ended with {status}")).detail(log)) }
    }

    fn failure(mut self, what: &str) -> Error {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let log = self.log.take().and_then(|l| l.join().ok()).unwrap_or_default();
        Error::new(code_of(&log, "E_FFMPEG"), what).detail(log)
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

/// Gives ffmpeg a media file to read, which may name other local files but nothing on a network (`LOCAL_PROTOCOLS`,
/// protocols.ts).
fn read<'a>(c: &'a mut Command, file: &Path) -> &'a mut Command {
    c.args(["-protocol_whitelist", "file,crypto,data", "-i"]).arg(file)
}

/// A file ffmpeg decodes to RGBA: what NVDEC and the 4:2:0 path cannot take.
#[derive(Clone)]
pub struct FileSource {
    pub path: PathBuf,
    /// Stored size (before rotation).
    pub size: (u32, u32),
    /// 16-bit integers instead of bytes.
    pub deep: bool,
    /// `None`: a still in the colours its own tags describe.
    pub color: Option<VideoColor>,
    /// Knows the time of every frame.
    pub index: Option<Arc<Video>>,
}

impl FileSource {
    pub fn frame_bytes(&self) -> usize {
        self.size.0 as usize * self.size.1 as usize * if self.deep { 8 } else { 4 }
    }

    /// Reads the frames from `frame` on.
    pub fn reader(&self, frame: u32, threads: u32) -> Result<FileReader> {
        let mut c = command();
        c.args(["-threads", &threads.to_string(), "-noautorotate"]);
        if let (Some(v), 1..) = (&self.index, frame) {
            // Half a frame early, so that rounding cannot skip the wanted one.
            let (a, b) = (v.time(frame - 1), v.time(frame));
            c.args(["-ss", &format!("{:.6}", f64::midpoint(a, b))]);
        }
        read(&mut c, &self.path).args(["-map", "0:v:0", "-an", "-sn"]);
        let input = match self.color {
            Some(c) => format!(
                "in_color_matrix={}:in_range={}:",
                match c.matrix {
                    Matrix::Bt601 => "bt601",
                    Matrix::Bt2020 => "bt2020nc",
                    Matrix::Bt709 | Matrix::Rgb => "bt709",
                },
                if c.range == Range::Tv && c.matrix != Matrix::Rgb { "tv" } else { "pc" }
            ),
            None => String::new(),
        };
        c.args(["-vf", &format!("scale={}:{}:{input}flags=bilinear+accurate_rnd+full_chroma_int", self.size.0, self.size.1)]);
        c.args(["-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", if self.deep { "rgba64le" } else { "rgba" }, "-"]);
        let (process, _, out) = Process::start(c, false, true)?;
        let out = out.ok_or_else(|| Error::new("E_FFMPEG", "ffmpeg without output"))?;
        Ok(FileReader { process: Some(process), out })
    }

    /// The first picture.
    pub fn picture(&self) -> Result<Arc<crate::bakes::Pixels>> {
        let mut buf = vec![0; self.frame_bytes()];
        if !self.reader(0, 1)?.read(&mut buf)? {
            return Err(Error::new("E_MEDIA_INVALID", "a still without a picture"));
        }
        Ok(Arc::new(buf.into()))
    }
}

/// Frames read one after the other.
pub struct FileReader {
    process: Option<Process>,
    out: ChildStdout,
}

impl FileReader {
    /// Fills `buf` with the next frame; false at the end of the file.
    pub fn read(&mut self, buf: &mut [u8]) -> Result<bool> {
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
        // The code values as they are: the renderer knows the range, ffmpeg must not convert it.
        c.args(["-vf", &format!("select=gte(n\\,{skip}),scale=in_range=tv:out_range=tv,format=nv12"), "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "nv12", "-"]);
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
    /// Pictures on their way to the encoder, whose pipe a thread feeds, and their buffers on the way back.
    input: Option<SyncSender<Vec<u8>>>,
    used: Receiver<Vec<u8>>,
    feeder: Option<JoinHandle<std::io::Result<()>>>,
    process: Option<Process>,
    /// Removed unless the file was finished.
    path: Option<PathBuf>,
}

impl Drop for FileWriter {
    fn drop(&mut self) {
        self.input.take();
        self.process.take();
        if let Some(p) = &self.path {
            let _ = std::fs::remove_file(p);
        }
    }
}

impl FileWriter {
    /// Writes to `path`, which gets the container `name` stands for. `pixels`: "rgba", "rgba64le", or one of ffmpeg's
    /// YUV formats in limited range, in the colours `color` names.
    pub fn create(path: &Path, name: &Path, size: (u32, u32), fps: (u32, u32), pixels: &str, color: &OutputColor, encoder: &[String]) -> Result<Self> {
        let mut c = command();
        c.args(["-f", "rawvideo", "-pix_fmt", pixels, "-s", &format!("{}x{}", size.0, size.1), "-r", &format!("{}/{}", fps.0, fps.1)]);
        let [primaries, transfer, matrix] = color.names();
        let tags = ["-colorspace", matrix, "-color_primaries", primaries, "-color_trc", transfer, "-color_range", "tv"];
        if pixels.starts_with("rgba") {
            let out = if color.matrix == 9 { "bt2020" } else { "bt709" };
            c.args(["-i", "-", "-vf", &format!("scale=out_color_matrix={out}:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int+full_chroma_inp,setparams=range=tv:color_primaries={primaries}:color_trc={transfer}:colorspace={matrix}")]);
            c.args(tags);
        } else {
            c.args(tags).args(["-i", "-"]);
        }
        // The host's arguments come last and win.
        c.args(encoder);
        if !encoder.iter().any(|a| a == "-f") {
            let format = match name.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase().as_str() {
                "mp4" | "m4v" => "mp4",
                "mov" => "mov",
                "mkv" => "matroska",
                "webm" => "webm",
                "mxf" => "mxf",
                e => return Err(Error::new("E_JOB_INVALID", format!("no container is known for .{e}: name it with -f"))),
            };
            c.args(["-f", format]);
        }
        c.arg("-y").arg(path);
        let (process, pipe, _) = Process::start(c, true, false)?;
        let Some(mut pipe) = pipe else { return Err(Error::new("E_INTERNAL", "ffmpeg has no input")) };
        let (input, pictures) = sync_channel::<Vec<u8>>(2);
        let (back, used) = channel();
        let feeder = std::thread::Builder::new().name("encoder".into()).spawn(move || {
            for p in pictures {
                pipe.write_all(&p)?;
                let _ = back.send(p);
            }
            Ok(())
        })?;
        Ok(Self { input: Some(input), used, feeder: Some(feeder), process: Some(process), path: Some(path.into()) })
    }

    /// Takes a picture and leaves an old buffer in its place.
    pub fn frame(&mut self, data: &mut Vec<u8>) -> Result<()> {
        let Some(i) = &self.input else { return Err(Error::new("E_INTERNAL", "encoder already closed")) };
        let next = self.used.try_recv().unwrap_or_default();
        if i.send(std::mem::replace(data, next)).is_ok() { Ok(()) } else { self.fed() }
    }

    /// Waits until the encoder has every picture, or says why it stopped taking them.
    fn fed(&mut self) -> Result<()> {
        self.input.take();
        let r = self.feeder.take().map_or(Ok(Ok(())), JoinHandle::join).map_err(|_| Error::new("E_INTERNAL", "the encoder's feeder panicked"))?;
        r.map_err(|e| self.process.take().map_or_else(|| e.into(), |p| p.failure("the encoder stopped")))
    }

    pub fn finish(mut self) -> Result<()> {
        self.fed()?;
        self.process.take().map_or(Ok(()), Process::finish)?;
        self.path = None;
        Ok(())
    }
}

/// Copies the video track of any container into an MP4 with an index, for the sample reader.
pub fn remux(from: &Path, to: &Path) -> Result<()> {
    let mut c = command();
    read(&mut c, from).args(["-map", "0:v:0", "-c", "copy", "-f", "mp4", "-y"]).arg(to);
    Process::start(c, false, false)?.0.finish()
}
