//! NVENC: NV12 pictures in GPU memory in, H.264/HEVC access units out in decode order. `Encoder` is the submitting
//! side; a thread of its own waits for the bitstreams and hands them to a callback.
use crate::color::OutputColor;
use crate::cuda::{Buffer, Cuda, Stream, host_to_dev};
use crate::demux::Codec;
use crate::dylib;
use crate::error::{Error, Result};
use crate::sys::nv::*;
use serde::Deserialize;
use std::collections::VecDeque;
use std::ffi::{CStr, c_int, c_void};
use std::mem::MaybeUninit;
use std::ptr::null_mut;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};

dylib! {
    struct NvencLib from ["libnvidia-encode.so.1", "nvEncodeAPI64.dll"] code "E_NO_NVIDIA" {
        fn create_instance = "NvEncodeAPICreateInstance"(f: *mut NV_ENCODE_API_FUNCTION_LIST) -> c_int;
        fn max_version = "NvEncodeAPIGetMaxSupportedVersion"(v: *mut u32) -> c_int;
    }
}

const fn ver(v: u32) -> u32 {
    NVENCAPI_VERSION | (v << 16) | (7 << 28)
}
const HIGH: u32 = 1 << 31;

macro_rules! guid {
    ($a:literal, $b:literal, $c:literal, $($d:literal),+) => { GUID { Data1: $a, Data2: $b, Data3: $c, Data4: [$($d),+] } };
}
const H264_GUID: GUID = guid!(0x6bc82762, 0x4e63, 0x4ca4, 0xaa, 0x85, 0x1e, 0x50, 0xf3, 0x21, 0xf6, 0xbf);
const HEVC_GUID: GUID = guid!(0x790cdc88, 0x4522, 0x4d7b, 0x94, 0x25, 0xbd, 0xa9, 0x97, 0x5f, 0x76, 0x3);
const H264_HIGH_GUID: GUID = guid!(0xe7cbc309, 0x4f7a, 0x4b89, 0xaf, 0x2a, 0xd5, 0x37, 0xc9, 0x2b, 0xe3, 0x10);
const HEVC_MAIN_GUID: GUID = guid!(0xb514c39a, 0xb55b, 0x40fa, 0x87, 0x8f, 0xf1, 0x25, 0x3b, 0x4d, 0xfd, 0xec);
const HEVC_MAIN10_GUID: GUID = guid!(0xfa4d2b6c, 0x3a5b, 0x411a, 0x80, 0x18, 0x0a, 0x3f, 0x5e, 0x3c, 0x9b, 0xe5);
const PRESETS: [GUID; 7] = [
    guid!(0xfc0a8d3e, 0x45f8, 0x4cf8, 0x80, 0xc7, 0x29, 0x88, 0x71, 0x59, 0xe, 0xbf),
    guid!(0xf581cfb8, 0x88d6, 0x4381, 0x93, 0xf0, 0xdf, 0x13, 0xf9, 0xc2, 0x7d, 0xab),
    guid!(0x36850110, 0x3a07, 0x441f, 0x94, 0xd5, 0x36, 0x70, 0x63, 0x1f, 0x91, 0xf6),
    guid!(0x90a7b826, 0xdf06, 0x4862, 0xb9, 0xd2, 0xcd, 0x6d, 0x73, 0xa0, 0x86, 0x81),
    guid!(0x21c6e6b4, 0x297a, 0x4cba, 0x99, 0x8f, 0xb6, 0xcb, 0xde, 0x72, 0xad, 0xe3),
    guid!(0x8e75c279, 0x6299, 0x4ab6, 0x83, 0x2, 0xb, 0x21, 0x5a, 0x33, 0x5c, 0xf5),
    guid!(0x84848c12, 0x6f71, 0x4c13, 0x93, 0x1b, 0x53, 0xe2, 0x83, 0xf5, 0x79, 0x74),
];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub codec: String,
    /// 1 (fastest) to 7 (best). Absent: 3 with three B-frames for H.264, 4 for HEVC, the best sizes for their speed.
    pub preset: Option<u32>,
    /// Constant quality 1..51.
    pub cq: f32,
    pub gop: u32,
    /// B-frames between references; absent = the preset's own.
    pub b_frames: Option<u32>,
    /// Constant QP instead of the constant-quality rate control.
    pub qp: Option<u32>,
    /// Changes to the preset: spatial adaptive quantisation (strength 0 = off to 15), temporal, frames of look-ahead
    /// (0 = off), and B-frames other pictures may refer to. With look-ahead a file depends a little on the one before it.
    pub aq: Option<u32>,
    pub temporal_aq: Option<bool>,
    pub lookahead: Option<u32>,
    pub b_ref: Option<bool>,
    /// Peak bit rate. Absent = one that the quality does not reach. (Left to NVENC, the level would decide: 1080p60 HEVC
    /// stops at about 17 Mbit/s and H.264 at about 41, whatever the quality asked.)
    pub max_mbps: Option<f32>,
}

