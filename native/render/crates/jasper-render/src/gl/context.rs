//! Headless OpenGL ES 3 context: EGL device platform (no display server), surfaceless.
use super::api::Gl;
use crate::dylib;
use crate::error::{Error, Result};
use std::ffi::{CStr, CString, c_char, c_int, c_uint, c_void};
use std::ptr::{null, null_mut};

type Ptr = *mut c_void;

dylib! {
    struct EglLib from ["libEGL.so.1", "libEGL.dll"] code "E_NO_GPU" {
        fn proc_addr = "eglGetProcAddress"(n: *const c_char) -> *const c_void;
        fn initialize = "eglInitialize"(d: Ptr, a: *mut c_int, b: *mut c_int) -> c_uint;
        fn bind_api = "eglBindAPI"(a: c_uint) -> c_uint;
        fn choose = "eglChooseConfig"(d: Ptr, a: *const c_int, c: *mut Ptr, n: c_int, got: *mut c_int) -> c_uint;
        fn create = "eglCreateContext"(d: Ptr, c: Ptr, share: Ptr, a: *const c_int) -> Ptr;
        fn destroy = "eglDestroyContext"(d: Ptr, c: Ptr) -> c_uint;
        fn make_current = "eglMakeCurrent"(d: Ptr, s: Ptr, r: Ptr, c: Ptr) -> c_uint;
        fn error = "eglGetError"() -> c_int;
    }
}

type QueryDevices = unsafe extern "C" fn(c_int, *mut Ptr, *mut c_int) -> c_uint;
type PlatformDisplay = unsafe extern "C" fn(c_uint, Ptr, *const c_int) -> Ptr;
type DeviceAttrib = unsafe extern "C" fn(Ptr, c_int, *mut isize) -> c_uint;
type DeviceString = unsafe extern "C" fn(Ptr, c_int) -> *const c_char;

type ResetStatus = unsafe extern "system" fn() -> c_uint;

const PLATFORM_DEVICE: c_uint = 0x313F;
const CUDA_DEVICE: c_int = 0x323A;
const EXTENSIONS: c_int = 0x3055;

pub struct Context {
    egl: EglLib,
    display: Ptr,
    ctx: Ptr,
    pub gl: Gl,
    /// Tells whether the GPU was reset.
    lost: Option<ResetStatus>,
    pub renderer: String,
    pub version: String,
}

/// Which device to render on.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Device {
    /// The device of this CUDA ordinal.
    Cuda(i32),
    /// Any GPU, else the software rasteriser.
    Any,
    Software,
}

impl Context {
    pub fn new(want: Device) -> Result<Self> {
        let egl = EglLib::load()?;
        let get = |n: &str| {
            let c = CString::new(n).unwrap_or_default();
            // SAFETY: valid string; null for unknown names.
            unsafe { (egl.proc_addr)(c.as_ptr()) }
        };
        let missing = |n: &str| Error::new("E_NO_GPU", format!("EGL has no {n}"));
        let ext = |n: &str| Some(get(n)).filter(|p| !p.is_null()).ok_or_else(|| missing(n));
        // SAFETY: signatures of EGL_EXT_device_enumeration, EGL_EXT_device_query and EGL_EXT_platform_base.
        let (query, display_of, attrib, string) = unsafe {
            (
                std::mem::transmute::<*const c_void, QueryDevices>(ext("eglQueryDevicesEXT")?),
                std::mem::transmute::<*const c_void, PlatformDisplay>(ext("eglGetPlatformDisplayEXT")?),
                std::mem::transmute::<*const c_void, DeviceAttrib>(ext("eglQueryDeviceAttribEXT")?),
                std::mem::transmute::<*const c_void, DeviceString>(ext("eglQueryDeviceStringEXT")?),
            )
        };
        let mut devices = [null_mut(); 16];
        let mut n = 0;
        // SAFETY: room for 16 handles.
        unsafe { query(16, devices.as_mut_ptr(), &mut n) };
        let mut tried = String::new();
        let mut list: Vec<(u8, Ptr)> = Vec::new();
        for &d in devices.iter().take(n.max(0) as usize) {
            // SAFETY: device handles from the query.
            let (cuda, exts) = unsafe {
                let mut v = -1isize;
                let ok = attrib(d, CUDA_DEVICE, &mut v) != 0;
                // The failed query leaves an error behind.
                (egl.error)();
                let s = string(d, EXTENSIONS);
                (ok.then_some(v), if s.is_null() { String::new() } else { CStr::from_ptr(s).to_string_lossy().into_owned() })
            };
            let software = exts.contains("EGL_MESA_device_software");
            let rank = match want {
                Device::Cuda(o) if cuda == Some(o as isize) => 0,
                Device::Any => software as u8,
                Device::Software if software => 0,
                _ => continue,
            };
            list.push((rank, d));
        }
        list.sort_by_key(|x| x.0);
        for (_, d) in list {
            // SAFETY: EGL calls with handles checked at each step.
            match unsafe { Self::on_device(&egl, display_of(PLATFORM_DEVICE, d, null())) } {
                Ok((display, ctx)) => {
                    // SAFETY: the context is current.
                    let gl = unsafe { Gl::load(get)? };
                    // SAFETY: static strings of the current context.
                    let text = |n| unsafe {
                        let p = (gl.GetString)(n);
                        if p.is_null() { String::new() } else { CStr::from_ptr(p.cast()).to_string_lossy().into_owned() }
                    };
                    let (renderer, version) = (text(0x1F01), text(0x1F02));
                    // Part of ES 3.2; older contexts cannot tell.
                    let p = get("glGetGraphicsResetStatus");
                    // SAFETY: the signature of that function.
                    let lost = (version.contains("ES 3.2") && !p.is_null()).then(|| unsafe { std::mem::transmute::<*const c_void, ResetStatus>(p) });
                    return Ok(Self { egl, display, ctx, gl, lost, renderer, version });
                }
                Err(e) => tried = e.to_string(),
            }
        }
        Err(Error::new("E_NO_GPU", format!("no OpenGL ES 3 device for {want:?}")).detail(tried))
    }

