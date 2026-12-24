use crate::{picture::Picture, scene::SvgScene, Refusal};
use skia_safe::Canvas;
pub fn draw(_c: &Canvas, _g: &SvgScene, _p: &Picture) -> Result<(), Refusal> { Err(Refusal::new("unsupported-vector", "vector files are not drawn natively yet")) }