impl Default for Settings {
    fn default() -> Self {
        Self { codec: "h264".into(), preset: None, cq: 18.0, gop: 120, b_frames: None, qp: None, aq: None, temporal_aq: None, lookahead: None, b_ref: None, max_mbps: None }
    }
}

impl Settings {
    /// The peak in bits per second. 1080p60 H.264 stays in level 4.2 and HEVC in level 4.1 (high tier) unless the quality is
    /// so high that it needs more.
    fn peak(&self, codec: Codec, size: (u32, u32), fps: (u32, u32)) -> u32 {
        let auto = || {
            let base = if codec == Codec::H264 { if self.cq < 17.0 { 100.0 } else { 62.0 } } else if self.cq < 20.0 { 100.0 } else { 40.0 };
            let pixels = f64::from(size.0) * f64::from(size.1) * f64::from(fps.0) / f64::from(fps.1);
            (base * (pixels / (1920.0 * 1080.0 * 60.0)).max(1.0)).min(240.0)
        };
        (self.max_mbps.map_or_else(auto, |m| f64::from(m.clamp(0.1, 800.0))) * 1e6) as u32
    }

    pub fn codec(&self) -> Result<Codec> {
        match self.codec.as_str() {
            "h264" => Ok(Codec::H264),
            "hevc" => Ok(Codec::Hevc),
            c => Err(Error::new("E_JOB_INVALID", format!("unknown codec {c}"))),
        }
    }
}

pub struct Nvenc {
    f: NV_ENCODE_API_FUNCTION_LIST,
    cuda: Arc<Cuda>,
    _lib: NvencLib,
}
// SAFETY: a table of thread-safe functions.
unsafe impl Send for Nvenc {}
unsafe impl Sync for Nvenc {}

/// An encoded access unit (Annex B), in decode order.
pub struct Packet<'a> {
    pub data: &'a [u8],
    /// The timestamp given to `submit` for this picture.
    pub ts: u64,
    pub key: bool,
}

struct Input {
    buffer: Buffer,
    registered: NV_ENC_REGISTERED_PTR,
    mapped: NV_ENC_INPUT_PTR,
    ts: u64,
}

struct Shared {
    free_in: Vec<usize>,
    free_out: VecDeque<usize>,
    /// Bitstreams submitted while the encoder still asked for more input.
    pending: VecDeque<usize>,
    ready: VecDeque<usize>,
    done: bool,
    error: Option<Error>,
    /// Nobody wants the packets.
    mute: bool,
}

struct Session {
    nv: Arc<Nvenc>,
    enc: *mut c_void,
    inputs: Vec<Mutex<Input>>,
    outputs: Vec<NV_ENC_OUTPUT_PTR>,
    /// The newest submitted pictures whose bitstreams may not be asked for yet.
    held: usize,
    shared: Mutex<Shared>,
    wake: Condvar,
    stream: Stream,
    /// The driver is given this address, not the value.
    raw_stream: Box<CUstream>,
}
// SAFETY: NVENC allows one thread to submit and another to lock bitstreams; the raw pointers are only used so.
unsafe impl Send for Session {}
unsafe impl Sync for Session {}

pub struct Encoder {
    s: Arc<Session>,
    thread: Option<std::thread::JoinHandle<()>>,
    pub width: u32,
    pub height: u32,
    /// Parameter sets in Annex B form.
    pub headers: Vec<u8>,
    /// Pictures a picture may wait for in decode order (0 without B-frames).
    pub reorder: u32,
    submitted: u32,
    /// What the session was made with, and the configuration it points to.
    again: Box<NV_ENC_RECONFIGURE_PARAMS>,
    _config: Box<NV_ENC_PRESET_CONFIG>,
    /// What the preset chose, for reports.
    pub about: String,
}

