use crate::{scene::DrawScene, Refusal};
use skia_safe::Canvas;
pub fn draw(_c: &Canvas, _g: &DrawScene) -> Result<(), Refusal> { Err(Refusal::new("unsupported-shape", "shapes are not drawn natively yet")) }
pub fn ink(_g: &DrawScene) -> Result<Option<skia_safe::Rect>, Refusal> { Ok(None) }
