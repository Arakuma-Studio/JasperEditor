//! Decides, before anything is drawn, which passes of a frame run, which results are taken from the frame before and
//! which are kept for the next one. Pure: it looks at one frame and the next, and always gives the same answer.
use crate::transport::{Frame, Ref};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    /// Nothing needs it.
    Skip,
    /// Kept from an earlier frame, by key.
    Held,
    /// The same picture as this earlier pass of the frame.
    Same(usize),
    Draw,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Plan {
    pub acts: Vec<Act>,
    /// The last pass that reads each result (`usize::MAX`: until the end of the frame).
    pub last: Vec<usize>,
    /// Results to keep for the next frame.
    pub keep: Vec<bool>,
    /// Source uses that some drawn pass, or the output, reads.
    pub sources: Vec<bool>,
}

/// Follows the frame back from its output; `held` are keys that need no drawing.
fn trace(f: &Frame, held: impl Fn(u64) -> bool) -> (Vec<Act>, Vec<bool>) {
    let n = f.passes.len();
    let (mut need, mut acts, mut sources) = (vec![false; n], vec![Act::Skip; n], vec![false; f.sources.len()]);
    let mut first: HashMap<u64, usize> = HashMap::with_capacity(n);
    for (i, p) in f.passes.iter().enumerate() {
        first.entry(p.key).or_insert(i);
    }
    let mut mark = |r: Ref, need: &mut Vec<bool>| match r {
        Ref::Pass(p) => need[p] = true,
        Ref::Source(s) => sources[s] = true,
        Ref::Empty => {}
    };
    mark(f.output, &mut need);
    for i in (0..n).rev() {
        if !need[i] {
            continue;
        }
        let p = &f.passes[i];
        if first[&p.key] != i {
            acts[i] = Act::Same(first[&p.key]);
            need[first[&p.key]] = true;
        } else if held(p.key) {
            acts[i] = Act::Held;
        } else {
            acts[i] = Act::Draw;
            p.inputs.iter().chain([&p.base]).for_each(|r| mark(*r, &mut need));
        }
    }
    (acts, sources)
}

/// Plans the frames of a range one after another.
#[derive(Default)]
pub struct Planner {
    held: HashSet<u64>,
}

impl Planner {
    /// Plans `f`, knowing the next frame that is not a repetition.
    pub fn plan(&mut self, f: &Frame, next: Option<&Frame>) -> Plan {
        let (acts, sources) = trace(f, |k| self.held.contains(&k));
        let ready: HashSet<u64> = f.passes.iter().zip(&acts).filter(|(_, a)| matches!(a, Act::Draw | Act::Held)).map(|(p, _)| p.key).collect();
        self.held.clear();
        if let Some(next) = next {
            let (a, _) = trace(next, |k| ready.contains(&k));
            self.held.extend(next.passes.iter().zip(&a).filter(|(_, a)| **a == Act::Held).map(|(p, _)| p.key));
        }
        let mut last = vec![0; acts.len()];
        let real = |i: usize| if let Act::Same(j) = acts[i] { j } else { i };
        for (i, p) in f.passes.iter().enumerate() {
            if acts[i] == Act::Draw {
                for r in p.inputs.iter().chain([&p.base]) {
                    if let Ref::Pass(j) = *r {
                        last[real(j)] = i;
                    }
                }
            }
        }
        if let Ref::Pass(o) = f.output {
            last[real(o)] = usize::MAX;
        }
        let keep = f.passes.iter().zip(&acts).map(|(p, a)| matches!(a, Act::Draw | Act::Held) && self.held.contains(&p.key)).collect();
        Plan { acts, last, keep, sources }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::{Pass, Use};

    fn pass(key: u64, inputs: &[Ref]) -> Pass {
        Pass { shape: 0, width: 1, height: 1, region: [0, 0, 1, 1], base: Ref::Empty, draw: (3, 1), key, inputs: inputs.to_vec(), values: vec![], draws: vec![] }
    }
    fn frame(passes: Vec<Pass>, output: usize) -> Frame {
        Frame { frame: 0, same: false, sources: vec![Use { source: 0, at: false, index: 0, time: 0 }; 2], passes, output: Ref::Pass(output) }
    }

    /// A still layer (1 -> 2) under something that moves (3), and a pass nobody reads (9).
    fn sample(moving: u64) -> Frame {
        frame(vec![pass(1, &[Ref::Source(0)]), pass(2, &[Ref::Pass(0)]), pass(9, &[Ref::Source(1)]), pass(moving, &[Ref::Pass(1)])], 3)
    }

    #[test]
    fn a_still_layer_is_drawn_once_and_only_its_last_result_is_kept() {
        let mut p = Planner::default();
        let (a, b) = (sample(3), sample(4));
        let first = p.plan(&a, Some(&b));
        assert_eq!(first.acts, [Act::Draw, Act::Draw, Act::Skip, Act::Draw]);
        assert_eq!((first.keep, first.last, first.sources), (vec![false, true, false, false], vec![1, 3, 0, usize::MAX], vec![true, false]));
        let second = p.plan(&b, None);
        assert_eq!(second.acts, [Act::Skip, Act::Held, Act::Skip, Act::Draw]);
        assert_eq!((second.keep, second.sources), (vec![false; 4], vec![false, false]));
    }

    #[test]
    fn equal_keys_in_one_frame_are_drawn_once() {
        let f = frame(vec![pass(1, &[]), pass(1, &[]), pass(2, &[Ref::Pass(0), Ref::Pass(1)])], 2);
        let p = Planner::default().plan(&f, None);
        assert_eq!((p.acts, p.last), (vec![Act::Draw, Act::Same(0), Act::Draw], vec![2, 0, usize::MAX]));
    }
}
