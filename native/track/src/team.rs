//! A small thread team for the sequential part of a tracker: each frame has several parallel sections of tens of
//! microseconds, too short to sleep and wake for. Workers spin briefly between sections, then park.
//!
//! A section is `n` independent tasks; which thread runs a task never changes its result, so the output is the same
//! for any team size.
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;

type Call = unsafe fn(*const (), usize);

struct Shared {
    /// `epoch << 40 | tasks << 20 | next`: one fetch-add claims a task of a known section.
    state: AtomicU64,
    call: AtomicPtr<()>,
    data: AtomicPtr<()>,
    done: AtomicUsize,
    sleeping: AtomicUsize,
    stop: AtomicBool,
    lock: Mutex<()>,
    wake: Condvar,
}

const FIELD: u64 = (1 << 20) - 1;
const SPINS: u32 = 4000;

pub struct Team {
    shared: Arc<Shared>,
    threads: Vec<JoinHandle<()>>,
}

impl Team {
    /// A team of `size` threads, the caller included.
    pub fn new(size: usize) -> Team {
        let shared = Arc::new(Shared {
            state: AtomicU64::new(0),
            call: AtomicPtr::new(std::ptr::null_mut()),
            data: AtomicPtr::new(std::ptr::null_mut()),
            done: AtomicUsize::new(0),
            sleeping: AtomicUsize::new(0),
            stop: AtomicBool::new(false),
            lock: Mutex::new(()),
            wake: Condvar::new(),
        });
        let threads = (1..size.max(1))
            .map(|_| {
                let s = shared.clone();
                std::thread::spawn(move || worker(&s))
            })
            .collect();
        Team { shared, threads }
    }

    /// Runs `f(0) … f(n - 1)`, in any order, on the team; returns when all are done.
    pub fn run<F: Fn(usize) + Sync>(&self, n: usize, f: F) {
        if self.threads.is_empty() || n <= 1 {
            (0..n).for_each(f);
            return;
        }
        assert!((n as u64) < FIELD / 2);
        unsafe fn call<F: Fn(usize)>(data: *const (), i: usize) {
            // SAFETY: `data` is the `f` of the section task `i` was claimed from, alive until every task is done.
            unsafe { (*(data as *const F))(i) }
        }
        let s = &*self.shared;
        s.call
            .store(call::<F> as Call as *mut (), Ordering::Relaxed);
        s.data.store(&f as *const F as *mut (), Ordering::Relaxed);
        s.done.store(0, Ordering::Relaxed);
        let epoch = (s.state.load(Ordering::Relaxed) >> 40) + 1;
        s.state
            .store((epoch << 40) | ((n as u64) << 20), Ordering::SeqCst);
        if s.sleeping.load(Ordering::SeqCst) > 0 {
            drop(s.lock.lock().unwrap());
            s.wake.notify_all();
        }
        help(s);
        let mut spins = 0u32;
        while s.done.load(Ordering::Acquire) < n {
            spins += 1;
            if spins < SPINS {
                std::hint::spin_loop()
            } else {
                std::thread::yield_now()
            }
        }
    }

    /// Splits `0..len` into blocks of `block` (fixed, not by thread count) and runs `f(block index, range)`.
    pub fn blocks<F: Fn(usize, std::ops::Range<usize>) + Sync>(
        &self,
        len: usize,
        block: usize,
        f: F,
    ) {
        let block = block.max(1);
        self.run(len.div_ceil(block), |i| {
            f(i, i * block..((i + 1) * block).min(len))
        });
    }

    /// `f(i)` for every `i`, collected in order.
    pub fn map<T: Send, F: Fn(usize) -> T + Sync>(&self, n: usize, f: F) -> Vec<T> {
        let mut out: Vec<Option<T>> = (0..n).map(|_| None).collect();
        let slots = Slots::new(&mut out);
        // SAFETY: every task writes its own slot.
        self.run(n, |i| unsafe { *slots.get(i) = Some(f(i)) });
        out.into_iter().map(|v| v.unwrap()).collect()
    }
}

impl Drop for Team {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        drop(self.shared.lock.lock().unwrap());
        self.shared.wake.notify_all();
        for t in self.threads.drain(..) {
            let _ = t.join();
        }
    }
}

/// Claims and runs tasks of the current section until none is left.
fn help(s: &Shared) {
    loop {
        let v = s.state.load(Ordering::Acquire);
        if (v & FIELD) >= ((v >> 20) & FIELD) {
            return;
        }
        let v = s.state.fetch_add(1, Ordering::AcqRel);
        let i = v & FIELD;
        if i >= ((v >> 20) & FIELD) {
            return;
        }
        // A claimed task keeps its section open, so `call` and `data` are that section's.
        let call = s.call.load(Ordering::Relaxed);
        let data = s.data.load(Ordering::Relaxed);
        // SAFETY: `call` was stored from a `Call` before the state that made the claim possible.
        unsafe { std::mem::transmute::<*mut (), Call>(call)(data, i as usize) };
        s.done.fetch_add(1, Ordering::Release);
    }
}

fn worker(s: &Shared) {
    let mut seen = 0u64;
    loop {
        let mut spins = 0u32;
        while s.state.load(Ordering::Acquire) >> 40 == seen {
            if s.stop.load(Ordering::Relaxed) {
                return;
            }
            spins += 1;
            if spins < SPINS {
                std::hint::spin_loop();
                continue;
            }
            let g = s.lock.lock().unwrap();
            s.sleeping.fetch_add(1, Ordering::SeqCst);
            let _g = s
                .wake
                .wait_while(g, |_| {
                    s.state.load(Ordering::SeqCst) >> 40 == seen && !s.stop.load(Ordering::SeqCst)
                })
                .unwrap();
            s.sleeping.fetch_sub(1, Ordering::SeqCst);
        }
        seen = s.state.load(Ordering::Acquire) >> 40;
        help(s);
    }
}

/// Mutable access to the disjoint elements of a slice from several tasks.
pub struct Slots<T> {
    ptr: *mut T,
    len: usize,
}
// SAFETY: a caller of `get`/`range` guarantees that no two tasks touch the same element.
unsafe impl<T: Send> Sync for Slots<T> {}

impl<T> Slots<T> {
    pub fn new(v: &mut [T]) -> Slots<T> {
        Slots {
            ptr: v.as_mut_ptr(),
            len: v.len(),
        }
    }
    /// # Safety
    /// No other live reference to element `i`, and the slice outlives the use.
    #[allow(clippy::mut_from_ref)]
    pub unsafe fn get(&self, i: usize) -> &mut T {
        assert!(i < self.len);
        unsafe { &mut *self.ptr.add(i) }
    }
    /// # Safety
    /// No other live reference into the range, and the slice outlives the use.
    #[allow(clippy::mut_from_ref)]
    pub unsafe fn range(&self, r: std::ops::Range<usize>) -> &mut [T] {
        assert!(r.start <= r.end && r.end <= self.len);
        unsafe { std::slice::from_raw_parts_mut(self.ptr.add(r.start), r.end - r.start) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runs_every_task_once_in_every_section() {
        let team = Team::new(8);
        for round in 0..20_000usize {
            let n = 1 + round % 37;
            let hits: Vec<AtomicUsize> = (0..n).map(|_| AtomicUsize::new(0)).collect();
            team.run(n, |i| {
                hits[i].fetch_add(1, Ordering::Relaxed);
            });
            assert!(hits.iter().all(|h| h.load(Ordering::Relaxed) == 1));
        }
    }
}
