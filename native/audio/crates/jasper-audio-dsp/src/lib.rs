//! The DSP of the audio engine, written to give the bits of the TypeScript twins (`packages/audio-dsp`): f64
//! arithmetic in the same order, f32 where the twin stores a `Float32Array`, no fused multiply-add. Parallelism never
//! changes a result: work is cut on a fixed grid (not by thread count), stateless parts overlap by their support, and
//! recursive parts are run speculatively from a warm-up and verified against the true state (`limiter`, `loudness`).
pub mod limiter;
pub mod loudness;
pub mod measure;
pub mod oversample;
pub mod par;

/// Runs a kernel compiled for AVX2 when the CPU has it (never FMA: a contracted multiply-add rounds differently).
#[macro_export]
macro_rules! simd_dispatch {
	($(#[$m:meta])* $v:vis fn $name:ident / $avx:ident / $body:ident ( $($a:ident : $t:ty),* $(,)? ) $(-> $r:ty)?) => {
		$(#[$m])*
		$v fn $name($($a: $t),*) $(-> $r)? {
			#[cfg(target_arch = "x86_64")]
			{
				#[target_feature(enable = "avx2")]
				unsafe fn $avx($($a: $t),*) $(-> $r)? { $body($($a),*) }
				if std::arch::is_x86_feature_detected!("avx2") {
					// SAFETY: the CPU has AVX2
					return unsafe { $avx($($a),*) };
				}
			}
			$body($($a),*)
		}
	};
}
