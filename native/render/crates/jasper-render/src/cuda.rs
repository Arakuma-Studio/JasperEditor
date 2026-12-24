//! CUDA driver API: one context shared by every thread, linear buffers, streams and OpenGL interop.
use crate::dylib;
use crate::error::{Error, Result};
use crate::sys::nv::{CUDA_MEMCPY2D, CUarray, CUcontext, CUdeviceptr, CUgraphicsResource, CUstream};
use std::ffi::{CStr, c_char, c_int, c_uint, c_void};
use std::ptr::null_mut;
use std::sync::Arc;

dylib! {
    struct CudaLib from ["libcuda.so.1", "nvcuda.dll"] code "E_NO_NVIDIA" {
        fn init = "cuInit"(flags: c_uint) -> c_int;
        fn device_get = "cuDeviceGet"(dev: *mut c_int, ordinal: c_int) -> c_int;
        fn device_name = "cuDeviceGetName"(name: *mut c_char, len: c_int, dev: c_int) -> c_int;
        fn error_name = "cuGetErrorName"(err: c_int, s: *mut *const c_char) -> c_int;
        fn ctx_create = "cuCtxCreate_v2"(ctx: *mut CUcontext, flags: c_uint, dev: c_int) -> c_int;
        fn ctx_destroy = "cuCtxDestroy_v2"(ctx: CUcontext) -> c_int;
        fn ctx_set = "cuCtxSetCurrent"(ctx: CUcontext) -> c_int;
        fn mem_alloc_pitch = "cuMemAllocPitch_v2"(p: *mut CUdeviceptr, pitch: *mut usize, w: usize, h: usize, el: c_uint) -> c_int;
        fn mem_info = "cuMemGetInfo_v2"(free: *mut usize, total: *mut usize) -> c_int;
        fn mem_free = "cuMemFree_v2"(p: CUdeviceptr) -> c_int;
        fn host_alloc = "cuMemHostAlloc"(p: *mut *mut c_void, bytes: usize, flags: c_uint) -> c_int;
        fn host_free = "cuMemFreeHost"(p: *mut c_void) -> c_int;
        fn memcpy_2d = "cuMemcpy2D_v2"(c: *const CUDA_MEMCPY2D) -> c_int;
        fn memcpy_2d_async = "cuMemcpy2DAsync_v2"(c: *const CUDA_MEMCPY2D, s: CUstream) -> c_int;
        fn stream_create = "cuStreamCreate"(s: *mut CUstream, flags: c_uint) -> c_int;
        fn stream_destroy = "cuStreamDestroy_v2"(s: CUstream) -> c_int;
        fn stream_sync = "cuStreamSynchronize"(s: CUstream) -> c_int;
        fn gl_register_image = "cuGraphicsGLRegisterImage"(r: *mut CUgraphicsResource, tex: c_uint, target: c_uint, flags: c_uint) -> c_int;
        fn gfx_unregister = "cuGraphicsUnregisterResource"(r: CUgraphicsResource) -> c_int;
        fn gfx_map = "cuGraphicsMapResources"(n: c_uint, r: *mut CUgraphicsResource, s: CUstream) -> c_int;
        fn gfx_unmap = "cuGraphicsUnmapResources"(n: c_uint, r: *mut CUgraphicsResource, s: CUstream) -> c_int;
        fn gfx_array = "cuGraphicsSubResourceGetMappedArray"(a: *mut CUarray, r: CUgraphicsResource, index: c_uint, mip: c_uint) -> c_int;
    }
}

pub struct Cuda {
    lib: CudaLib,
    ctx: CUcontext,
    pub name: String,
}
// SAFETY: the driver API is thread safe; the context is made current on each thread that uses it (`bind`).
unsafe impl Send for Cuda {}
unsafe impl Sync for Cuda {}