/// Of both codecs.
pub const SMALLEST: (u32, u32) = (160, 64);

/// Pictures in flight: enough for the engine to work through while the renderer waits for something else (at least the
/// first number, and as many as fit the bytes up to the second).
const INPUTS: (usize, usize) = (24, 64);
const INPUT_BYTES: usize = 256 << 20;
/// With less than a batch of the renderer it would wait for itself.
const FEWEST_INPUTS: usize = 16;

fn lock(m: &Mutex<Shared>) -> MutexGuard<'_, Shared> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

macro_rules! nv {
    ($s:expr, $enc:expr, $f:ident ( $($a:expr),* )) => {{
        // SAFETY: function table filled by the driver, arguments are valid for the call.
        let r = match $s.f.$f { Some(f) => unsafe { f($enc, $($a),*) }, None => 22 };
        if r == 0 { Ok(()) } else { Err(nv_error($s, $enc, stringify!($f), r)) }
    }};
}

impl Nvenc {
    pub fn open(cuda: &Arc<Cuda>) -> Result<Arc<Self>> {
        let lib = NvencLib::load()?;
        let mut max = 0;
        let mut f = NV_ENCODE_API_FUNCTION_LIST { version: ver(2), ..Default::default() };
        // SAFETY: valid out pointers and struct version.
        unsafe {
            (lib.max_version)(&mut max);
            // The header packs major | minor << 24, this call major << 4 | minor.
            if max < (NVENCAPI_MAJOR_VERSION << 4 | NVENCAPI_MINOR_VERSION) {
                return Err(Error::new("E_NO_NVIDIA", "the NVIDIA driver is too old for this encoder"));
            }
            if (lib.create_instance)(&mut f) != 0 {
                return Err(Error::new("E_NO_NVIDIA", "NvEncodeAPICreateInstance failed"));
            }
        }
        Ok(Arc::new(Self { f, cuda: cuda.clone(), _lib: lib }))
    }

    fn session(&self) -> Result<*mut c_void> {
        self.cuda.bind()?;
        let mut open = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS { version: ver(1), deviceType: NV_ENC_DEVICE_TYPE_CUDA, device: self.cuda.raw_ctx().cast(), apiVersion: NVENCAPI_VERSION, ..Default::default() };
        let mut enc = null_mut();
        // SAFETY: valid struct and out pointer.
        let r = match self.f.nvEncOpenEncodeSessionEx { Some(f) => unsafe { f(&mut open, &mut enc) }, None => 22 };
        if r != 0 {
            return Err(nv_error(self, null_mut(), "nvEncOpenEncodeSessionEx", r));
        }
        Ok(enc)
    }

    /// The largest picture this card encodes: width and height.
    pub fn largest(&self, codec: Codec) -> Result<(u32, u32)> {
        let enc = self.session()?;
        let guid = if codec == Codec::H264 { H264_GUID } else { HEVC_GUID };
        let cap = |c| {
            let mut p = NV_ENC_CAPS_PARAM { version: ver(1), capsToQuery: c, ..Default::default() };
            let mut v = 0;
            nv!(self, enc, nvEncGetEncodeCaps(guid, &mut p, &mut v)).map(|()| v.clamp(0, 8192) as u32)
        };
        let r = cap(NV_ENC_CAPS_WIDTH_MAX).and_then(|w| Ok((w, cap(NV_ENC_CAPS_HEIGHT_MAX)?)));
        nv!(self, enc, nvEncDestroyEncoder())?;
        r
    }
}

fn nv_error(nv: &Nvenc, enc: *mut c_void, what: &str, r: u32) -> Error {
    // SAFETY: returns a string owned by the session, or null.
    let text = unsafe {
        nv.f.nvEncGetLastErrorString.filter(|_| !enc.is_null()).map(|f| f(enc)).filter(|p| !p.is_null()).map(|p| CStr::from_ptr(p).to_string_lossy().into_owned())
    };
    let code = match r {
        NV_ENC_ERR_DEVICE_NOT_EXIST => "E_DEVICE_LOST",
        // Without a session yet: also the answer when the driver allows no more of them on this machine.
        NV_ENC_ERR_OUT_OF_MEMORY | NV_ENC_ERR_INCOMPATIBLE_CLIENT_KEY if enc.is_null() => "E_ENCODER_SESSIONS",
        NV_ENC_ERR_OUT_OF_MEMORY => "E_GPU_MEMORY",
        _ => "E_ENCODER",
    };
    let e = Error::new(code, format!("{what} failed")).detail(format!("NVENC status {r} {}", text.unwrap_or_default()));
    if code == "E_ENCODER_SESSIONS" { e.retryable() } else { e }
}

