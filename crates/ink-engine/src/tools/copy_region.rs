//! Copies part of one layer's own pixels onto a raster layer, moved by whole pixels.

use crate::document::{Document, LayerType};
use crate::memory::ScratchBackend;
use crate::selection::SelectionFillResult;
use crate::tiles::{RectI32, TileData, TileKind, TILE_SIZE, TILE_SIZE_I32};
use std::sync::Arc;

/// `selected_only` keeps to `doc.selection` (in the source's pixels); without it the whole layer is
/// copied, including art the layer keeps outside the canvas. `replace` takes the source exactly,
/// transparency included; otherwise it is painted on top.
pub fn copy_region(
    doc: &mut Document,
    source_id: &str,
    target_id: &str,
    offset: (i32, i32),
    replace: bool,
    selected_only: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<SelectionFillResult, String> {
    let nothing = SelectionFillResult { modified: false, dirty_rect: RectI32::empty() };
    let missing = |id: &str| format!("Layer not found: {id}");
    let source = doc.layer(source_id).ok_or_else(|| missing(source_id))?;
    if !source.meta.layer_type.has_tiles() {
        return Err(format!("\"{}\" has no pixels to copy.", source.meta.name));
    }
    // Shares the tiles, so a copy within one layer reads what was there before the first write.
    let source = source.grid.clone_cow();
    let target = &doc.layer(target_id).ok_or_else(|| missing(target_id))?.meta;
    if target.layer_type != LayerType::Raster || target.locked || target.alpha_locked == Some(true) {
        return Err(format!("\"{}\" cannot be painted.", target.name));
    }
    let threshold = target.mono_threshold.unwrap_or(128);

    let canvas = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    let selection = match (&doc.selection, selected_only) {
        (_, false) => None,
        (Some(selection), true) => Some(selection.clone_without_floating()),
        (None, true) => return Ok(nothing),
    };
    let area = match &selection {
        Some(selection) => selection.bounds.intersect(canvas),
        None => canvas.union(source.tile_bounds().unwrap_or_else(RectI32::empty)),
    };
    // Any offset is allowed, so the shift is worked out wider than the coordinates.
    let (dx, dy) = (i64::from(offset.0), i64::from(offset.1));
    let shifted = |start: i32, length: u32, by: i64, limit: u32| {
        let from = (i64::from(start) + by).max(0);
        let to = (i64::from(start) + i64::from(length) + by).min(i64::from(limit));
        (to > from).then(|| (from as i32, (to - from) as u32))
    };
    let (Some((x, width)), Some((y, height))) =
        (shifted(area.x, area.width, dx, canvas.width), shifted(area.y, area.height, dy, canvas.height))
    else {
        return Ok(nothing);
    };
    let landing = RectI32::new(x, y, width, height);

    let node = doc.layer_mut(target_id).ok_or_else(|| missing(target_id))?;
    let before = node.grid.snapshot_all_cow(TileKind::Raster);
    let mut dirty = RectI32::empty();
    for coord in node.grid.tile_coords_for_rect(landing) {
        let at = RectI32::new(coord.tx * TILE_SIZE_I32, coord.ty * TILE_SIZE_I32, TILE_SIZE as u32, TILE_SIZE as u32)
            .intersect(landing);
        let from = RectI32::new((i64::from(at.x) - dx) as i32, (i64::from(at.y) - dy) as i32, at.width, at.height);
        let coverage = selection.as_ref().map(|selection| selection.read_rect(from));
        if coverage.as_ref().is_some_and(|c| c.iter().all(|&m| m == 0)) {
            continue;
        }
        let pixels = source.read_rgba8_rect(from, false, scratch)?;
        // Painting nothing on top changes nothing.
        if !replace && pixels.as_chunks::<4>().0.iter().all(|px| px[3] == 0) {
            continue;
        }
        let mut out = node.grid.read_rgba8_rect(at, false, scratch)?;
        let row = at.width as usize;
        let mut changed = RectI32::empty();
        for (i, (dst, src)) in out.as_chunks_mut::<4>().0.iter_mut().zip(pixels.as_chunks::<4>().0).enumerate() {
            let (column, line) = ((i % row) as i32, (i / row) as i32);
            let m = match &coverage {
                Some(coverage) => coverage[i],
                // The whole layer is the canvas plus whatever art it keeps outside it.
                None => {
                    let (sx, sy) = (from.x + column, from.y + line);
                    let inside = sx >= 0 && sy >= 0 && sx < canvas.right() && sy < canvas.bottom();
                    if inside || src[3] > 0 { 255 } else { 0 }
                }
            };
            let new = blend(*dst, *src, m, replace);
            if new != *dst {
                *dst = new;
                changed = changed.union(RectI32::new(at.x + column, at.y + line, 1, 1));
            }
        }
        if changed.is_empty() {
            continue;
        }
        let old = node.grid.tiles.get(&coord).cloned();
        node.grid.write_rgba8_rect(&out, at, threshold, scratch)?;
        // A 1-bit or grey layer may be unable to hold the difference: then nothing was edited.
        let view = |tile: Option<&Arc<TileData>>| tile.map(|t| t.to_rgba8(scratch, false)).transpose();
        if view(old.as_ref())? == view(node.grid.tiles.get(&coord))? {
            match old {
                Some(tile) => node.grid.tiles.insert(coord, tile),
                None => node.grid.tiles.remove(&coord),
            };
        } else {
            dirty = dirty.union(changed);
        }
    }

    let deltas = node.grid.diff_from_full_snapshot(target_id, TileKind::Raster, &before);
    if deltas.is_empty() {
        return Ok(nothing);
    }
    doc.record_stroke_deltas(target_id, "paste", "Agent: copy area", deltas, None, None);
    Ok(SelectionFillResult { modified: true, dirty_rect: dirty })
}

/// Straight-alpha pixels. Painting on top, `coverage` thins the source; replacing, it is how far the
/// target moves to the source, mixed premultiplied so that no edge darkens.
fn blend(dst: [u8; 4], src: [u8; 4], coverage: u8, replace: bool) -> [u8; 4] {
    if coverage == 0 {
        return dst;
    }
    if replace && coverage == 255 {
        return src;
    }
    let m = u32::from(coverage);
    let (sa, da) = (u32::from(src[3]), u32::from(dst[3]));
    // Each side's weight in the colour; together they are the new alpha times 255.
    let (ws, wd) = if replace {
        (sa * m, da * (255 - m))
    } else {
        let sa = (sa * m + 127) / 255;
        if sa == 0 {
            return dst;
        }
        (sa * 255, da * (255 - sa))
    };
    let total = ws + wd;
    let alpha = ((total + 127) / 255) as u8;
    if alpha == 0 {
        return [0; 4];
    }
    let mix = |c: usize| ((u32::from(src[c]) * ws + u32::from(dst[c]) * wd + total / 2) / total) as u8;
    [mix(0), mix(1), mix(2), alpha]
}

#[cfg(test)]
#[path = "copy_region_tests.rs"]
mod tests;