impl Cuda {
    pub fn open(ordinal: i32) -> Result<Arc<Self>> {
        let lib = CudaLib::load()?;
        // SAFETY: plain calls with valid out pointers.
        unsafe {
            let ok = |r: c_int, what: &str| {
                if r == 0 { Ok(()) } else { Err(Error::new(if r == 2 { "E_GPU_MEMORY" } else { "E_NO_NVIDIA" }, format!("{what} failed")).detail(format!("CUDA error {r}"))) }
            };
            ok((lib.init)(0), "cuInit")?;
            let mut dev = 0;
            ok((lib.device_get)(&mut dev, ordinal), "cuDeviceGet")?;
            let mut name = [0 as c_char; 128];
            ok((lib.device_name)(name.as_mut_ptr(), 127, dev), "cuDeviceGetName")?;
            let name = CStr::from_ptr(name.as_ptr()).to_string_lossy().into_owned();
            let mut ctx = null_mut();
            // 4 = CU_CTX_SCHED_BLOCKING_SYNC: waiting threads sleep.
            ok((lib.ctx_create)(&mut ctx, 4, dev), "cuCtxCreate")?;
            Ok(Arc::new(Self { lib, ctx, name }))
        }
    }

    /// Free and total GPU memory in bytes.
    pub fn memory(&self) -> Result<(usize, usize)> {
        self.bind()?;
        let (mut free, mut total) = (0, 0);
        // SAFETY: valid out pointers.
        self.check(unsafe { (self.lib.mem_info)(&mut free, &mut total) }, "cuMemGetInfo")?;
        Ok((free, total))
    }

    pub fn raw_ctx(&self) -> CUcontext {
        self.ctx
    }

    pub fn check(&self, r: c_int, what: &str) -> Result<()> {
        if r == 0 {
            return Ok(());
        }
        let mut s: *const c_char = std::ptr::null();
        // SAFETY: returns a static string or leaves `s` null.
        let name = unsafe {
            (self.lib.error_name)(r, &mut s);
            if s.is_null() { format!("CUDA error {r}") } else { CStr::from_ptr(s).to_string_lossy().into_owned() }
        };
        let code = match r {
            2 => "E_GPU_MEMORY",
            // Unavailable, invalid or destroyed contexts, ECC and hardware faults, launches that killed the context, unknown.
            46 | 201 | 214 | 220 | 226 | 700 | 702 | 709 | 714..=719 | 999 => "E_DEVICE_LOST",
            _ => "E_CUDA",
        };
        Err(Error::new(code, format!("{what} failed")).detail(name))
    }

    /// Makes the context current on this thread.
    pub fn bind(&self) -> Result<()> {
        // SAFETY: the context lives as long as self.
        self.check(unsafe { (self.lib.ctx_set)(self.ctx) }, "cuCtxSetCurrent")
    }

    pub fn alloc_pitch(self: &Arc<Self>, width_bytes: usize, rows: usize) -> Result<Buffer> {
        let (mut ptr, mut pitch) = (0, 0);
        // SAFETY: valid out pointers.
        self.check(unsafe { (self.lib.mem_alloc_pitch)(&mut ptr, &mut pitch, width_bytes, rows, 16) }, "cuMemAllocPitch")?;
        Ok(Buffer { cuda: self.clone(), ptr, pitch, bytes: (width_bytes * rows) as u64 })
    }

    /// Main memory the GPU can read by itself: copies from it do not occupy the calling thread.
    pub fn alloc_host(self: &Arc<Self>, bytes: usize) -> Result<HostBuffer> {
        self.bind()?;
        let mut ptr = null_mut();
        // SAFETY: valid out pointer.
        self.check(unsafe { (self.lib.host_alloc)(&mut ptr, bytes.max(1), 0) }, "cuMemHostAlloc")?;
        // SAFETY: a fresh allocation of that size.
        unsafe { ptr.cast::<u8>().write_bytes(0, bytes) };
        Ok(HostBuffer { cuda: self.clone(), ptr: ptr.cast(), bytes })
    }

    pub fn copy(&self, c: &CUDA_MEMCPY2D, stream: Option<&Stream>) -> Result<()> {
        // SAFETY: `c` describes live allocations (callers own them for the length of the copy).
        let r = unsafe {
            match stream {
                Some(s) => (self.lib.memcpy_2d_async)(c, s.raw),
                None => (self.lib.memcpy_2d)(c),
            }
        };
        self.check(r, "cuMemcpy2D")
    }

