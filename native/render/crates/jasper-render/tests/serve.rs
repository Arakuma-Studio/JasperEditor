//! The long-lived process on Mesa: jobs mixed on one pipe, stopping one, and going on after a bad one.
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::process::{Command, Stdio};

const SCENE: &[u8] = include_bytes!("scene.bin");

fn message(job: u32, kind: u32, data: &[u8]) -> Vec<u8> {
    let mut v = [job, kind, data.len() as u32].map(u32::to_le_bytes).concat();
    v.extend_from_slice(data);
    v.resize(v.len().next_multiple_of(4), 0);
    v
}

/// The chunks of the scene as messages of a job.
fn scene(job: u32) -> Vec<Vec<u8>> {
    let (mut at, mut out) = (0, vec![]);
    while at < SCENE.len() {
        let w = |i: usize| u32::from_le_bytes(SCENE[at + i..at + i + 4].try_into().unwrap());
        let n = w(4) as usize;
        out.push(message(job, w(0), &SCENE[at + 8..at + 8 + n]));
        at += 8 + n.next_multiple_of(4);
    }
    out
}

struct Reply {
    job: u32,
    kind: u32,
    data: Vec<u8>,
}
impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.data).unwrap()
    }
}

#[test]
fn jobs_mixed_on_one_pipe() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_jasper-render")).args(["serve", "--device", "software"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let mut next = || {
        let mut h = [0u8; 12];
        output.read_exact(&mut h).unwrap();
        let w = |i: usize| u32::from_le_bytes(h[i..i + 4].try_into().unwrap());
        let mut data = vec![0; (w(8) as usize).next_multiple_of(4)];
        output.read_exact(&mut data).unwrap();
        data.truncate(w(8) as usize);
        Reply { job: w(0), kind: w(4), data }
    };
    // The end of a job, and the pictures before it.
    let mut until = |job: u32| {
        let mut pictures = vec![];
        loop {
            let r = next();
            match r.kind {
                67 if r.job == job => pictures.push(r.data),
                68 | 69 if r.job == job => return (r.kind, r.json(), pictures),
                _ => {}
            }
        }
    };
    let dir = std::env::temp_dir().join(format!("jasper-render-serve-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let raw = |name: &str| json!({ "output": dir.join(name), "fallbackEncoder": ["-c:v", "rawvideo", "-f", "rawvideo"] }).to_string();
    let stills = json!({ "stills": true, "picture": "rgba" }).to_string();

    // A range that is never completed holds the range thread; stills go on beside it.
    let (a, b) = (scene(1), scene(2));
    input.write_all(&message(1, 16, raw("a.yuv").as_bytes())).unwrap();
    a[..a.len() - 3].iter().for_each(|m| input.write_all(m).unwrap());
    input.write_all(&message(2, 16, stills.as_bytes())).unwrap();
    b[..b.len() - 1].iter().zip(&b[1..]).for_each(|(m, _)| input.write_all(m).unwrap());
    input.write_all(&b[b.len() - 1]).unwrap();
    let (kind, r, _) = until(2);
    assert_eq!((kind, &r["code"]), (69, &json!("E_JOB_INVALID")), "the scene repeats a frame, which single pictures cannot: {r}");
    input.write_all(&message(1, 32, &[])).unwrap();
    let (kind, r, _) = until(1);
    assert_eq!((kind, &r["code"]), (69, &json!("E_CANCELLED")), "{r}");
    assert!(std::fs::read_dir(&dir).unwrap().next().is_none(), "a stopped job leaves no file");

    // Both threads go on. The same job twice gives the same bytes.
    for (id, name) in [(3, "b.yuv"), (4, "c.yuv")] {
        input.write_all(&message(id, 16, raw(name).as_bytes())).unwrap();
        scene(id).iter().for_each(|m| input.write_all(m).unwrap());
        let (kind, r, _) = until(id);
        assert_eq!((kind, &r["frames"]), (68, &json!(10)), "{r}");
    }
    assert_eq!(std::fs::read(dir.join("b.yuv")).unwrap(), std::fs::read(dir.join("c.yuv")).unwrap());
    // A file per stretch between cuts, and a host that stops in front of the last frames.
    let cut = json!({ "output": dir.join("cut"), "cuts": [3, 7], "extension": "yuv", "ffmpeg": ["-c:v", "rawvideo", "-f", "rawvideo"] }).to_string();
    std::fs::create_dir(dir.join("cut")).unwrap();
    input.write_all(&message(6, 16, cut.as_bytes())).unwrap();
    let is_frame = |m: &&Vec<u8>| m[4..8] == 4u32.to_le_bytes();
    let last = scene(6).iter().rposition(|m| is_frame(&m)).unwrap();
    scene(6)[..last].iter().for_each(|m| input.write_all(m).unwrap());
    input.write_all(&message(6, 5, &9u32.to_le_bytes())).unwrap();
    let (kind, r, _) = until(6);
    assert_eq!((kind, &r["frames"]), (68, &json!(9)), "{r}");
    let one = std::fs::metadata(dir.join("cut/c000000.yuv")).unwrap().len();
    let sizes = ["c000003.yuv", "c000007.yuv"].map(|f| std::fs::metadata(dir.join("cut").join(f)).unwrap().len());
    assert_eq!(sizes.map(|s| s * 3 / one), [4, 2]);
    // Only the first frames of the scene, as pictures.
    input.write_all(&message(5, 16, stills.as_bytes())).unwrap();
    let few: Vec<_> = scene(5);
    let frames: Vec<_> = few.iter().filter(|m| m[4..8] == 4u32.to_le_bytes()).collect();
    few.iter().take_while(|m| m[4..8] != 4u32.to_le_bytes()).chain([frames[0]]).for_each(|m| input.write_all(m).unwrap());
    input.write_all(&message(5, 5, &1u32.to_le_bytes())).unwrap();
    let (kind, r, pictures) = until(5);
    assert_eq!((kind, pictures.len()), (68, 1), "{r}");
    assert_eq!(pictures[0].len(), 16 + 64 * 64 * 4);
    // A full disk is named, whoever writes.
    #[cfg(target_os = "linux")]
    {
        let raw = json!({ "output": dir.join("full.yuv"), "ffmpeg": ["-c:v", "rawvideo", "-f", "rawvideo"] }).to_string();
        std::os::unix::fs::symlink("/dev/full", dir.join("full.yuv.part")).unwrap();
        input.write_all(&message(7, 16, raw.as_bytes())).unwrap();
        scene(7).iter().for_each(|m| input.write_all(m).unwrap());
        let (kind, r, _) = until(7);
        assert_eq!((kind, &r["code"], &r["retryable"]), (69, &json!("E_DISK_FULL"), &json!(false)), "{r}");
    }
    drop(input);
    assert!(child.wait().unwrap().success());
    std::fs::remove_dir_all(&dir).unwrap();
}