    unsafe fn on_device(egl: &EglLib, display: Ptr) -> Result<(Ptr, Ptr)> {
        // SAFETY: see the caller.
        unsafe {
            let fail = |what: &str| Error::new("E_NO_GPU", format!("{what} failed")).detail(format!("EGL error {:#x}", (egl.error)()));
            if display.is_null() || (egl.initialize)(display, null_mut(), null_mut()) == 0 {
                return Err(fail("eglInitialize"));
            }
            // EGL_OPENGL_ES_API
            if (egl.bind_api)(0x30A0) == 0 {
                return Err(fail("eglBindAPI"));
            }
            // SURFACE_TYPE = PBUFFER, RENDERABLE_TYPE = ES3
            let want = [0x3033, 1, 0x3040, 0x40, 0x3038];
            let (mut config, mut n) = (null_mut(), 0);
            if (egl.choose)(display, want.as_ptr(), &mut config, 1, &mut n) == 0 || n == 0 {
                return Err(fail("eglChooseConfig"));
            }
            // With EGL_CONTEXT_OPENGL_RESET_NOTIFICATION_STRATEGY = LOSE_CONTEXT_ON_RESET, a reset of the GPU can be seen.
            for (minor, watched) in [(2, true), (2, false), (1, false), (0, false)] {
                let attrs = [0x3098, 3, 0x30FB, minor, if watched { 0x31BD } else { 0x3038 }, 0x31BF, 0x3038];
                let ctx = (egl.create)(display, config, null_mut(), attrs.as_ptr());
                if ctx.is_null() {
                    continue;
                }
                if (egl.make_current)(display, null_mut(), null_mut(), ctx) == 0 {
                    (egl.destroy)(display, ctx);
                    return Err(fail("eglMakeCurrent"));
                }
                return Ok((display, ctx));
            }
            Err(fail("eglCreateContext"))
        }
    }

    /// An error when the GPU was reset: everything of this context is gone then.
    pub fn alive(&self) -> Result<()> {
        // SAFETY: loaded from this context.
        match self.lost.map_or(0, |f| unsafe { f() }) {
            0 => Ok(()),
            s => Err(Error::new("E_DEVICE_LOST", format!("the GPU was reset ({s:#x})")).retryable()),
        }
    }

    pub fn check(&self, what: &str) -> Result<()> {
        // SAFETY: current context.
        let first = unsafe { (self.gl.GetError)() };
        // Errors queue up; the next call must not be blamed for the rest.
        for _ in 0..8 {
            // SAFETY: as above.
            if first == 0 || unsafe { (self.gl.GetError)() } == 0 {
                break;
            }
        }
        match first {
            0 => Ok(()),
            0x505 => Err(Error::new("E_GPU_MEMORY", format!("{what}: out of GPU memory"))),
            e => Err(Error::new("E_GL", format!("{what}: OpenGL error {e:#x}"))),
        }
    }
}

impl Drop for Context {
    fn drop(&mut self) {
        // SAFETY: owned handles, released once on the thread that made them current.
        unsafe {
            (self.egl.make_current)(self.display, null_mut(), null_mut(), null_mut());
            (self.egl.destroy)(self.display, self.ctx);
        }
    }
}