    pub fn stream(self: &Arc<Self>) -> Result<Stream> {
        let mut raw = null_mut();
        // SAFETY: valid out pointer.
        self.check(unsafe { (self.lib.stream_create)(&mut raw, 0) }, "cuStreamCreate")?;
        Ok(Stream { cuda: self.clone(), raw })
    }

    /// Registers a 2D texture of the GL context current on this thread. `flags`: CU_GRAPHICS_REGISTER_FLAGS_*.
    pub fn register_texture(self: &Arc<Self>, tex: u32, flags: u32) -> Result<GlResource> {
        let mut raw = null_mut();
        // SAFETY: `tex` is a texture of the current context; 0x0DE1 = GL_TEXTURE_2D.
        self.check(unsafe { (self.lib.gl_register_image)(&mut raw, tex, 0x0DE1, flags) }, "cuGraphicsGLRegisterImage")?;
        Ok(GlResource { cuda: self.clone(), raw })
    }

    /// Maps the textures, hands their arrays to `f` and unmaps them (also when `f` fails).
    pub fn with_mapped<T>(&self, list: &[&GlResource], stream: &Stream, f: impl FnOnce(&[CUarray]) -> Result<T>) -> Result<T> {
        let mut raw: Vec<_> = list.iter().map(|r| r.raw).collect();
        let n = raw.len() as c_uint;
        // SAFETY: registered resources of the current GL context; arrays are only used while mapped.
        unsafe {
            self.check((self.lib.gfx_map)(n, raw.as_mut_ptr(), stream.raw), "cuGraphicsMapResources")?;
            let mut arrays = Vec::with_capacity(raw.len());
            let mut out = Ok(());
            for r in &raw {
                let mut a = null_mut();
                out = self.check((self.lib.gfx_array)(&mut a, *r, 0, 0), "cuGraphicsSubResourceGetMappedArray");
                if out.is_err() {
                    break;
                }
                arrays.push(a);
            }
            let out = out.and_then(|()| f(&arrays));
            if out.is_err() {
                // Copies already queued still read what the caller is about to give up.
                let _ = stream.sync();
            }
            self.check((self.lib.gfx_unmap)(n, raw.as_mut_ptr(), stream.raw), "cuGraphicsUnmapResources")?;
            out
        }
    }
}

impl Drop for Cuda {
    fn drop(&mut self) {
        // SAFETY: last owner.
        unsafe { (self.lib.ctx_destroy)(self.ctx) };
    }
}

/// A pitched allocation in GPU memory.
pub struct Buffer {
    cuda: Arc<Cuda>,
    pub ptr: CUdeviceptr,
    pub pitch: usize,
    pub bytes: u64,
}

impl Drop for Buffer {
    fn drop(&mut self) {
        let _ = self.cuda.bind();
        // SAFETY: allocated by alloc_pitch, freed once.
        unsafe { (self.cuda.lib.mem_free)(self.ptr) };
    }
}

/// Page-locked main memory.
pub struct HostBuffer {
    cuda: Arc<Cuda>,
    ptr: *mut u8,
    bytes: usize,
}
// SAFETY: plain memory, borrowed through `&self` and `&mut self`.
unsafe impl Send for HostBuffer {}
unsafe impl Sync for HostBuffer {}

impl std::ops::Deref for HostBuffer {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        // SAFETY: owned, initialised, lives as long as self.
        unsafe { std::slice::from_raw_parts(self.ptr, self.bytes) }
    }
}
impl std::ops::DerefMut for HostBuffer {
    fn deref_mut(&mut self) -> &mut [u8] {
        // SAFETY: as above, and borrowed mutably.
        unsafe { std::slice::from_raw_parts_mut(self.ptr, self.bytes) }
    }
}
impl Drop for HostBuffer {
    fn drop(&mut self) {
        let _ = self.cuda.bind();
        // SAFETY: allocated by alloc_host, freed once.
        unsafe { (self.cuda.lib.host_free)(self.ptr.cast()) };
    }
}

