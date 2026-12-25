use super::copy_region;
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta, LayerType};
use crate::selection::{SelectionCombineMode, SelectionFillResult, SparseSelectionMask};
use crate::tiles::{RectI32, TileFormat};

const SRC: &str = "src";
const DST: &str = "dst";
const RED: [u8; 4] = [255, 0, 0, 255];
const BLUE: [u8; 4] = [0, 0, 255, 255];
const NONE: [u8; 4] = [0, 0, 0, 0];

fn doc_sized(w: u32, h: u32) -> Document {
    let dims = CanvasDimensions { width: w, height: h, dpi: 300 };
    let mut doc = Document::new_blank("doc", "doc", dims, CanvasColorMode::Color, "transparent", 60.0, 50);
    doc.add_layer(LayerNodeMeta::new_raster(SRC, "Source"), Some(0), true, false);
    doc.add_layer(LayerNodeMeta::new_raster(DST, "Target"), Some(0), true, false);
    doc
}

fn rect(x: i32, y: i32, width: u32, height: u32) -> RectI32 {
    RectI32::new(x, y, width, height)
}

fn write(doc: &mut Document, id: &str, area: RectI32, rgba: &[u8]) {
    doc.layer_mut(id).unwrap().grid.write_rgba8_rect(rgba, area, 128, None).unwrap();
}

fn paint(doc: &mut Document, id: &str, area: RectI32, px: [u8; 4]) {
    let rgba = px.repeat((area.width * area.height) as usize);
    write(doc, id, area, &rgba);
}

fn px(doc: &Document, id: &str, x: i32, y: i32) -> [u8; 4] {
    doc.layer(id).unwrap().grid.get_pixel_rgba8(x, y, None)
}

fn read(doc: &Document, id: &str, area: RectI32) -> Vec<u8> {
    doc.layer(id).unwrap().grid.read_rgba8_rect(area, false, None).unwrap()
}

/// Selects `area` with one coverage value everywhere.
fn select(doc: &mut Document, area: RectI32, coverage: u8) {
    let mut mask = SparseSelectionMask::new_empty(doc.dimensions.width, doc.dimensions.height);
    mask.combine_rect(area, &vec![coverage; (area.width * area.height) as usize], SelectionCombineMode::Replace);
    doc.selection = Some(mask);
}

fn copy(doc: &mut Document, offset: (i32, i32), replace: bool) -> SelectionFillResult {
    let selected = doc.selection.is_some();
    copy_region(doc, SRC, DST, offset, replace, selected, None).unwrap()
}

fn steps(doc: &Document) -> usize {
    doc.history.entries().iter().filter(|e| e.meta.action_type != "initial").count()
}

/// Every pixel different from its neighbours, so a shifted copy cannot pass by accident.
fn pattern(area: RectI32) -> Vec<u8> {
    let mut rgba = Vec::new();
    for y in 0..area.height {
        for x in 0..area.width {
            rgba.extend([(x % 251) as u8, (y % 241) as u8, ((x + y) % 7 * 30) as u8, 255]);
        }
    }
    rgba
}

#[test]
fn copies_across_tile_borders_with_odd_offsets() {
    let mut doc = doc_sized(600, 600);
    let area = rect(200, 200, 113, 97);
    write(&mut doc, SRC, area, &pattern(area));
    select(&mut doc, area, 255);
    let out = copy(&mut doc, (67, -139), false);
    let moved = rect(267, 61, 113, 97);
    assert!(out.modified);
    assert_eq!(out.dirty_rect, moved);
    assert_eq!(read(&doc, DST, moved), pattern(area));
    assert_eq!(px(&doc, DST, 266, 61), NONE);
    assert_eq!(px(&doc, DST, 380, 157), NONE);
    assert_eq!(px(&doc, DST, 267, 60), NONE);
}

#[test]
fn over_blends_half_transparent_pixels_in_straight_alpha() {
    let mut doc = doc_sized(64, 64);
    paint(&mut doc, SRC, rect(0, 0, 1, 1), [255, 0, 0, 128]);
    paint(&mut doc, SRC, rect(1, 0, 1, 1), [200, 100, 0, 128]);
    paint(&mut doc, DST, rect(0, 0, 1, 1), BLUE);
    paint(&mut doc, DST, rect(1, 0, 1, 1), [0, 0, 100, 128]);
    paint(&mut doc, DST, rect(2, 0, 1, 1), BLUE);
    copy(&mut doc, (0, 0), false);
    assert_eq!(px(&doc, DST, 0, 0), [128, 0, 127, 255]);
    assert_eq!(px(&doc, DST, 1, 0), [134, 67, 33, 192]);
    // Where the source is empty, painting on top leaves the target alone.
    assert_eq!(px(&doc, DST, 2, 0), BLUE);
}