/// A zeroed struct from the driver's header (every field may be zero).
fn zeroed<T>() -> T {
    // SAFETY: only used with C structs of integers and nullable pointers.
    unsafe { MaybeUninit::<T>::zeroed().assume_init() }
}

impl Encoder {
    /// Opens a session for NV12 pictures, or P010 ones with `deep` (HEVC only). `on_packet` runs on the encoder's own
    /// thread, in decode order.
    #[allow(clippy::too_many_arguments)] // What the stream is, then how it is made.
    pub fn new(nv: &Arc<Nvenc>, width: u32, height: u32, fps: (u32, u32), deep: bool, color: &OutputColor, set: &Settings, mut on_packet: impl FnMut(Packet) -> Result<()> + Send + 'static) -> Result<Self> {
        let codec = set.codec()?;
        let (preset, b_frames, b_ref) = match (set.preset, codec) {
            (None, Codec::H264) => (3, set.b_frames.or(Some(3)), set.b_ref.or(Some(true))),
            (p, _) => (p.unwrap_or(4), set.b_frames, set.b_ref),
        };
        if !(1..=7).contains(&preset) || !(set.cq > 0.0 && set.cq <= 51.0) || set.gop == 0 || set.qp.is_some_and(|q| q > 51) || set.b_frames.is_some_and(|b| b > 4) || set.aq.is_some_and(|a| a > 15) || set.lookahead.is_some_and(|l| l > 32) {
            return Err(Error::new("E_JOB_INVALID", "encoder settings out of range"));
        }
        if width < SMALLEST.0 || height < SMALLEST.1 || width > 8192 || height > 8192 || width % 2 != 0 || height % 2 != 0 || fps.0 == 0 || fps.1 == 0 {
            return Err(Error::new("E_JOB_INVALID", format!("cannot encode {width}x{height}")));
        }
        if deep && codec != Codec::Hevc {
            return Err(Error::new("E_JOB_INVALID", "NVENC writes 10 bits as HEVC only"));
        }
        nv.cuda.bind()?;
        let stream = nv.cuda.stream()?;
        let enc = nv.session()?;
        // From here the session is destroyed by Session::drop.
        let mut s = Session {
            nv: nv.clone(),
            enc,
            inputs: vec![],
            outputs: vec![],
            held: 0,
            shared: Mutex::new(Shared { free_in: vec![], free_out: VecDeque::new(), pending: VecDeque::new(), ready: VecDeque::new(), done: false, error: None, mute: false }),
            wake: Condvar::new(),
            stream,
            raw_stream: Box::new(null_mut()),
        };
        let guid = if codec == Codec::H264 { H264_GUID } else { HEVC_GUID };
        let preset = PRESETS[preset as usize - 1];
        let mut pc: Box<NV_ENC_PRESET_CONFIG> = Box::new(zeroed());
        pc.version = ver(4) | HIGH;
        pc.presetCfg.version = ver(8) | HIGH;
        nv!(nv, enc, nvEncGetEncodePresetConfigEx(guid, preset, NV_ENC_TUNING_INFO_HIGH_QUALITY, &mut *pc))?;
        let cfg = &mut pc.presetCfg;
        cfg.version = ver(8) | HIGH;
        cfg.profileGUID = if codec == Codec::H264 { H264_HIGH_GUID } else if deep { HEVC_MAIN10_GUID } else { HEVC_MAIN_GUID };
        cfg.gopLength = set.gop;
        if let Some(b) = b_frames {
            cfg.frameIntervalP = b as i32 + 1;
        }
        let b_ref = b_ref.map(|b| if b { NV_ENC_BFRAME_REF_MODE_MIDDLE } else { NV_ENC_BFRAME_REF_MODE_DISABLED });
        let rc = &mut cfg.rcParams;
        rc.multiPass = NV_ENC_MULTI_PASS_DISABLED;
        if let Some(a) = set.aq {
            rc.set_enableAQ(u32::from(a > 0));
            rc.set_aqStrength(a);
        }
        if let Some(t) = set.temporal_aq {
            rc.set_enableTemporalAQ(t.into());
        }
        if let Some(l) = set.lookahead {
            rc.set_enableLookahead(u32::from(l > 0));
            rc.lookaheadDepth = l as u16;
        }
        if let Some(q) = set.qp {
            rc.rateControlMode = NV_ENC_PARAMS_RC_CONSTQP;
            rc.constQP = NV_ENC_QP { qpInterP: q, qpInterB: (q + 2).min(51), qpIntra: q.saturating_sub(2) };
            rc.averageBitRate = 0;
            rc.maxBitRate = 0;
        } else {
            // The same constant quality as FFmpeg's `-rc vbr -cq N -b:v 0`.
            rc.rateControlMode = NV_ENC_PARAMS_RC_VBR;
            let q = (set.cq * 256.0) as u32;
            rc.targetQuality = (q >> 8) as u8;
            rc.targetQualityLSB = (q & 255) as u8;
            rc.averageBitRate = 0;
            rc.maxBitRate = set.peak(codec, (width, height), fps);
            // More than 1.25 seconds of the peak raises the level.
            rc.vbvBufferSize = rc.maxBitRate + rc.maxBitRate / 4;
        }
        let vui = NV_ENC_CONFIG_H264_VUI_PARAMETERS {
            videoSignalTypePresentFlag: 1,
            videoFormat: 5,
            colourDescriptionPresentFlag: 1,
            colourPrimaries: color.primaries.into(),
            transferCharacteristics: color.transfer.into(),
            colourMatrix: color.matrix.into(),
            // Tells the reorder depth: without it ffmpeg decodes the start of every file to guess it.
            bitstreamRestrictionFlag: 1,
            ..Default::default()
        };
        // SAFETY: the union member that matches the codec GUID.
        unsafe {
            if codec == Codec::H264 {
                let c = &mut cfg.encodeCodecConfig.h264Config;
                c.idrPeriod = set.gop;
                c.set_disableSPSPPS(1);
                c.set_repeatSPSPPS(0);
                c.set_outputAUD(0);
                c.sliceMode = 3;
                c.sliceModeData = 1;
                c.chromaFormatIDC = 1;
                (c.maxNumRefFrames, c.numRefL0, c.numRefL1) = (0, 0, 0); // chosen by the driver
                c.h264VUIParameters = vui;
                if let Some(b) = b_ref {
                    c.useBFramesAsRef = b;
                }
            } else {
                let c = &mut cfg.encodeCodecConfig.hevcConfig;
                c.idrPeriod = set.gop;
                c.set_disableSPSPPS(1);
                c.set_repeatSPSPPS(0);
                c.set_outputAUD(0);
                c.sliceMode = 3;
                c.sliceModeData = 1;
                (c.maxNumRefFramesInDPB, c.numRefL0, c.numRefL1) = (0, 0, 0);
                if deep {
                    c.set_pixelBitDepthMinus8(2);
                    c.set_chromaFormatIDC(1);
                }
                c.hevcVUIParameters = vui;
                if let Some(b) = b_ref {
                    c.useBFramesAsRef = b;
                }
            }
        }
        let reorder = u32::from(cfg.frameIntervalP > 1) * if cfg.frameIntervalP > 2 && codec_b_ref(cfg, codec) { 2 } else { 1 };
        let about = format!("lookahead {} ({}), gop P distance {}, b-ref {}, aq {}/{}", cfg.rcParams.enableLookahead(), cfg.rcParams.lookaheadDepth, cfg.frameIntervalP, codec_b_ref(cfg, codec), cfg.rcParams.enableAQ(), cfg.rcParams.enableTemporalAQ());
        let mut again: Box<NV_ENC_RECONFIGURE_PARAMS> = Box::default();
        again.version = ver(1) | HIGH;
        again.set_resetEncoder(1);
        again.set_forceIDR(1);
        let init = &mut again.reInitEncodeParams;
        init.version = ver(6) | HIGH;
        init.encodeGUID = guid;
        init.presetGUID = preset;
        init.encodeWidth = width;
        init.encodeHeight = height;
        (init.darWidth, init.darHeight) = (width, height);
        (init.frameRateNum, init.frameRateDen) = fps;
        init.enablePTD = 1;
        init.encodeConfig = cfg;
        init.tuningInfo = NV_ENC_TUNING_INFO_HIGH_QUALITY;
        nv!(nv, enc, nvEncInitializeEncoder(init))?;
        *s.raw_stream = s.stream.raw;
        let p: NV_ENC_CUSTREAM_PTR = (&raw mut *s.raw_stream).cast();
        nv!(nv, enc, nvEncSetIOCudaStreams(p, p))?;

        // The engine keeps the look-ahead and the B-frame group before it gives the first packet back.
        let held = if cfg.rcParams.enableLookahead() != 0 { cfg.rcParams.lookaheadDepth as usize } else { 0 } + cfg.frameIntervalP.max(1) as usize;
        s.held = held;
        let row = width as usize * if deep { 2 } else { 1 };
        let inputs = (INPUT_BYTES / (row * height as usize * 3 / 2)).clamp(INPUTS.0, INPUTS.1);
        let layout = if deep { NV_ENC_BUFFER_FORMAT_YUV420_10BIT } else { NV_ENC_BUFFER_FORMAT_NV12 };
        for i in 0..inputs + held {
            let buffer = match nv.cuda.alloc_pitch(row, height as usize * 3 / 2) {
                Ok(b) => b,
                // Fewer than wished for: enough for a batch of the renderer and what the engine holds back.
                Err(e) if e.code == "E_GPU_MEMORY" && i >= FEWEST_INPUTS + held => break,
                Err(e) => return Err(e),
            };
            let mut r = NV_ENC_REGISTER_RESOURCE { version: ver(4), resourceType: NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR, width, height, pitch: buffer.pitch as u32, resourceToRegister: buffer.ptr as *mut c_void, bufferFormat: layout, bufferUsage: NV_ENC_INPUT_IMAGE, ..Default::default() };
            nv!(nv, enc, nvEncRegisterResource(&mut r))?;
            s.inputs.push(Mutex::new(Input { buffer, registered: r.registeredResource, mapped: null_mut(), ts: 0 }));
            let mut b = NV_ENC_CREATE_BITSTREAM_BUFFER { version: ver(1), ..Default::default() };
            nv!(nv, enc, nvEncCreateBitstreamBuffer(&mut b))?;
            s.outputs.push(b.bitstreamBuffer);
            let sh = s.shared.get_mut().unwrap_or_else(PoisonError::into_inner);
            sh.free_in.push(i);
            sh.free_out.push_back(i);
        }
        let mut headers = vec![0u8; 1024];
        let mut n = 0u32;
        let mut sp = NV_ENC_SEQUENCE_PARAM_PAYLOAD { version: ver(1), inBufferSize: 1024, spsppsBuffer: headers.as_mut_ptr().cast(), outSPSPPSPayloadSize: &mut n, ..Default::default() };
        nv!(nv, enc, nvEncGetSequenceParams(&mut sp))?;
        headers.truncate(n as usize);

        let s = Arc::new(s);
        let worker = s.clone();
        let thread = std::thread::Builder::new().name("nvenc-out".into()).spawn(move || {
            let r = worker.nv.cuda.bind().and_then(|()| worker.drain(&mut on_packet));
            if let Err(e) = r {
                lock(&worker.shared).error.get_or_insert(e);
                worker.wake.notify_all();
            }
        })?;
        let mut e = Self { s, thread: Some(thread), width, height, headers, reorder, submitted: 0, again, _config: pc, about };
        // A session that was started again encodes H.264 a little differently from a new one, whatever it encoded before.
        // One picture makes every file the first kind.
        let (slot, ptr, pitch) = e.acquire()?;
        let black = vec![0u8; row * height as usize * 3 / 2];
        nv.cuda.copy(&host_to_dev(&black, ptr, pitch, row, height as usize * 3 / 2), None)?;
        lock(&e.s.shared).mute = true;
        e.submit(slot, 0, true)?;
        e.restart()?;
        lock(&e.s.shared).mute = false;
        Ok(e)
    }

