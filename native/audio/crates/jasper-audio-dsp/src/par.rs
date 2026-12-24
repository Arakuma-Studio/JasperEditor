//! Scoped worker threads over an index range. Results come back in index order, so nothing depends on scheduling.
use std::sync::atomic::{AtomicUsize, Ordering};

/// `JASPER_AUDIO_THREADS`: threads, and child processes, at once.
fn limit() -> Option<usize> {
    let v = std::env::var("JASPER_AUDIO_THREADS").ok()?;
    v.parse::<usize>().ok().filter(|n| *n > 0)
}

pub fn threads() -> usize {
    static N: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *N.get_or_init(|| {
        limit().unwrap_or_else(|| cores().unwrap_or(usize::MAX).min(processes()))
    })
}

/// How many single-threaded child processes are worth starting: the threads the system runs at once.
pub fn processes() -> usize {
    static N: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *N.get_or_init(|| {
        limit().unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get()))
    })
}

/// Physical cores (Linux): the loops here fill a core's vector units, a second thread on a core only slows them.
fn cores() -> Option<usize> {
    let text = std::fs::read_to_string("/proc/cpuinfo").ok()?;
    let mut seen = std::collections::HashSet::new();
    let mut package = "";
    for l in text.lines() {
        let Some((k, v)) = l.split_once(':') else {
            continue;
        };
        match k.trim() {
            "physical id" => package = v,
            "core id" => {
                seen.insert((package, v));
            }
            _ => {}
        }
    }
    Some(seen.len()).filter(|n| *n > 0)
}

/// `f(i)` for every `i < n` on at most `workers` threads; results in index order.
pub fn map_n<T: Send>(n: usize, workers: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let w = workers.clamp(1, n.max(1));
    if w == 1 {
        return (0..n).map(f).collect();
    }
    let next = AtomicUsize::new(0);
    let mut out: Vec<Option<T>> = Vec::with_capacity(n);
    out.resize_with(n, || None);
    let parts: Vec<Vec<(usize, T)>> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..w)
            .map(|_| {
                s.spawn(|| {
                    let mut mine = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= n {
                            break mine;
                        }
                        mine.push((i, f(i)));
                    }
                })
            })
            .collect();
        hs.into_iter()
            .map(|h| h.join().expect("audio worker"))
            .collect()
    });
    for (i, v) in parts.into_iter().flatten() {
        out[i] = Some(v);
    }
    out.into_iter()
        .map(|v| v.expect("every index ran"))
        .collect()
}

pub fn map<T: Send>(n: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    map_n(n, threads(), f)
}

/// `f(i, chunk)` over consecutive `size`-long chunks of `data`.
pub fn chunks_mut<T: Send, R: Send>(
    data: &mut [T],
    size: usize,
    f: impl Fn(usize, &mut [T]) -> R + Sync,
) -> Vec<R> {
    let slots: Vec<std::sync::Mutex<Option<&mut [T]>>> = data
        .chunks_mut(size)
        .map(|c| std::sync::Mutex::new(Some(c)))
        .collect();
    map(slots.len(), |i| {
        f(i, slots[i].lock().unwrap().take().unwrap())
    })
}