#[test]
fn replace_takes_the_source_transparency_included() {
    let mut doc = doc_sized(64, 64);
    paint(&mut doc, SRC, rect(0, 0, 1, 1), [255, 0, 0, 128]);
    paint(&mut doc, DST, rect(0, 0, 3, 1), BLUE);
    select(&mut doc, rect(0, 0, 2, 1), 255);
    let out = copy(&mut doc, (0, 0), true);
    assert_eq!(px(&doc, DST, 0, 0), [255, 0, 0, 128]);
    assert_eq!(px(&doc, DST, 1, 0), NONE);
    assert_eq!(px(&doc, DST, 2, 0), BLUE);
    assert_eq!(out.dirty_rect, rect(0, 0, 2, 1));
}

#[test]
fn feathered_coverage_paints_partly_and_replace_does_not_darken_edges() {
    let setup = || {
        let mut doc = doc_sized(64, 64);
        paint(&mut doc, SRC, rect(0, 0, 1, 1), RED);
        paint(&mut doc, DST, rect(0, 0, 1, 1), BLUE);
        paint(&mut doc, DST, rect(1, 0, 1, 1), [10, 20, 30, 255]);
        select(&mut doc, rect(0, 0, 2, 1), 128);
        doc
    };
    let mut over = setup();
    copy(&mut over, (0, 0), false);
    assert_eq!(px(&over, DST, 0, 0), [128, 0, 127, 255]);
    assert_eq!(px(&over, DST, 1, 0), [10, 20, 30, 255]);
    let mut replace = setup();
    copy(&mut replace, (0, 0), true);
    assert_eq!(px(&replace, DST, 0, 0), [128, 0, 127, 255]);
    assert_eq!(px(&replace, DST, 1, 0), [10, 20, 30, 127]);
}

#[test]
fn same_layer_overlap_reads_everything_before_writing() {
    let row = rect(250, 10, 12, 1);
    let shade = |i: i32| [(i as u8 + 1) * 20, 0, 0, 255];
    for dx in [3, -3] {
        let mut doc = doc_sized(600, 64);
        for i in 0..12 {
            paint(&mut doc, SRC, rect(250 + i, 10, 1, 1), shade(i));
        }
        select(&mut doc, row, 255);
        copy_region(&mut doc, SRC, SRC, (dx, 0), false, true, None).unwrap();
        for x in 245..268 {
            let moved = x - 250 - dx;
            let expected = if (0..12).contains(&moved) {
                shade(moved)
            } else if (0..12).contains(&(x - 250)) {
                shade(x - 250)
            } else {
                NONE
            };
            assert_eq!(px(&doc, SRC, x, 10), expected, "dx {dx} x {x}");
        }
    }
}

#[test]
fn mono_and_grey_targets_convert_like_a_pixel_write() {
    for (format, expected) in [
        (TileFormat::Monochrome1Bit, [[0, 0, 0, 255], NONE]),
        (TileFormat::Grayscale8Bit, [[20, 20, 20, 255], [240, 240, 240, 255]]),
    ] {
        let mut doc = doc_sized(64, 64);
        doc.layer_mut(DST).unwrap().grid.format = format;
        paint(&mut doc, SRC, rect(0, 0, 1, 1), [20, 20, 20, 255]);
        paint(&mut doc, SRC, rect(1, 0, 1, 1), [240, 240, 240, 255]);
        copy(&mut doc, (0, 0), false);
        assert_eq!([px(&doc, DST, 0, 0), px(&doc, DST, 1, 0)], expected, "{format:?}");
    }
    // A colour the layer cannot hold changes nothing, so there is nothing to undo.
    let mut doc = doc_sized(64, 64);
    doc.layer_mut(DST).unwrap().grid.format = TileFormat::Monochrome1Bit;
    paint(&mut doc, DST, rect(8, 8, 2, 2), [0, 0, 0, 255]);
    paint(&mut doc, SRC, rect(0, 0, 1, 1), [240, 240, 240, 255]);
    assert!(!copy(&mut doc, (0, 0), false).modified);
    assert_eq!(steps(&doc), 0);
}

#[test]
fn off_canvas_pixels_are_left_out_and_extreme_offsets_do_nothing() {
    let mut doc = doc_sized(100, 100);
    paint(&mut doc, SRC, rect(10, 10, 20, 20), RED);
    for offset in [(i32::MAX, 0), (i32::MIN, 0), (0, i32::MAX), (0, i32::MIN), (i32::MIN, i32::MAX), (100, 0), (-30, 0)] {
        for replace in [false, true] {
            select(&mut doc, rect(10, 10, 20, 20), 255);
            assert!(!copy(&mut doc, offset, replace).modified, "{offset:?}");
            doc.selection = None;
            assert!(!copy(&mut doc, offset, replace).modified, "{offset:?} whole");
        }
    }
    assert_eq!(steps(&doc), 0);
    let out = copy(&mut doc, (-20, 85), false);
    assert_eq!(out.dirty_rect, rect(0, 95, 10, 5));
    assert_eq!(px(&doc, DST, 0, 95), RED);
    assert_eq!(px(&doc, DST, 0, 100), NONE);
    assert_eq!(px(&doc, DST, -1, 95), NONE);
}

