//! Scoped worker threads over an index range. Results come back in index order, so nothing depends on scheduling.
use std::sync::atomic::{AtomicUsize, Ordering};

pub fn threads() -> usize {
    static N: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *N.get_or_init(|| {
        std::env::var("JASPER_AUDIO_THREADS")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|n| *n > 0)
            .unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |n| n.get()))
    })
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