    /// A free input picture: the slot, its address and its pitch. Waits for the encoder when all are in use.
    pub fn acquire(&self) -> Result<(usize, CUdeviceptr, usize)> {
        let mut sh = lock(&self.s.shared);
        loop {
            if let Some(e) = &sh.error {
                return Err(e.clone());
            }
            if let Some(i) = sh.free_in.pop() {
                drop(sh);
                let input = self.s.input(i);
                return Ok((i, input.buffer.ptr, input.buffer.pitch));
            }
            sh = self.s.wake.wait(sh).unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// The stream whose queued work the encoder waits for before it reads a picture.
    pub fn stream(&self) -> &Stream {
        &self.s.stream
    }

    /// Encodes the picture written into `slot`. `ts` must be unique among the pictures in flight. `first`: it and what
    /// follows become what an encoder that starts here would make of them.
    pub fn submit(&mut self, slot: usize, ts: u64, first: bool) -> Result<()> {
        if first && self.submitted > 0 {
            self.restart()?;
        }
        let s = &self.s;
        let out = {
            let mut sh = lock(&s.shared);
            loop {
                if let Some(e) = &sh.error {
                    return Err(e.clone());
                }
                if let Some(o) = sh.free_out.pop_front() {
                    break o;
                }
                sh = s.wake.wait(sh).unwrap_or_else(PoisonError::into_inner);
            }
        };
        let mut pic: Box<NV_ENC_PIC_PARAMS> = Box::new(zeroed());
        {
            let mut input = s.input(slot);
            let mut m = NV_ENC_MAP_INPUT_RESOURCE { version: ver(4), registeredResource: input.registered, ..Default::default() };
            nv!(&s.nv, s.enc, nvEncMapInputResource(&mut m))?;
            input.mapped = m.mappedResource;
            input.ts = ts;
            pic.inputBuffer = m.mappedResource;
            pic.bufferFmt = m.mappedBufferFmt;
            pic.inputPitch = input.buffer.pitch as u32;
        }
        pic.version = ver(6) | HIGH;
        (pic.inputWidth, pic.inputHeight) = (self.width, self.height);
        pic.frameIdx = self.submitted;
        self.submitted = self.submitted.wrapping_add(1);
        pic.inputTimeStamp = ts;
        pic.inputDuration = 1;
        pic.outputBitstream = s.outputs[out];
        pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        // SAFETY: as in `nv!`; the status "need more input" is not an error.
        let r = match s.nv.f.nvEncEncodePicture { Some(f) => unsafe { f(s.enc, &mut *pic) }, None => 22 };
        if r != 0 && r != NV_ENC_ERR_NEED_MORE_INPUT as u32 {
            return Err(nv_error(&s.nv, s.enc, "nvEncEncodePicture", r));
        }
        let mut sh = lock(&s.shared);
        sh.pending.push_back(out);
        if r == 0 {
            // "Success" says that some packets are ready, not that all are: with look-ahead the last ones are not.
            let n = sh.pending.len().saturating_sub(s.held);
            for _ in 0..n {
                let o = sh.pending.pop_front();
                sh.ready.extend(o);
            }
            drop(sh);
            s.wake.notify_all();
        }
        Ok(())
    }

    /// Encodes everything still held back and waits until the last packet was delivered.
    pub fn finish(mut self) -> Result<()> {
        self.stop()?;
        match lock(&self.s.shared).error.take() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    /// Ends the stream and starts one that knows nothing of it.
    fn restart(&mut self) -> Result<()> {
        self.end_stream()?;
        // With pictures in flight the result would be another one each time.
        self.idle()?;
        nv!(&self.s.nv, self.s.enc, nvEncReconfigureEncoder(&mut *self.again))?;
        self.submitted = 0;
        Ok(())
    }

    /// Has everything encoded that the engine holds back.
    fn end_stream(&self) -> Result<()> {
        let mut pic: Box<NV_ENC_PIC_PARAMS> = Box::new(zeroed());
        pic.version = ver(6) | HIGH;
        pic.encodePicFlags = NV_ENC_PIC_FLAG_EOS as u32;
        nv!(&self.s.nv, self.s.enc, nvEncEncodePicture(&mut *pic))?;
        let mut sh = lock(&self.s.shared);
        let Shared { pending, ready, .. } = &mut *sh;
        ready.append(pending);
        drop(sh);
        self.s.wake.notify_all();
        Ok(())
    }

    /// Waits until every packet was taken.
    fn idle(&self) -> Result<()> {
        let mut sh = lock(&self.s.shared);
        while sh.error.is_none() && sh.free_out.len() < self.s.outputs.len() {
            sh = self.s.wake.wait(sh).unwrap_or_else(PoisonError::into_inner);
        }
        sh.error.clone().map_or(Ok(()), Err)
    }

    /// Ends the stream and takes every packet: the driver crashes when a session with pictures in flight is destroyed.
    fn stop(&mut self) -> Result<()> {
        let Some(t) = self.thread.take() else { return Ok(()) };
        let r = if self.submitted > 0 { self.end_stream() } else { Ok(()) };
        lock(&self.s.shared).done = true;
        self.s.wake.notify_all();
        let _ = t.join();
        r
    }
}

fn codec_b_ref(cfg: &NV_ENC_CONFIG, codec: Codec) -> bool {
    // SAFETY: the union member that matches the codec.
    unsafe { (if codec == Codec::H264 { cfg.encodeCodecConfig.h264Config.useBFramesAsRef } else { cfg.encodeCodecConfig.hevcConfig.useBFramesAsRef }) != 0 }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // Dropped before `finish`: nobody wants the rest.
        if self.thread.is_some() {
            lock(&self.s.shared).error.get_or_insert_with(|| Error::new("E_CANCELLED", "the render was stopped"));
            let _ = self.stop();
        }
    }
}

impl Session {
    fn input(&self, i: usize) -> MutexGuard<'_, Input> {
        self.inputs[i].lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn drain(&self, on_packet: &mut impl FnMut(Packet) -> Result<()>) -> Result<()> {
        loop {
            let out = {
                let mut sh = lock(&self.shared);
                loop {
                    if let Some(o) = sh.ready.pop_front() {
                        break o;
                    }
                    if sh.done {
                        return Ok(());
                    }
                    sh = self.wake.wait(sh).unwrap_or_else(PoisonError::into_inner);
                }
            };
            let mut l: Box<NV_ENC_LOCK_BITSTREAM> = Box::new(zeroed());
            l.version = ver(1) | HIGH;
            l.outputBitstream = self.outputs[out];
            nv!(&self.nv, self.enc, nvEncLockBitstream(&mut *l))?;
            // SAFETY: the driver's buffer is valid until unlocked.
            let data = unsafe { std::slice::from_raw_parts(l.bitstreamBufferPtr.cast::<u8>(), l.bitstreamSizeInBytes as usize) };
            // After an error the rest is only taken out of the encoder.
            let wanted = {
                let sh = lock(&self.shared);
                sh.error.is_none() && !sh.mute
            };
            let r = if wanted { on_packet(Packet { data, ts: l.outputTimeStamp, key: l.pictureType == NV_ENC_PIC_TYPE_IDR }) } else { Ok(()) };
            nv!(&self.nv, self.enc, nvEncUnlockBitstream(l.outputBitstream))?;
            // The picture of this packet is encoded: its input can be reused (others may still be waiting as B-frames).
            let mut freed = None;
            for i in 0..self.inputs.len() {
                let mut input = self.input(i);
                if !input.mapped.is_null() && input.ts == l.outputTimeStamp {
                    nv!(&self.nv, self.enc, nvEncUnmapInputResource(input.mapped))?;
                    input.mapped = null_mut();
                    freed = Some(i);
                    break;
                }
            }
            let mut sh = lock(&self.shared);
            if let Err(e) = r {
                sh.error.get_or_insert(e);
            }
            sh.free_in.extend(freed);
            sh.free_out.push_back(out);
            drop(sh);
            self.wake.notify_all();
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.nv.cuda.bind();
        for i in 0..self.inputs.len() {
            let input = self.input(i);
            if !input.mapped.is_null() {
                let _ = nv!(&self.nv, self.enc, nvEncUnmapInputResource(input.mapped));
            }
            let _ = nv!(&self.nv, self.enc, nvEncUnregisterResource(input.registered));
        }
        for &o in &self.outputs {
            let _ = nv!(&self.nv, self.enc, nvEncDestroyBitstreamBuffer(o));
        }
        let _ = nv!(&self.nv, self.enc, nvEncDestroyEncoder());
    }
}
