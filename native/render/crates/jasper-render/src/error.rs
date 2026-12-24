//! The error every fallible call returns: a stable code, a message and whether trying again can help.
use serde::Serialize;
use std::fmt;

#[derive(Debug, Clone, Serialize)]
pub struct Error {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub retryable: bool,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), detail: None, retryable: code == "E_GPU_MEMORY" }
    }
    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }
    pub fn retryable(mut self) -> Self {
        self.retryable = true;
        self
    }
}

/// Runs `make` again while the card is full, for a few seconds: what fills it is often another job that is about to end.
pub fn with_patience<T>(mut make: impl FnMut() -> Result<T>) -> Result<T> {
    let mut r = make();
    for wait in [0, 50, 200, 500, 1000, 2000] {
        if !matches!(&r, Err(e) if e.code == "E_GPU_MEMORY") {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(wait));
        r = make();
    }
    r
}

/// The code for what another program says went wrong.
pub fn code_of(log: &str, otherwise: &'static str) -> &'static str {
    if log.contains("No space left on device") || log.contains("Disk quota exceeded") { "E_DISK_FULL" } else { otherwise }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)?;
        if let Some(d) = &self.detail {
            write!(f, " ({d})")?;
        }
        Ok(())
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        let full = matches!(e.kind(), std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded);
        Error::new(if full { "E_DISK_FULL" } else { "E_IO" }, e.to_string())
    }
}
