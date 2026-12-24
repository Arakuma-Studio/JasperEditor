//! Results kept between runs, in one file per programme: measurements and limiter states of blocks, AAC pieces, the
//! last solved delivery. Every entry is named by a hash of all it was made from, so an entry is never out of date, only
//! unused; every entry carries a checksum, so a damaged file loses entries, never gives wrong ones.
use crate::files::replace;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::sync::{Arc, Mutex};

const MAGIC: &[u8; 8] = b"JAPACK1\n";
/// Entries of earlier runs stay while the file is under this size.
const KEEP_BYTES: usize = 64 << 20;
/// A file over this size is not read (nothing writes one).
const MAX_BYTES: u64 = 1 << 30;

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

#[derive(Default)]
struct Entries {
    all: HashMap<u128, Arc<Vec<u8>>>,
    /// Order in which the entries were first used by this run.
    used: Vec<u128>,
    seen: HashSet<u128>,
    /// Entries of the file, in its order.
    old: Vec<u128>,
    changed: bool,
}

#[derive(Default)]
pub struct Pack {
    path: Option<String>,
    entries: Mutex<Entries>,
}

fn sum(key: u128, b: &[u8]) -> u64 {
    hash((key, b)) as u64
}

fn parse(b: &[u8]) -> Option<Entries> {
    let mut e = Entries::default();
    let mut rest = b.strip_prefix(MAGIC)?;
    while let Some((head, after)) = rest.split_at_checked(28) {
        let key = u128::from_le_bytes(head[..16].try_into().ok()?);
        let check = u64::from_le_bytes(head[16..24].try_into().ok()?);
        let len = u32::from_le_bytes(head[24..].try_into().ok()?) as usize;
        let Some((data, next)) = after.split_at_checked(len) else {
            break;
        };
        if sum(key, data) != check {
            break;
        }
        if e.all.insert(key, Arc::new(data.to_vec())).is_none() {
            e.old.push(key);
        }
        rest = next;
    }
    Some(e)
}

impl Pack {
    pub fn open(path: Option<String>) -> Pack {
        let read = |p: &String| {
            let small = std::fs::metadata(p).is_ok_and(|m| m.len() <= MAX_BYTES);
            small.then(|| std::fs::read(p).ok()).flatten()
        };
        let entries = path.as_ref().and_then(read).and_then(|b| parse(&b));
        Pack {
            path,
            entries: Mutex::new(entries.unwrap_or_default()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Entries> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn get(&self, key: u128) -> Option<Arc<Vec<u8>>> {
        let mut e = self.lock();
        let v = e.all.get(&key).cloned()?;
        if e.seen.insert(key) {
            e.used.push(key);
        }
        Some(v)
    }

    pub fn put(&self, key: u128, v: Vec<u8>) {
        let mut e = self.lock();
        e.all.insert(key, Arc::new(v));
        if e.seen.insert(key) {
            e.used.push(key);
        }
        e.changed = true;
    }

    /// Writes the file when this run added something: what it used, then what earlier runs left.
    pub fn save(&self) -> Result<(), String> {
        let mut e = self.lock();
        let Some(path) = self.path.as_ref().filter(|_| e.changed) else {
            return Ok(());
        };
        let used: usize = e
            .used
            .iter()
            .filter_map(|k| e.all.get(k))
            .map(|v| v.len())
            .sum();
        let mut room = KEEP_BYTES.saturating_sub(used);
        let old = e.old.iter().filter(|k| !e.seen.contains(k)).filter(|k| {
            let n = e.all.get(k).map_or(0, |v| v.len());
            let fits = n <= room;
            room = if fits { room - n } else { 0 };
            fits
        });
        let keys: Vec<u128> = e.used.iter().chain(old).copied().collect();
        replace(path, |w| {
            w.write_all(MAGIC).map_err(|e| e.to_string())?;
            for (k, v) in keys.iter().filter_map(|k| Some((k, e.all.get(k)?))) {
                let Ok(len) = u32::try_from(v.len()) else {
                    continue;
                };
                w.write_all(&k.to_le_bytes())
                    .and_then(|_| w.write_all(&sum(*k, v).to_le_bytes()))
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
        assert_eq!(parse(&good).unwrap().all.len(), 20);
        for i in 0..good.len() {
            let mut bad = good.clone();
            bad[i] ^= 0x5a;
            for b in [&bad[..], &good[..i]] {
                for (k, v) in parse(b).into_iter().flat_map(|e| e.all) {
                    assert_eq!(*v, vec![k as u8; 10 + k as usize]);
                }
            }
        }
    }
}
