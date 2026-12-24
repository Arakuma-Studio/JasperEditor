//! NVDEC through the cuvid parser: compressed access units in, NV12/P016 pictures in GPU memory out, in display order.
use crate::cuda::{Cuda, Stream};
use crate::demux::Codec;
use crate::dylib;
use crate::error::{Error, Result};
use crate::sys::nv::*;
use std::ffi::{c_int, c_uint, c_ulonglong, c_void};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr::null_mut;
use std::sync::Arc;

dylib! {
    struct CuvidLib from ["libnvcuvid.so.1", "nvcuvid.dll"] code "E_NO_NVIDIA" {
        fn caps = "cuvidGetDecoderCaps"(c: *mut CUVIDDECODECAPS) -> c_int;
        fn parser_create = "cuvidCreateVideoParser"(p: *mut CUvideoparser, i: *mut CUVIDPARSERPARAMS) -> c_int;
        fn parser_destroy = "cuvidDestroyVideoParser"(p: CUvideoparser) -> c_int;
        fn parse = "cuvidParseVideoData"(p: CUvideoparser, i: *mut CUVIDSOURCEDATAPACKET) -> c_int;
        fn create = "cuvidCreateDecoder"(d: *mut CUvideodecoder, i: *mut CUVIDDECODECREATEINFO) -> c_int;
        fn destroy = "cuvidDestroyDecoder"(d: CUvideodecoder) -> c_int;
        fn decode = "cuvidDecodePicture"(d: CUvideodecoder, p: *mut CUVIDPICPARAMS) -> c_int;
        fn status = "cuvidGetDecodeStatus"(d: CUvideodecoder, i: c_int, s: *mut CUVIDGETDECODESTATUS) -> c_int;
        fn map = "cuvidMapVideoFrame64"(d: CUvideodecoder, i: c_int, p: *mut c_ulonglong, pitch: *mut c_uint, v: *mut CUVIDPROCPARAMS) -> c_int;
        fn unmap = "cuvidUnmapVideoFrame64"(d: CUvideodecoder, p: c_ulonglong) -> c_int;
    }
}

/// The loaded library, shared by every decoder.
pub struct Nvdec {
    lib: CuvidLib,
    cuda: Arc<Cuda>,
}

impl Nvdec {
    pub fn open(cuda: &Arc<Cuda>) -> Result<Arc<Self>> {
        Ok(Arc::new(Self { lib: CuvidLib::load()?, cuda: cuda.clone() }))
    }
}

/// A decoded picture, valid during the callback: luma rows followed at `height` rows by interleaved chroma.
pub struct Picture {
    pub ts: i64,
    pub ptr: CUdeviceptr,
    pub pitch: usize,
    pub width: u32,
    pub height: u32,
    /// 10 to 16 bit content in the high bits of 16-bit samples.
    pub deep: bool,
}

/// Receives pictures in display order.
pub trait Sink {
    /// Whether this picture is needed; pictures not needed are decoded but neither converted nor copied.
    fn wants(&mut self, ts: i64) -> bool;
    /// `stream` holds the picture's own work: copies queued on it run after the picture is ready.
    fn picture(&mut self, p: &Picture, stream: &Stream) -> Result<()>;
}

struct State<S> {
    lib: Arc<Nvdec>,
    decoder: CUvideodecoder,
    format: Option<(i32, i32, u32, u32, u32, u32, i32)>,
    /// Decode surfaces of the current decoder.
    surfaces: u32,
    display: (u32, u32),
    deep: bool,
    stream: Stream,
    sink: S,
    error: Option<Error>,
}

/// Decode surfaces beyond the stream's own need: they keep the engine busy while pictures wait to be copied.
const EXTRA_SURFACES: u32 = 6;
const DISPLAY_DELAY: u32 = 4;

pub struct Decoder<S: Sink> {
    parser: CUvideoparser,
    // Boxed: its address is the callbacks' user data.
    state: Box<State<S>>,
}
// SAFETY: a decoder is used by one thread at a time, which binds the CUDA context first.
unsafe impl<S: Sink + Send> Send for Decoder<S> {}

fn codec_id(c: Codec) -> i32 {
    (match c {
        Codec::H264 => cudaVideoCodec_H264,
        Codec::Hevc => cudaVideoCodec_HEVC,
        Codec::Av1 => cudaVideoCodec_AV1,
        Codec::Vp9 => cudaVideoCodec_VP9,
        Codec::Other => return -1, // never a pool video; the driver refuses it
    }) as i32
}

