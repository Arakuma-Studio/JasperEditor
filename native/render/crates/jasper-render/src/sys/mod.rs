//! Foreign interfaces, all loaded with dlopen.
pub mod nv;

/// Declares a struct of C function pointers and `load`, which resolves each one by name from the first library found.
#[macro_export]
macro_rules! dylib {
    ($(#[$m:meta])* $vis:vis struct $name:ident from [$($file:literal),+] code $code:literal {
        $(fn $f:ident = $sym:literal ( $($a:ident : $t:ty),* $(,)? ) $(-> $r:ty)?;)*
    }) => {
        $(#[$m])*
        #[allow(non_snake_case)]
        $vis struct $name { $(pub $f: unsafe extern "C" fn($($a: $t),*) $(-> $r)?,)* _lib: libloading::Library }
        impl $name {
            pub fn load() -> $crate::error::Result<Self> {
                let mut last = String::new();
                for file in [$($file),+] {
                    // SAFETY: vendor driver libraries; their initialisers have no preconditions.
                    match unsafe { libloading::Library::new(file) } {
                        Ok(lib) => {
                            // SAFETY: the signatures are those of the public headers for these symbols.
                            unsafe {
                                $(let $f = *lib.get(concat!($sym, "\0").as_bytes()).map_err(|e| {
                                    $crate::error::Error::new($code, format!("{file} has no {}", $sym)).detail(e.to_string())
                                })?;)*
                                return Ok(Self { $($f,)* _lib: lib });
                            }
                        }
                        Err(e) => last = e.to_string(),
                    }
                }
                Err($crate::error::Error::new($code, concat!("cannot load ", stringify!($name))).detail(last))
            }
        }
    };
}
