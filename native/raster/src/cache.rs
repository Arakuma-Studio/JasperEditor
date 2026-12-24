// Finished pictures on disk, one file per key: `<dir>/<first two letters>/<key>.jrp`.
//   "JRP1", u32 width, u32 height, u32 flags, 16 bytes of the SHA-256 of what follows, then the pixels as one LZ4 block
// Flag 1: drawn with a font of this computer, whose font set is part of the checksum.
// A file appears complete (written beside, then renamed) and is only believed when its checksum fits: a torn or damaged
// file, or one of other installed fonts, is a miss, never a wrong picture.
use crate::fonts;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime},
};

const MAGIC: &[u8; 4] = b"JRP1";
const HEAD: usize = 32;
const SYSTEM_FONTS: u32 = 1;
/// The engine removes what has not been used for long, by the file's time: a use renews it this often.
const RENEW: Duration = Duration::from_secs(24 * 3600);

pub struct Stored {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
}

/// Keys become file names: letters, digits, `-` and `_` only.
pub fn valid_key(key: &str) -> bool {
    (8..=128).contains(&key.len()) && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn path(dir: &Path, key: &str) -> PathBuf {
    dir.join(&key[..2]).join(format!("{key}.jrp"))
}

fn checksum(flags: u32, body: &[u8]) -> [u8; 16] {
    let mut h = Sha256::new();
    if flags & SYSTEM_FONTS != 0 {
        h.update(fonts::system_fingerprint());
    }
    h.update(body);
    h.finalize()[..16].try_into().unwrap()
}

pub fn read(dir: &Path, key: &str) -> Option<Stored> {
    if !valid_key(key) {
        return None;
    }
    let file = path(dir, key);
    let bytes = fs::read(&file).ok()?;
    let out = parse(&bytes);
    if out.is_none() {
        let _ = fs::remove_file(&file);
    } else {
        renew(&file);
    }
    out
}

/// The size of a stored picture by its header alone, to know that it need not be drawn. None also when only the whole
/// file can tell (fonts of this computer). Damage further in shows when the picture is read, and it is drawn then.
pub fn stored(dir: &Path, key: &str) -> Option<(u32, u32)> {
    if !valid_key(key) {
        return None;
    }
    let file = path(dir, key);
    let mut head = [0; HEAD];
    fs::File::open(&file).ok()?.read_exact(&mut head).ok()?;
    let (width, height, flags) = header(&head)?;
    (flags & SYSTEM_FONTS == 0).then(|| {
        renew(&file);
        (width, height)
    })
}

fn renew(file: &Path) {
    let age = || fs::metadata(file).and_then(|m| m.modified()).ok()?.elapsed().ok();
    if age().is_some_and(|age| age > RENEW) {
        let _ = fs::File::options().write(true).open(file).and_then(|f| f.set_modified(SystemTime::now()));
    }
}

/// Width, height and flags.
fn header(head: &[u8]) -> Option<(u32, u32, u32)> {
    let word = |i: usize| u32::from_le_bytes(head[i..i + 4].try_into().unwrap());
    let (width, height, flags) = (word(4), word(8), word(12));
    let size = width as u64 * height as u64;
    (&head[..4] == MAGIC && flags <= SYSTEM_FONTS && size > 0 && size <= crate::scene::MAX_PIXELS).then_some((width, height, flags))
}

fn parse(bytes: &[u8]) -> Option<Stored> {
    let head = bytes.get(..HEAD)?;
    let (width, height, flags) = header(head)?;
    if checksum(flags, &bytes[HEAD..]) != head[16..] {
        return None;
    }
    let size = width as usize * height as usize * 4;
    let pixels = lz4_flex::block::decompress(&bytes[HEAD..], size).ok()?;
    (pixels.len() == size).then_some(Stored { width, height, pixels })
}

/// `system`: a font of this computer was used.
pub fn write(dir: &Path, key: &str, width: u32, height: u32, pixels: &[u8], system: bool) -> std::io::Result<()> {
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    if !valid_key(key) {
        return Err(std::io::Error::other("not a cache key"));
    }
    let body = lz4_flex::block::compress(pixels);
    let flags = if system { SYSTEM_FONTS } else { 0 };
    let mut head = Vec::with_capacity(HEAD);
    head.extend_from_slice(MAGIC);
    for v in [width, height, flags] {
        head.extend_from_slice(&v.to_le_bytes());
    }
    head.extend_from_slice(&checksum(flags, &body));
    let to = path(dir, key);
    let folder = to.parent().unwrap();
    fs::create_dir_all(folder)?;
    let part = folder.join(format!(".{}-{}.partial", std::process::id(), SERIAL.fetch_add(1, Ordering::Relaxed)));
    let done = (|| {
        let mut f = fs::File::create(&part)?;
        f.write_all(&head)?;
        f.write_all(&body)?;
        drop(f);
        fs::rename(&part, &to)
    })();
    if done.is_err() {
        let _ = fs::remove_file(&part);
    }
    done
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_damaged_file_is_a_miss() {
        let dir = std::env::temp_dir().join(format!("jasper-raster-cache-{}", std::process::id()));
        let px: Vec<u8> = (0..4 * 30 * 20u32).map(|i| (i / 7) as u8).collect();
        write(&dir, "abcdefgh12", 30, 20, &px, false).unwrap();
        assert_eq!(read(&dir, "abcdefgh12").unwrap().pixels, px);
        assert_eq!(stored(&dir, "abcdefgh12"), Some((30, 20)));
        let p = path(&dir, "abcdefgh12");
        let good = fs::read(&p).unwrap();
        for cut in [0, 3, HEAD, good.len() - 1] {
            fs::write(&p, &good[..cut]).unwrap();
            assert!(read(&dir, "abcdefgh12").is_none(), "{cut} bytes");
        }
        let mut flipped = good.clone();
        *flipped.last_mut().unwrap() ^= 1;
        fs::write(&p, flipped).unwrap();
        assert!(read(&dir, "abcdefgh12").is_none());
        assert!(!p.exists(), "a damaged file is removed");
        assert!(read(&dir, "../../etc/passwd").is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}
