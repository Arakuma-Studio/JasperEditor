//! Pictures that producers make: text and shapes (drawn on demand by a `jasper-raster` process), web layers (read from a
//! growing file), or bytes that came with the range. Stills of the project are fetched the same way. All of them are fetched
//! when a frame that shows them is announced, so the look-ahead of the feeder is also theirs; the last ones stay in memory
//! for the next job.
use crate::error::{Error, Result, code_of};
use crate::ff::FileSource;
use crate::pool::Later;
use crate::transport::{Bake, Baked, Scenes, Stored, StoredPicture};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{BufReader, Read, Write};
use std::os::unix::fs::FileExt;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError, Weak};
use std::thread::JoinHandle;

/// Bytes of unpacked pictures that may wait for the renderer.
const AHEAD: usize = 768 << 20;
/// Bytes of pictures kept after their last use.
const KEEP: usize = 256 << 20;
const THREADS: usize = 4;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Premultiplied RGBA8, top row first; counts against the look-ahead while it lives.
pub struct Pixels {
    data: Vec<u8>,
    budget: Option<Arc<Budget>>,
}

impl From<Vec<u8>> for Pixels {
    fn from(data: Vec<u8>) -> Self {
        Self { data, budget: None }
    }
}

impl std::ops::Deref for Pixels {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        &self.data
    }
}

impl Drop for Pixels {
    fn drop(&mut self) {
        if let Some(b) = &self.budget {
            lock(&b.state).used -= self.data.len();
            b.wake.notify_all();
        }
    }
}

/// How much may be unpacked ahead of the renderer.
#[derive(Default)]
pub struct Budget {
    state: Mutex<BudgetState>,
    wake: Condvar,
}
#[derive(Default)]
struct BudgetState {
    used: usize,
    /// The renderer waits for a picture: the limit no longer holds.
    hurry: bool,
}

impl Budget {
    fn buffer(self: &Arc<Self>, bytes: usize) -> Pixels {
        let mut s = lock(&self.state);
        while s.used >= AHEAD && !s.hurry {
            s = self.wake.wait(s).unwrap_or_else(PoisonError::into_inner);
        }
        s.used += bytes;
        drop(s);
        Pixels { data: vec![0; bytes], budget: Some(self.clone()) }
    }

    pub fn hurry(&self, on: bool) {
        lock(&self.state).hurry = on;
        self.wake.notify_all();
    }
}

/// How the text and shape rasteriser is started (SETUP).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RasterSetup {
    pub binary: PathBuf,
    #[serde(default = "threads")]
    pub threads: u32,
    /// The file of every font name in the scenes.
    #[serde(default)]
    pub fonts: HashMap<String, PathBuf>,
    /// A folder that keeps finished pictures by key.
    #[serde(default)]
    pub cache: Option<PathBuf>,
}
fn threads() -> u32 {
    THREADS as u32
}

type Promise = Arc<Later<Pixels>>;
type Pending = Arc<Mutex<HashMap<u64, (Promise, usize)>>>;

/// The `jasper-raster serve` process: u32 JSON length, u32 body length, JSON, body, both ways.
struct Raster {
    child: Child,
    input: Option<ChildStdin>,
    pending: Pending,
    reader: Option<JoinHandle<()>>,
    next: u64,
}

#[derive(Deserialize)]
struct Reply {
    #[serde(default)]
    id: Option<u64>,
    #[serde(default)]
    refused: Option<Refused>,
    #[serde(default)]
    done: bool,
    #[serde(default)]
    hello: Option<String>,
}
#[derive(Deserialize)]
struct Refused {
    code: String,
    detail: String,
}

fn raster_error(m: impl Into<String>) -> Error {
    let m = m.into();
    Error::new(code_of(&m, "E_RASTER"), m)
}