pub struct Stream {
    cuda: Arc<Cuda>,
    pub raw: CUstream,
}
// SAFETY: streams may be used from any thread with the context current.
unsafe impl Send for Stream {}
unsafe impl Sync for Stream {}

impl Stream {
    pub fn sync(&self) -> Result<()> {
        // SAFETY: live stream.
        self.cuda.check(unsafe { (self.cuda.lib.stream_sync)(self.raw) }, "cuStreamSynchronize")
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = self.cuda.bind();
        // SAFETY: created by `Cuda::stream`, destroyed once.
        unsafe { (self.cuda.lib.stream_destroy)(self.raw) };
    }
}

pub struct GlResource {
    cuda: Arc<Cuda>,
    raw: CUgraphicsResource,
}

impl Drop for GlResource {
    fn drop(&mut self) {
        // SAFETY: registered once; dropped on the GL thread before its texture.
        unsafe { (self.cuda.lib.gfx_unregister)(self.raw) };
    }
}

const DEVICE: u32 = 2;
const ARRAY: u32 = 3;

/// Device buffer to device buffer.
pub fn dev_to_dev(src: CUdeviceptr, src_pitch: usize, dst: CUdeviceptr, dst_pitch: usize, width: usize, rows: usize) -> CUDA_MEMCPY2D {
    CUDA_MEMCPY2D { srcMemoryType: DEVICE, srcDevice: src, srcPitch: src_pitch, dstMemoryType: DEVICE, dstDevice: dst, dstPitch: dst_pitch, WidthInBytes: width, Height: rows, ..Default::default() }
}
/// Device buffer to a mapped texture.
pub fn dev_to_array(src: CUdeviceptr, src_pitch: usize, dst: CUarray, width: usize, rows: usize) -> CUDA_MEMCPY2D {
    CUDA_MEMCPY2D { srcMemoryType: DEVICE, srcDevice: src, srcPitch: src_pitch, dstMemoryType: ARRAY, dstArray: dst, WidthInBytes: width, Height: rows, ..Default::default() }
}
/// Main memory with tight rows to a mapped texture.
pub fn host_to_array(src: &[u8], dst: CUarray, width: usize, rows: usize) -> CUDA_MEMCPY2D {
    assert!(src.len() >= width * rows);
    CUDA_MEMCPY2D { srcMemoryType: 1, srcHost: src.as_ptr().cast(), srcPitch: width, dstMemoryType: ARRAY, dstArray: dst, WidthInBytes: width, Height: rows, ..Default::default() }
}
/// Main memory with tight rows to a device buffer.
pub fn host_to_dev(src: &[u8], dst: CUdeviceptr, dst_pitch: usize, width: usize, rows: usize) -> CUDA_MEMCPY2D {
    assert!(src.len() >= width * rows);
    CUDA_MEMCPY2D { srcMemoryType: 1, srcHost: src.as_ptr().cast(), srcPitch: width, dstMemoryType: DEVICE, dstDevice: dst, dstPitch: dst_pitch, WidthInBytes: width, Height: rows, ..Default::default() }
}
/// Mapped texture to a device buffer.
pub fn array_to_dev(src: CUarray, dst: CUdeviceptr, dst_pitch: usize, width: usize, rows: usize) -> CUDA_MEMCPY2D {
    CUDA_MEMCPY2D { srcMemoryType: ARRAY, srcArray: src, dstMemoryType: DEVICE, dstDevice: dst, dstPitch: dst_pitch, WidthInBytes: width, Height: rows, ..Default::default() }
}
/// Device buffer to main memory with tight rows (checks, and frames for which the GPU has no room).
pub fn dev_to_host(src: CUdeviceptr, src_pitch: usize, dst: &mut [u8], width: usize, rows: usize) -> CUDA_MEMCPY2D {
    assert!(dst.len() >= width * rows);
    CUDA_MEMCPY2D { srcMemoryType: DEVICE, srcDevice: src, srcPitch: src_pitch, dstMemoryType: 1, dstHost: dst.as_mut_ptr().cast(), dstPitch: width, WidthInBytes: width, Height: rows, ..Default::default() }
}