#[test]
fn a_whole_layer_copy_brings_in_art_kept_outside_the_canvas() {
    let mut doc = doc_sized(100, 100);
    paint(&mut doc, SRC, rect(-10, 5, 5, 1), RED);
    paint(&mut doc, SRC, rect(300, 5, 5, 1), BLUE);
    paint(&mut doc, DST, rect(0, 40, 100, 1), BLUE);
    copy(&mut doc, (30, 0), false);
    assert_eq!(px(&doc, DST, 20, 5), RED);
    copy(&mut doc, (-250, 0), false);
    assert_eq!(px(&doc, DST, 50, 5), BLUE);
    // Replacing with a shift clears only where the moved canvas or kept art lands.
    copy(&mut doc, (10, 0), true);
    assert_eq!(px(&doc, DST, 0, 5), RED);
    assert_eq!(px(&doc, DST, 9, 40), BLUE);
    assert_eq!(px(&doc, DST, 10, 40), NONE);
    // A selection ends at the canvas edge.
    let mut fresh = doc_sized(100, 100);
    paint(&mut fresh, SRC, rect(-10, 5, 5, 1), RED);
    select(&mut fresh, rect(0, 0, 100, 100), 255);
    assert!(!copy(&mut fresh, (30, 0), false).modified);
}

#[test]
fn one_undo_and_one_redo_restore_the_exact_pixels() {
    let mut doc = doc_sized(600, 300);
    let area = rect(230, 100, 60, 40);
    write(&mut doc, SRC, area, &pattern(area));
    paint(&mut doc, DST, rect(240, 110, 300, 100), [9, 8, 7, 100]);
    let all = rect(0, 0, 600, 300);
    let source = read(&doc, SRC, all);
    let before = read(&doc, DST, all);
    select(&mut doc, area, 200);
    assert!(copy(&mut doc, (5, 7), true).modified);
    let after = read(&doc, DST, all);
    assert_ne!(before, after);
    assert_eq!(steps(&doc), 1);
    assert_eq!(doc.history.entries().last().unwrap().meta.label, "Agent: copy area");
    doc.undo();
    assert_eq!(read(&doc, DST, all), before);
    doc.redo();
    assert_eq!(read(&doc, DST, all), after);
    assert_eq!(read(&doc, SRC, all), source);
}

#[test]
fn nothing_to_copy_makes_no_history_step() {
    let mut doc = doc_sized(100, 100);
    paint(&mut doc, DST, rect(0, 0, 100, 100), BLUE);
    assert!(!copy(&mut doc, (0, 0), false).modified, "empty source");
    paint(&mut doc, SRC, rect(0, 0, 5, 5), RED);
    select(&mut doc, rect(50, 50, 10, 10), 255);
    assert!(!copy(&mut doc, (0, 0), false).modified, "nothing painted in the area");
    doc.selection = None;
    let lost = copy_region(&mut doc, SRC, DST, (0, 0), false, true, None).unwrap();
    assert!(!lost.modified, "a region that is gone does not become the whole layer");
    paint(&mut doc, DST, rect(0, 0, 5, 5), RED);
    assert!(!copy(&mut doc, (0, 0), false).modified, "already the same");
    assert_eq!(steps(&doc), 0);
}

#[test]
fn only_raster_layers_are_painted() {
    let mut doc = doc_sized(64, 64);
    paint(&mut doc, SRC, rect(0, 0, 4, 4), RED);
    let mut folder = LayerNodeMeta::new_raster("folder", "Folder");
    folder.layer_type = LayerType::Folder;
    doc.add_layer(folder, Some(0), true, false);
    let mut vector = LayerNodeMeta::new_raster("vector", "Lines");
    vector.layer_type = LayerType::Vector;
    doc.add_layer(vector, Some(0), true, false);
    for (source, target) in [("folder", DST), (SRC, "folder"), (SRC, "vector"), ("missing", DST), (SRC, "missing")] {
        assert!(copy_region(&mut doc, source, target, (0, 0), false, false, None).is_err(), "{source} -> {target}");
    }
    // A vector or text layer has pixels and can be copied from.
    assert!(copy_region(&mut doc, "vector", DST, (0, 0), false, false, None).is_ok());
    assert_eq!(steps(&doc), 0);
}