fn read_replies(mut out: BufReader<std::process::ChildStdout>, pending: &Pending) -> Result<()> {
    loop {
        let mut lengths = [0u8; 8];
        if out.read_exact(&mut lengths).is_err() {
            return Err(raster_error("the text rasteriser ended").retryable());
        }
        let n = |i: usize| u32::from_le_bytes([lengths[i], lengths[i + 1], lengths[i + 2], lengths[i + 3]]) as usize;
        if n(0) > 16 << 20 || n(4) > 1 << 30 {
            return Err(raster_error("the text rasteriser sent a malformed message"));
        }
        let mut head = vec![0; n(0)];
        out.read_exact(&mut head)?;
        let r: Reply = serde_json::from_slice(&head).map_err(|e| raster_error(format!("a reply of the text rasteriser: {e}")))?;
        let mut body = vec![0; n(4)];
        out.read_exact(&mut body)?;
        if r.hello.is_some() || r.done && r.refused.is_none() {
            continue;
        }
        let Some((slot, bytes)) = r.id.and_then(|id| lock(pending).remove(&id)) else { continue };
        slot.put(match r.refused {
            Some(f) => Err(raster_error(format!("a picture cannot be drawn ({}): {}", f.code, f.detail))),
            None if body.len() == bytes => Ok(Arc::new(body.into())),
            None => Err(raster_error("a drawn picture of another size")),
        });
    }
}

impl Raster {
    fn start(s: &RasterSetup) -> Result<Self> {
        let mut child = Command::new(&s.binary)
            .args(["serve", &s.threads.clamp(1, 32).to_string()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| raster_error(format!("cannot start {}: {e}", s.binary.display())))?;
        let (input, output) = (child.stdin.take(), child.stdout.take());
        let pending = Pending::default();
        let p = pending.clone();
        let output = output.ok_or_else(|| raster_error("no pipe"))?;
        let reader = std::thread::Builder::new().name("raster".into()).spawn(move || {
            if let Err(e) = read_replies(BufReader::with_capacity(1 << 20, output), &p) {
                lock(&p).drain().for_each(|(_, w)| w.0.put(Err(e.clone())));
            }
        })?;
        Ok(Self { child, input, pending, reader: Some(reader), next: 1 })
    }

    fn draw(&mut self, common: &str, b: &Bake, key: &str, scene: &RawValue, slot: &Promise) -> Result<()> {
        let id = self.next;
        self.next += 1;
        let key = serde_json::to_string(key).unwrap_or_default();
        let m = format!(
            "{{\"id\":{id},{},\"pictures\":[{{\"key\":{key},\"width\":{},\"height\":{},\"x\":{},\"y\":{},\"scale\":{},\"scene\":{}}}]}}",
            common,
            b.width,
            b.height,
            b.rect[0],
            b.rect[1],
            b.scale,
            scene.get()
        );
        lock(&self.pending).insert(id, (slot.clone(), b.width as usize * b.height as usize * 4));
        let mut head = [0; 8];
        head[..4].copy_from_slice(&(m.len() as u32).to_le_bytes());
        let input = self.input.as_mut().ok_or_else(|| raster_error("no pipe"))?;
        // One write call: the process reads a message at a time.
        let sent = input.write_all(&[&head, m.as_bytes()].concat()).and_then(|()| input.flush());
        // A process that ended is reported on every picture it owed, also when it ended just now.
        if sent.is_err() || self.reader.as_ref().is_none_or(JoinHandle::is_finished) {
            lock(&self.pending).remove(&id);
            return Err(raster_error("the text rasteriser ended").retryable());
        }
        Ok(())
    }
}

impl Drop for Raster {
    fn drop(&mut self) {
        drop(self.input.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(r) = self.reader.take() {
            let _ = r.join();
        }
    }
}

/// The pictures of one key that are stored in a file, or came with the range.
#[derive(Default)]
struct Kept {
    file: Option<(PathBuf, Arc<File>)>,
    stored: HashMap<u32, StoredPicture>,
    given: HashMap<u32, Promise>,
    scenes: Option<Scenes>,
    failed: Option<Error>,
    /// The index that stands for each group of equal stored pictures.
    first: HashMap<[u64; 7], u32>,
}

fn common(s: &RasterSetup) -> String {
    let mut common = format!("\"op\":\"draw\",\"fonts\":{}", serde_json::to_string(&s.fonts).unwrap_or_default());
    if let Some(c) = &s.cache {
        common += &format!(",\"cache\":{}", serde_json::to_string(c).unwrap_or_default());
    }
    common
}

type Task = Box<dyn FnOnce() + Send>;
#[derive(Default)]
struct Tasks {
    list: Mutex<(VecDeque<Task>, bool)>,
    wake: Condvar,
}

/// Names a picture for as long as the process runs.
type Name = (String, u32);

/// All pictures in main memory: baked ones and stills.
pub struct Shelf {
    raster: Option<RasterSetup>,
    /// The members every request to the rasteriser has.
    common: String,
    process: Option<Raster>,
    kept: HashMap<String, Kept>,
    /// Pictures somebody still holds.
    live: HashMap<Name, Weak<Later<Pixels>>>,
    /// The last ones used, and their bytes.
    recent: VecDeque<(Name, Promise, usize)>,
    recent_bytes: usize,
    pub budget: Arc<Budget>,
    tasks: Arc<Tasks>,
    workers: Vec<JoinHandle<()>>,
    made: u64,
}

impl Default for Shelf {
    fn default() -> Self {
        Self {
            raster: None,
            common: String::new(),
            process: None,
            kept: HashMap::new(),
            live: HashMap::new(),
            recent: VecDeque::new(),
            recent_bytes: 0,
            budget: Arc::default(),
            tasks: Arc::default(),
            workers: vec![],
            made: 0,
        }
    }
}

impl Shelf {
    /// Another job begins: the pictures and the rasteriser of the last one stay when they still fit.
    pub fn begin(&mut self, raster: Option<RasterSetup>) {
        if self.raster.as_ref().map(|r| (&r.binary, r.threads)) != raster.as_ref().map(|r| (&r.binary, r.threads)) {
            self.process = None;
        }
        self.common = raster.as_ref().map(common).unwrap_or_default();
        self.raster = raster;
        self.kept.clear();
        self.made = 0;
    }