impl<S: Sink> Decoder<S> {
    pub fn new(lib: &Arc<Nvdec>, codec: Codec, sink: S) -> Result<Self> {
        lib.cuda.bind()?;
        let mut state = Box::new(State { lib: lib.clone(), decoder: null_mut(), format: None, surfaces: 0, display: (0, 0), deep: false, stream: lib.cuda.stream()?, sink, error: None });
        let mut params = CUVIDPARSERPARAMS {
            CodecType: codec_id(codec) as _,
            ulMaxNumDecodeSurfaces: 1,
            ulErrorThreshold: 100,
            ulMaxDisplayDelay: DISPLAY_DELAY,
            pUserData: (&raw mut *state).cast(),
            pfnSequenceCallback: Some(on_sequence::<S>),
            pfnDecodePicture: Some(on_decode::<S>),
            pfnDisplayPicture: Some(on_display::<S>),
            ..Default::default()
        };
        let mut parser = null_mut();
        // SAFETY: the state outlives the parser (see Drop).
        lib.cuda.check(unsafe { (lib.lib.parser_create)(&mut parser, &mut params) }, "cuvidCreateVideoParser")?;
        Ok(Self { parser, state })
    }

    pub fn sink(&mut self) -> &mut S {
        &mut self.state.sink
    }

    /// Feeds one access unit. Pictures come out through the sink during the call.
    pub fn feed(&mut self, data: &[u8], ts: i64) -> Result<()> {
        self.packet(data, ts, CUVID_PKT_TIMESTAMP | CUVID_PKT_ENDOFPICTURE)
    }

    /// Outputs every pending picture and forgets the references; the next access unit must be a key frame.
    pub fn flush(&mut self) -> Result<()> {
        self.packet(&[], 0, CUVID_PKT_ENDOFSTREAM)
    }

    fn packet(&mut self, data: &[u8], ts: i64, flags: u32) -> Result<()> {
        let mut p = CUVIDSOURCEDATAPACKET { flags: flags as _, payload_size: data.len() as _, payload: data.as_ptr(), timestamp: ts };
        let lib = self.state.lib.clone();
        // SAFETY: the packet is only read during the call; callbacks touch `state` through the raw pointer while no
        // reference to it is alive here.
        let r = unsafe { (lib.lib.parse)(self.parser, &mut p) };
        if let Some(e) = self.state.error.take() {
            return Err(e);
        }
        lib.cuda.check(r, "cuvidParseVideoData")
    }
}

impl<S: Sink> Drop for Decoder<S> {
    fn drop(&mut self) {
        let _ = self.state.lib.cuda.bind();
        // SAFETY: destroyed once, the parser before the decoder it calls.
        unsafe {
            (self.state.lib.lib.parser_destroy)(self.parser);
            if !self.state.decoder.is_null() {
                (self.state.lib.lib.destroy)(self.state.decoder);
            }
        }
    }
}

/// Runs a callback body, keeps its error (or panic) for `packet` and tells the parser to stop.
unsafe fn guard<S: Sink>(user: *mut c_void, f: impl FnOnce(&mut State<S>) -> Result<c_int>) -> c_int {
    // SAFETY: `user` is the boxed state given to the parser.
    let st = unsafe { &mut *user.cast::<State<S>>() };
    if st.error.is_some() {
        return 0;
    }
    match catch_unwind(AssertUnwindSafe(|| f(st))) {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => {
            st.error = Some(e);
            0
        }
        Err(_) => {
            st.error = Some(Error::new("E_INTERNAL", "panic in a decoder callback"));
            0
        }
    }
}

unsafe extern "C" fn on_sequence<S: Sink>(user: *mut c_void, f: *mut CUVIDEOFORMAT) -> c_int {
    // SAFETY: called by the parser with a valid format.
    unsafe { guard::<S>(user, |st| st.sequence(&*f)) }
}
unsafe extern "C" fn on_decode<S: Sink>(user: *mut c_void, p: *mut CUVIDPICPARAMS) -> c_int {
    // SAFETY: as above; `p` is passed through unchanged.
    unsafe {
        guard::<S>(user, |st| {
            if st.decoder.is_null() {
                return Err(Error::new("E_MEDIA_INVALID", "picture before the sequence header"));
            }
            st.lib.cuda.check((st.lib.lib.decode)(st.decoder, p), "cuvidDecodePicture")?;
            Ok(1)
        })
    }
}
unsafe extern "C" fn on_display<S: Sink>(user: *mut c_void, d: *mut CUVIDPARSERDISPINFO) -> c_int {
    if d.is_null() {
        return 1;
    }
    // SAFETY: as above.
    unsafe { guard::<S>(user, |st| st.display(&*d)) }
}

