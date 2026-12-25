//! Paper grain for strokes painted on the CPU, matching `PAPER_GRAIN_WGSL` for the built-in
//! surfaces: canvas-locked height sampling and the paper texture modes.

use crate::brush::procedural_tips::cached_builtin_paper_mip_pyramid_r8;
use crate::brush::{CspPaperTextureMode, NativeBrushConfig};
use std::sync::Arc;

pub struct CpuGrain {
    mips: Arc<Vec<(u32, u32, Vec<u8>)>>,
    level: usize,
    /// Texture coordinates per document pixel, rotated.
    step: [f32; 2],
    offset: [f32; 2],
    gain: f32,
    bias: f32,
    invert: bool,
    mode: CspPaperTextureMode,
    emphasize_density: bool,
}

fn smoothstep(e0: f32, e1: f32, x: f32) -> f32 {
    let t = ((x - e0) / (e1 - e0).max(1e-6)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

fn mix(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

impl CpuGrain {
    /// `None` when the brush has no grain or uses an imported paper, which only the GPU holds.
    pub fn for_brush(brush: &NativeBrushConfig) -> Option<Self> {
        if brush.effective_grain_strength() <= 0.001 || brush.paper_texture_key.is_some() {
            return None;
        }
        let mips = cached_builtin_paper_mip_pyramid_r8(brush.surface_texture_id.as_deref()?)?;
        let size = mips.first()?.0 as f32;
        let scale = brush.paper_texture_scale.clamp(0.05, 20.0);
        // Built-in papers are drawn at twice the document resolution.
        let texels_per_px = if size >= 768.0 { 2.0 } else { 1.0 };
        let per_px = texels_per_px / (size * scale);
        let (sin, cos) = brush.paper_texture_rotate.to_radians().sin_cos();
        let lod = (texels_per_px / scale).max(0.25).log2().max(0.0);
        let contrast = (brush.paper_texture_contrast * 0.01).clamp(-0.95, 0.99);
        let gain = (1.0 + contrast) / (1.0 - contrast * 0.85).max(0.05);
        let brightness = (brush.paper_texture_brightness * 0.01).clamp(-1.0, 1.0);
        Some(Self {
            level: (lod.round() as usize).min(mips.len() - 1),
            step: [cos * per_px, sin * per_px],
            offset: [
                brush.paper_texture_offset_x / (size / texels_per_px),
                brush.paper_texture_offset_y / (size / texels_per_px),
            ],
            gain,
            bias: 0.5 - 0.5 * gain + brightness * 0.5,
            invert: brush.paper_texture_invert,
            mode: brush.paper_texture_mode,
            emphasize_density: brush.emphasize_density,
            mips,
        })
    }

    /// Paper height at a document position: 0 is a deep valley, 1 a high peak.
    fn height(&self, x: f32, y: f32) -> f32 {
        let (w, h, data) = &self.mips[self.level];
        let (w, h) = (*w as i32, *h as i32);
        let u = (x * self.step[0] - y * self.step[1] + self.offset[0]) * w as f32 - 0.5;
        let v = (x * self.step[1] + y * self.step[0] + self.offset[1]) * h as f32 - 0.5;
        let (x0, y0) = (u.floor(), v.floor());
        let (fx, fy) = (u - x0, v - y0);
        let at = |dx: i32, dy: i32| {
            let tx = (x0 as i32 + dx).rem_euclid(w) as usize;
            let ty = (y0 as i32 + dy).rem_euclid(h) as usize;
            f32::from(data[ty * w as usize + tx])
        };
        let top = mix(at(0, 0), at(1, 0), fx);
        let bottom = mix(at(0, 1), at(1, 1), fx);
        let raw = mix(top, bottom, fy) / 255.0;
        let shaped = (raw * self.gain + self.bias).clamp(0.0, 1.0);
        if self.invert {
            1.0 - shaped
        } else {
            shaped
        }
    }

    /// The part of dab alpha `a` that the paper takes at this document position.
    pub fn apply(&self, a: f32, strength: f32, pressure: f32, x: f32, y: f32) -> f32 {
        if strength <= 0.001 || a <= 0.0005 {
            return a;
        }
        let h = self.height(x, y);
        let s = strength.clamp(0.0, 1.0);
        let p = pressure.clamp(0.0, 1.0);
        let eff = if self.emphasize_density {
            (s * (1.26 - p.powf(0.85) * 0.68)).clamp(s * 0.28, 1.0)
        } else {
            s
        };
        let out = match self.mode {
            CspPaperTextureMode::Subtract => a - (1.0 - h) * eff,
            CspPaperTextureMode::Multiply => a * mix(1.0, h, eff),
            CspPaperTextureMode::Compare => {
                let threshold = (1.0 - h) * eff;
                let soft = 0.08 + (1.0 - eff) * 0.12;
                a * smoothstep(threshold - soft, threshold + soft, a)
            }
            CspPaperTextureMode::Overlay => {
                let over = if a < 0.5 {
                    2.0 * a * h
                } else {
                    1.0 - 2.0 * (1.0 - a) * (1.0 - h)
                };
                mix(a, over, eff)
            }
            CspPaperTextureMode::Outline => {
                let edge = (1.0 - (a * 2.0 - 1.0).abs()).clamp(0.0, 1.0);
                a * mix(1.0, h, eff * (0.35 + 0.65 * edge))
            }
            CspPaperTextureMode::Normal => mix(a, a * h, eff * 0.85),
            CspPaperTextureMode::ColorBurn => {
                let burned = if h > 0.02 {
                    1.0 - ((1.0 - a) / h).min(1.0)
                } else {
                    0.0
                };
                mix(a, burned, eff)
            }
            CspPaperTextureMode::LinearBurn => mix(a, (a + h - 1.0).clamp(0.0, 1.0), eff),
            CspPaperTextureMode::Height => {
                let reach = if self.emphasize_density {
                    p.powf(0.9) * 0.78 + a * 0.22
                } else {
                    a * 0.88 + 0.08
                }
                .clamp(0.0, 1.0);
                let cutoff = mix(0.88, 0.08, reach) * (0.28 + 0.72 * s);
                let band = 0.065 + (1.0 - s) * 0.075;
                let tooth = smoothstep(cutoff - band, cutoff + band, h);
                let relief = mix(1.0, 0.74 + 0.38 * h, s * (0.85 - 0.38 * reach));
                a * mix(1.0, tooth * relief, smoothstep(0.0, 0.2, s))
            }
        };
        out.clamp(0.0, 1.0)
    }
}