    /// Pictures fetched for this job.
    pub fn made(&self) -> u64 {
        self.made
    }

    fn known(&mut self, name: &Name) -> Option<Promise> {
        let l = self.live.get(name).and_then(Weak::upgrade)?;
        // A failure is tried again.
        (!l.failed()).then_some(l)
    }

    fn remember(&mut self, name: Name, slot: &Promise, bytes: usize) {
        self.made += 1;
        self.live.insert(name.clone(), Arc::downgrade(slot));
        self.recent.push_back((name, slot.clone(), bytes));
        self.recent_bytes += bytes;
        while self.recent_bytes > KEEP {
            let Some((_, _, n)) = self.recent.pop_front() else { break };
            self.recent_bytes -= n;
        }
        if self.live.len() > 4096 {
            self.live.retain(|_, w| w.strong_count() > 0);
        }
    }

    /// A still of the project: straight RGBA.
    pub fn still(&mut self, f: &FileSource) -> Result<Promise> {
        let m = std::fs::metadata(&f.path).map_err(|e| Error::new("E_MEDIA_MISSING", format!("{}: {e}", f.path.display())))?;
        let name = (format!("{}|{:?}|{}|{}x{}", f.path.display(), m.modified().ok(), m.len(), f.size.0, f.size.1), 0);
        if let Some(p) = self.known(&name) {
            return Ok(p);
        }
        let (slot, bytes) = (Promise::default(), f.frame_bytes());
        let (s, f) = (slot.clone(), f.clone());
        self.task(Box::new(move || s.put(f.picture())))?;
        self.remember(name, &slot, bytes);
        Ok(slot)
    }

    /// A picture that came with the range.
    pub fn give(&mut self, bakes: &[Bake], b: Baked) {
        let later = Promise::default();
        later.put(Ok(Arc::new(b.rgba.into())));
        self.kept.entry(bakes[b.bake].key.clone()).or_default().given.entry(b.index).or_insert(later);
    }

    /// Where a producer has put pictures; more may follow for the same key.
    pub fn store(&mut self, s: Stored) -> Result<()> {
        let k = self.kept.entry(s.key).or_default();
        if let Some(e) = s.error {
            k.failed = Some(Error::new("E_BAKE", format!("{}: {}", e.code, e.message)));
            return Ok(());
        }
        if let Some(p) = s.path {
            if k.file.as_ref().is_none_or(|f| f.0 != p) {
                if k.file.is_some() {
                    return Err(Error::new("E_JOB_INVALID", "the pictures of one key lie in two files"));
                }
                let f = File::open(&p).map_err(|e| Error::new("E_BAKE", format!("{}: {e}", p.display())))?;
                k.file = Some((p, Arc::new(f)));
            }
        }
        for p in s.pictures {
            k.first.entry(p.name()).or_insert(p.index);
            k.stored.entry(p.index).or_insert(p);
        }
        Ok(())
    }