impl<S: Sink> State<S> {
    fn sequence(&mut self, f: &CUVIDEOFORMAT) -> Result<c_int> {
        let a = &f.display_area;
        let (w, h) = ((a.right - a.left).max(0) as u32 & !1, (a.bottom - a.top).max(0) as u32 & !1);
        let surfaces = f.min_num_decode_surfaces as u32 + EXTRA_SURFACES;
        let key = (f.codec as i32, f.chroma_format as i32, f.coded_width, f.coded_height, w, h, f.bit_depth_luma_minus8 as i32);
        // Streams of one size may still need different numbers of reference pictures.
        if self.format == Some(key) && self.surfaces >= surfaces {
            return Ok(self.surfaces as c_int);
        }
        if f.chroma_format as u32 != cudaVideoChromaFormat_420 as u32 || w == 0 || h == 0 {
            return Err(Error::new("E_MEDIA_UNSUPPORTED", "only 4:2:0 video is decoded on the GPU"));
        }
        let mut caps = CUVIDDECODECAPS { eCodecType: f.codec, eChromaFormat: f.chroma_format, nBitDepthMinus8: f.bit_depth_luma_minus8 as _, ..Default::default() };
        // SAFETY: valid in/out struct.
        self.lib.cuda.check(unsafe { (self.lib.lib.caps)(&mut caps) }, "cuvidGetDecoderCaps")?;
        if caps.bIsSupported == 0 || f.coded_width > caps.nMaxWidth || f.coded_height > caps.nMaxHeight {
            return Err(Error::new("E_MEDIA_UNSUPPORTED", format!("this GPU cannot decode {}x{} at {} bit", f.coded_width, f.coded_height, f.bit_depth_luma_minus8 + 8)));
        }
        self.format = None;
        if !self.decoder.is_null() {
            // SAFETY: owned decoder, replaced below.
            unsafe { (self.lib.lib.destroy)(self.decoder) };
            self.decoder = null_mut();
        }
        self.deep = f.bit_depth_luma_minus8 > 0;
        let mut info = CUVIDDECODECREATEINFO {
            ulWidth: f.coded_width as _,
            ulHeight: f.coded_height as _,
            ulNumDecodeSurfaces: surfaces as _,
            CodecType: f.codec,
            ChromaFormat: f.chroma_format,
            ulCreationFlags: cudaVideoCreate_PreferCUVID as _,
            bitDepthMinus8: f.bit_depth_luma_minus8 as _,
            OutputFormat: if self.deep { cudaVideoSurfaceFormat_P016 } else { cudaVideoSurfaceFormat_NV12 },
            DeinterlaceMode: if f.progressive_sequence != 0 { cudaVideoDeinterlaceMode_Weave } else { cudaVideoDeinterlaceMode_Adaptive },
            ulTargetWidth: w as _,
            ulTargetHeight: h as _,
            ulNumOutputSurfaces: 2,
            ..Default::default()
        };
        info.display_area.left = a.left as _;
        info.display_area.top = a.top as _;
        info.display_area.right = (a.left + w as i32) as _;
        info.display_area.bottom = (a.top + h as i32) as _;
        // SAFETY: valid in/out structs.
        let r = unsafe { (self.lib.lib.create)(&mut self.decoder, &mut info) };
        if r != 0 {
            // Whatever was left there is not a decoder.
            self.decoder = null_mut();
        }
        self.lib.cuda.check(r, "cuvidCreateDecoder")?;
        self.display = (w, h);
        self.format = Some(key);
        self.surfaces = surfaces;
        Ok(surfaces as c_int)
    }

    fn display(&mut self, d: &CUVIDPARSERDISPINFO) -> Result<c_int> {
        if !self.sink.wants(d.timestamp) {
            return Ok(1);
        }
        let mut proc = CUVIDPROCPARAMS { progressive_frame: d.progressive_frame, second_field: d.repeat_first_field + 1, top_field_first: d.top_field_first, unpaired_field: (d.repeat_first_field < 0) as c_int, output_stream: self.stream.raw, ..Default::default() };
        let (mut ptr, mut pitch) = (0, 0);
        // SAFETY: mapped picture used until unmapped below, after its stream finished.
        unsafe {
            let l = &self.lib;
            l.cuda.check((l.lib.map)(self.decoder, d.picture_index, &mut ptr, &mut pitch, &mut proc), "cuvidMapVideoFrame")?;
            let mut status = CUVIDGETDECODESTATUS::default();
            let known = (l.lib.status)(self.decoder, d.picture_index, &mut status) == 0;
            let corrupt = known && status.decodeStatus as u32 == cuvidDecodeStatus_Error as u32;
            let pic = Picture { ts: d.timestamp, ptr, pitch: pitch as usize, width: self.display.0, height: self.display.1, deep: self.deep };
            let r = if corrupt { Err(Error::new("E_MEDIA_INVALID", "a frame of the media is damaged")) } else { self.sink.picture(&pic, &self.stream) };
            let s = self.stream.sync();
            l.cuda.check((l.lib.unmap)(self.decoder, ptr), "cuvidUnmapVideoFrame")?;
            r.and(s)?;
        }
        Ok(1)
    }
}
