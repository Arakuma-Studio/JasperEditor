//! One body, compiled for the baseline and for AVX2. No fused multiply-add, so both versions of a function return the
//! same bits and results do not depend on the machine.

#[macro_export]
macro_rules! multiversion {
	($(#[$m:meta])* $vis:vis fn $name:ident($($a:ident : $t:ty),* $(,)?) $(-> $r:ty)? $body:block) => {
		$(#[$m])*
		#[allow(clippy::too_many_arguments)]
		$vis fn $name($($a: $t),*) $(-> $r)? {
			#[inline(always)]
			#[allow(clippy::too_many_arguments)]
			fn body($($a: $t),*) $(-> $r)? $body
			#[cfg(target_arch = "x86_64")]
			{
				#[target_feature(enable = "avx2")]
				#[allow(clippy::too_many_arguments)]
				fn avx2($($a: $t),*) $(-> $r)? {
					body($($a),*)
				}
				if std::arch::is_x86_feature_detected!("avx2") {
					// SAFETY: the CPU has AVX2.
					return unsafe { avx2($($a),*) };
				}
			}
			body($($a),*)
		}
	};
}