    /// What the rasteriser shall draw.
    pub fn scenes(&mut self, s: Scenes) {
        self.kept.entry(s.key.clone()).or_default().scenes.get_or_insert(s);
    }

    /// The picture `index` of a bake, and the index to remember it by (equal pictures share one).
    pub fn picture(&mut self, bakes: &[Bake], bake: usize, index: u32) -> Result<(u32, Promise)> {
        let b = bakes.get(bake).ok_or_else(|| Error::new("E_INTERNAL", "an unknown bake"))?;
        let mut index = index;
        if let Some(k) = self.kept.get(&b.key) {
            if let Some(e) = &k.failed {
                return Err(e.clone());
            }
            if let Some(g) = k.given.get(&index) {
                return Ok((index, g.clone()));
            }
            if let Some(p) = k.stored.get(&index) {
                index = k.first.get(&p.name()).copied().unwrap_or(index);
            }
        }
        let kept = self.kept.get(&b.key);
        let stored = kept.and_then(|k| Some((*k.stored.get(&index)?, k.file.as_ref()?.1.clone())));
        let scene = kept.filter(|_| stored.is_none()).and_then(|k| k.scenes.as_ref()).and_then(|s| {
            let i = *s.at.get(index as usize)?;
            Some((i as u32, s.pictures.get(i)?.clone()))
        });
        if let Some((i, _)) = &scene {
            index = *i;
        }
        // Drawn pictures have names of their own, shared by bakes that show the same.
        let name = scene.as_ref().map_or_else(|| (b.key.clone(), index), |s| (s.1.key.clone(), u32::MAX));
        if let Some(l) = self.known(&name) {
            return Ok((index, l));
        }
        let slot = Promise::default();
        if let Some((p, file)) = stored {
            if p.x.checked_add(p.width).is_none_or(|r| r > b.width) || p.y.checked_add(p.height).is_none_or(|r| r > b.height) {
                return Err(Error::new("E_BAKE", format!("picture {index} of {} is larger than asked", b.key)));
            }
            let (size, budget, s) = ((b.width, b.height), self.budget.clone(), slot.clone());
            self.task(Box::new(move || s.put(unpack(&file, &p, size, &budget).map(Arc::new))))?;
        } else if let (Some((_, s)), Some(setup)) = (&scene, &self.raster) {
            if self.process.is_none() {
                self.process = Some(Raster::start(setup)?);
            }
            if let Some(r) = &mut self.process {
                if let Err(e) = r.draw(&self.common, b, &s.key, &s.scene, &slot) {
                    self.process = None;
                    return Err(e);
                }
            }
        } else {
            return Err(Error::new("E_BAKE_MISSING", format!("picture {index} of {} never arrived", b.key)));
        }
        self.remember(name, &slot, b.width as usize * b.height as usize * 4);
        Ok((index, slot))
    }

