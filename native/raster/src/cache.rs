// Finished pictures on disk, one file per key: `<dir>/<first two letters>/<key>.jrp`.
//   "JRP1", u32 width, u32 height, u32 flags (0), 16 bytes of the SHA-256 of what follows, then the pixels as one LZ4 block
// A file appears complete (written beside, then renamed) and is only believed when its checksum fits, so a torn or damaged
// file is a miss, never a wrong picture. Pictures that needed an installed font carry the font set in their name.
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

const MAGIC: &[u8; 4] = b"JRP1";
const HEAD: usize = 32;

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

/// The name of a picture that was drawn with one of this computer's fonts.
pub fn system_key(key: &str, fingerprint: &str) -> String {
    format!("{key}-{fingerprint}")
}

pub fn read(dir: &Path, key: &str) -> Option<Stored> {
    if !valid_key(key) {
        return None;
    }
    let bytes = fs::read(path(dir, key)).ok()?;
    let out = parse(&bytes);
    if out.is_none() {
        let _ = fs::remove_file(path(dir, key));
    }
    out
}

fn parse(bytes: &[u8]) -> Option<Stored> {
    let head = bytes.get(..HEAD)?;
    let word = |i: usize| u32::from_le_bytes(head[i..i + 4].try_into().unwrap());
    let (width, height) = (word(4), word(8));
    let size = width as u64 * height as u64;
    if &head[..4] != MAGIC || word(12) != 0 || size == 0 || size > crate::scene::MAX_PIXELS {
        return None;
    }
    if Sha256::digest(&bytes[HEAD..])[..16] != head[16..] {
        return None;
    }
    let pixels = lz4_flex::block::decompress(&bytes[HEAD..], size as usize * 4).ok()?;
    (pixels.len() as u64 == size * 4).then_some(Stored { width, height, pixels })
}

pub fn write(dir: &Path, key: &str, width: u32, height: u32, pixels: &[u8]) -> std::io::Result<()> {
    static SERIAL: AtomicU64 = AtomicU64::new(0);
    if !valid_key(key) {
        return Err(std::io::Error::other("not a cache key"));
    }
    let body = lz4_flex::block::compress(pixels);
    let mut head = Vec::with_capacity(HEAD);
    head.extend_from_slice(MAGIC);
    for v in [width, height, 0] {
        head.extend_from_slice(&v.to_le_bytes());
    }
    head.extend_from_slice(&Sha256::digest(&body)[..16]);
    let to = path(dir, key);
    let folder = to.parent().unwrap();
    fs::create_dir_all(folder)?;
    let part = folder.join(format!(".{}-{}.part", std::process::id(), SERIAL.fetch_add(1, Ordering::Relaxed)));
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
        write(&dir, "abcdefgh12", 30, 20, &px).unwrap();
        assert_eq!(read(&dir, "abcdefgh12").unwrap().pixels, px);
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
