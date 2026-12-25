//! Results kept between runs, in one file per programme: measurements and limiter states of blocks, AAC pieces, the
//! last solved delivery. Every entry is named by a hash of all it was made from, so an entry is never out of date, only
//! unused; every entry carries a checksum, so a damaged file loses entries, never gives wrong ones.
use crate::files::replace;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::sync::{Arc, Mutex};

const MAGIC: &[u8; 8] = b"JAPACK1\n";
/// Largest file: the entries used last stay (an hour of AAC at 256 kb/s and its measurements fit).
const KEEP_BYTES: usize = 128 << 20;
/// A file over this size is not read (nothing writes one).
const MAX_BYTES: u64 = 1 << 30;
const HEAD: usize = 28;

/// A 128-bit hash of `parts`: two SipHash runs told apart by their first word.
pub fn hash(parts: impl Hash) -> u128 {
    #[allow(clippy::default_trait_access)]
    let half = |seed: u64| {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        (seed, env!("CARGO_PKG_VERSION"), &parts).hash(&mut h);
        h.finish() as u128
    };
    half(0x6a61_7370) << 64 | half(0x6175_6469)
}

fn sum(key: u128, b: &[u8]) -> u64 {
    hash((key, b)) as u64
}

/// An entry of the file: its bytes there and their checksum, compared when the entry is first asked for.
struct Kept {
    at: std::ops::Range<usize>,
    check: u64,
}

#[derive(Default)]
struct Entries {
    file: Vec<u8>,
    kept: HashMap<u128, Kept>,
    live: HashMap<u128, Arc<Vec<u8>>>,
    /// When this run last used an entry.
    used: HashMap<u128, u64>,
    clock: u64,
    changed: bool,
}

impl Entries {
    fn touch(&mut self, key: u128) {
        self.clock += 1;
        self.used.insert(key, self.clock);
    }

    fn get(&mut self, key: u128) -> Option<Arc<Vec<u8>>> {
        if !self.live.contains_key(&key) {
            let k = self.kept.remove(&key)?;
            let b = self.file.get(k.at)?;
            if sum(key, b) != k.check {
                return None;
            }
            self.live.insert(key, Arc::new(b.to_vec()));
        }
        self.touch(key);
        self.live.get(&key).cloned()
    }
}

/// The entries of a file, up to the first whose header does not fit the file.
fn parse(file: Vec<u8>) -> Entries {
    let mut kept = HashMap::new();
    let mut at = MAGIC.len();
    if file.starts_with(MAGIC) {
        while let Some(h) = file.get(at..at + HEAD) {
            let word = |r: std::ops::Range<usize>| {
                h[r].iter().rev().fold(0u128, |v, b| v << 8 | *b as u128)
            };
            let from = at + HEAD;
            let to = from + word(24..28) as usize;
            if to > file.len() {
                break;
            }
            let (at_, check) = (from..to, word(16..24) as u64);
            kept.insert(word(0..16), Kept { at: at_, check });
            at = to;
        }
    }
    Entries {
        file,
        kept,
        ..Entries::default()
    }
}

#[derive(Default)]
pub struct Pack {
    path: Option<String>,
    entries: Mutex<Entries>,
}

impl Pack {
    pub fn open(path: Option<String>) -> Pack {
        let read = |p: &String| {
            let f = std::fs::File::open(p).ok()?;
            // (used now: the cache removes the oldest first)
            f.set_modified(std::time::SystemTime::now()).ok();
            let small = f.metadata().is_ok_and(|m| m.len() <= MAX_BYTES);
            small.then(|| std::fs::read(p).ok()).flatten()
        };
        let entries = path.as_ref().and_then(read).map(parse);
        Pack {
            path,
            entries: Mutex::new(entries.unwrap_or_default()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Entries> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn get(&self, key: u128) -> Option<Arc<Vec<u8>>> {
        self.lock().get(key)
    }

    pub fn put(&self, key: u128, v: Vec<u8>) {
        let mut e = self.lock();
        e.live.insert(key, Arc::new(v));
        e.touch(key);
        e.changed = true;
    }

    /// Writes the file when this run added something: what it used, the last first, then what earlier runs left.
    pub fn save(&self) -> Result<(), String> {
        let mut e = self.lock();
        let Some(path) = self.path.as_ref().filter(|_| e.changed) else {
            return Ok(());
        };
        let mut used: Vec<(&u128, &u64)> = e.used.iter().collect();
        used.sort_by_key(|(_, at)| std::cmp::Reverse(**at));
        let mut old: Vec<(&u128, &Kept)> = e.kept.iter().collect();
        old.sort_by_key(|(_, k)| k.at.start);
        let live = used
            .into_iter()
            .filter_map(|(k, _)| e.live.get(k).map(|v| (*k, &v[..], sum(*k, v))));
        let old = old
            .into_iter()
            .filter_map(|(k, v)| Some((*k, e.file.get(v.at.clone())?, v.check)));
        let mut room = KEEP_BYTES;
        replace(path, |w| {
            w.write_all(MAGIC).map_err(|e| e.to_string())?;
            for (k, v, check) in live.chain(old) {
                let (Ok(len), Some(left)) =
                    (u32::try_from(v.len()), room.checked_sub(HEAD + v.len()))
                else {
                    break;
                };
                room = left;
                w.write_all(&k.to_le_bytes())
                    .and_then(|_| w.write_all(&check.to_le_bytes()))
                    .and_then(|_| w.write_all(&len.to_le_bytes()))
                    .and_then(|_| w.write_all(v))
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })?;
        e.changed = false;
        Ok(())
    }
}

/// Numbers as bytes, for entries.
pub fn bytes(v: &[f64]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

pub fn numbers(b: &[u8]) -> Vec<f64> {
    b.chunks_exact(8)
        .map(|c| f64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A damaged file gives back whole entries or none, and never panics.
    #[test]
    fn damaged_file() {
        let path = std::env::temp_dir().join(format!("jasper-pack-{}", std::process::id()));
        let path = path.to_string_lossy().into_owned();
        let p = Pack::open(Some(path.clone()));
        for i in 0..20u128 {
            p.put(i, vec![i as u8; 10 + i as usize]);
        }
        p.save().unwrap();
        let good = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(parse(good.clone()).kept.len(), 20);
        for i in 0..good.len() {
            let mut bad = good.clone();
            bad[i] ^= 0x5a;
            for b in [bad, good[..i].to_vec()] {
                let mut e = parse(b);
                for k in e.kept.keys().copied().collect::<Vec<_>>() {
                    if let Some(v) = e.get(k) {
                        assert_eq!(*v, vec![k as u8; 10 + k as usize]);
                    }
                }
            }
        }
    }
}