    fn task(&mut self, t: Task) -> Result<()> {
        lock(&self.tasks.list).0.push_back(t);
        self.tasks.wake.notify_one();
        if self.workers.len() < THREADS {
            let tasks = self.tasks.clone();
            self.workers.push(std::thread::Builder::new().name("unpack".into()).spawn(move || {
                loop {
                    let mut l = lock(&tasks.list);
                    let t = loop {
                        if l.1 {
                            return;
                        }
                        match l.0.pop_front() {
                            Some(t) => break t,
                            None => l = tasks.wake.wait(l).unwrap_or_else(PoisonError::into_inner),
                        }
                    };
                    drop(l);
                    t();
                }
            })?);
        }
        Ok(())
    }
}

impl Drop for Shelf {
    fn drop(&mut self) {
        // Everything announced was taken by the renderer, or the render has failed: nobody waits any more.
        lock(&self.tasks.list).1 = true;
        self.tasks.wake.notify_all();
        self.budget.hurry(true);
        self.workers.drain(..).for_each(|w| {
            let _ = w.join();
        });
    }
}

fn unpack(file: &File, p: &StoredPicture, size: (u32, u32), budget: &Arc<Budget>) -> Result<Pixels> {
    let broken = |m: String| Error::new("E_BAKE", format!("stored picture {}: {m}", p.index));
    let row = p.width as usize * 4;
    let bytes = row * p.height as usize;
    let mut out = budget.buffer(size.0 as usize * size.1 as usize * 4);
    if bytes == 0 {
        return Ok(out);
    }
    if p.size as usize > bytes + 4096 {
        return Err(broken("more bytes than pixels".into()));
    }
    let mut stored = vec![0; p.size as usize];
    file.read_exact_at(&mut stored, p.offset).map_err(|e| broken(e.to_string()))?;
    let whole = (p.x, p.y, p.width, p.height) == (0, 0, size.0, size.1);
    let mut small = vec![0; if whole || p.codec == 0 { 0 } else { bytes }];
    if p.codec == 1 {
        let to: &mut [u8] = if whole { &mut out.data } else { &mut small };
        let n = zstd::bulk::decompress_to_buffer(&stored, to).map_err(|e| broken(e.to_string()))?;
        if n != bytes {
            return Err(broken(format!("{n} bytes instead of {bytes}")));
        }
        if whole {
            return Ok(out);
        }
    } else if stored.len() != bytes {
        return Err(broken(format!("{} bytes instead of {bytes}", stored.len())));
    }
    let from = if p.codec == 1 { &small } else { &stored };
    let pitch = size.0 as usize * 4;
    let start = p.y as usize * pitch + p.x as usize * 4;
    for (r, line) in from.chunks_exact(row).enumerate() {
        out.data[start + r * pitch..][..row].copy_from_slice(line);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_pictures() {
        let path = std::env::temp_dir().join(format!("jasper-render-store-{}", std::process::id()));
        let raw: Vec<u8> = (1..=8).collect();
        let packed = zstd::bulk::compress(&[7u8; 4 * 6], 1).unwrap();
        std::fs::write(&path, [&raw[..], &packed].concat()).unwrap();
        let bakes: Vec<Bake> = serde_json::from_value(serde_json::json!([{ "key": "k", "width": 3, "height": 2, "rect": [0, 0, 3, 2], "scale": 1 }])).unwrap();
        let store = |pictures: serde_json::Value| serde_json::from_value(serde_json::json!({ "key": "k", "path": path, "pictures": pictures })).unwrap();
        let p = |index: u32, codec: u8, offset: usize, size: usize, r: [u32; 4]| serde_json::json!({ "index": index, "codec": codec, "offset": offset, "size": size, "x": r[0], "y": r[1], "width": r[2], "height": r[3] });
        let mut s = Shelf::default();
        s.store(store(serde_json::json!([p(0, 0, 0, 8, [1, 1, 2, 1]), p(1, 1, 8, packed.len(), [0, 0, 3, 2]), p(2, 1, 8, packed.len(), [0, 0, 3, 2])]))).unwrap();
        s.store(store(serde_json::json!([p(3, 0, 0, 0, [0, 0, 0, 0]), p(4, 0, 0, 8, [2, 1, 2, 1]), p(5, 0, 0, 4, [1, 1, 2, 1]), p(6, 1, 0, 8, [0, 0, 3, 2])]))).unwrap();
        let mut get = |i| s.picture(&bakes, 0, i).and_then(|(i, l)| Ok((i, l.wait()?.to_vec())));
        assert_eq!(get(0).unwrap(), (0, [&[0; 16][..], &raw].concat()));
        assert_eq!(get(2).unwrap(), (1, vec![7; 24]), "equal pictures share the first index");
        assert_eq!(get(3).unwrap().1, vec![0; 24]);
        for (bad, code) in [(4, "E_BAKE"), (5, "E_BAKE"), (6, "E_BAKE"), (9, "E_BAKE_MISSING")] {
            assert_eq!(get(bad).unwrap_err().code, code, "picture {bad}");
        }
        std::fs::remove_file(path).unwrap();
    }
}
