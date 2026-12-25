//! Editable vector layers: one commit owns the stroke list and the pixels drawn from it.

use super::{
    commit_new_vector_layer, commit_point_strokes, commit_vector_edit, transform_vector_layers, VectorEdit,
    VectorStroke,
};
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta, LayerType};
use crate::io::wal::{
    encode_document_checkpoint, replay_recovery_into_document, WalRawEntry, WAL_ENTRY_LAYER_MUTATION,
    WAL_ENTRY_VECTOR_STROKE,
};
use crate::tiles::{RectI32, TileKind};
use crate::tools::vector::{
    rasterize_bezier_path, BezierAnchor, BezierPathParams, VectorStrokePath, VectorStrokePoint,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;

const V: &str = "vector-1";

fn vector_meta(id: &str) -> LayerNodeMeta {
    let mut meta = LayerNodeMeta::new_raster(id, "Lines");
    meta.layer_type = LayerType::Vector;
    meta
}

fn doc_sized(w: u32, h: u32) -> Document {
    let dims = CanvasDimensions { width: w, height: h, dpi: 300 };
    let mut doc = Document::new_blank("doc", "doc", dims, CanvasColorMode::Color, "transparent", 60.0, 50);
    doc.add_layer(vector_meta(V), Some(0), true, false);
    doc
}

fn line(id: &str, from: (f64, f64), to: (f64, f64), color: &str, width: f64) -> Value {
    json!({
        "id": id, "color": color, "baseWidth": width, "opacity": 1.0, "tool": "brush",
        "knots": [
            { "x": from.0, "y": from.1, "pressure": 1.0, "width": width },
            { "x": to.0, "y": to.1, "pressure": 1.0, "width": width },
        ],
    })
}

fn square(x: f64, y: f64, side: f64, clockwise: bool) -> Value {
    let mut pts = vec![(x, y), (x + side, y), (x + side, y + side), (x, y + side)];
    if !clockwise {
        pts.reverse();
    }
    Value::Array(pts.iter().map(|(x, y)| json!({ "x": x, "y": y })).collect())
}

fn edit(value: Value) -> VectorEdit {
    serde_json::from_value(value).expect("edit")
}

fn commit(doc: &mut Document, value: Value) -> Result<crate::tools::vector::VectorCommitResult, String> {
    commit_vector_edit(doc, V, edit(value), "Vector", true, None)
}

fn pixels(doc: &Document, layer_id: &str) -> Vec<u8> {
    let rect = RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height);
    doc.layer(layer_id).unwrap().grid.read_rgba8_rect(rect, false, None).unwrap()
}

fn pixel(doc: &Document, x: i32, y: i32) -> [u8; 4] {
    let buf = doc
        .layer(V)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(x, y, 1, 1), false, None)
        .unwrap();
    [buf[0], buf[1], buf[2], buf[3]]
}

fn strokes(doc: &Document, layer_id: &str) -> Vec<Arc<VectorStroke>> {
    doc.layer(layer_id)
        .unwrap()
        .meta
        .vector_strokes
        .as_ref()
        .map(|list| list.iter().cloned().collect())
        .unwrap_or_default()
}

fn ids(doc: &Document) -> Vec<String> {
    strokes(doc, V).iter().map(|s| s.id.clone()).collect()
}

#[test]
fn commit_draws_new_strokes_in_one_undo_step() {
    let mut doc = doc_sized(512, 300);
    let before = doc.history.index();
    let result = commit(&mut doc, json!({ "add": [line("a", (20.0, 100.0), (400.0, 100.0), "#ff0000", 12.0)] })).unwrap();
    assert!(result.modified);
    assert_eq!(result.added_ids, vec!["a".to_string()]);
    assert_eq!(pixel(&doc, 200, 100), [255, 0, 0, 255]);
    assert_eq!(pixel(&doc, 200, 140)[3], 0);
    assert_eq!(ids(&doc), vec!["a"]);
    let bounds = strokes(&doc, V)[0].bounds.expect("bounds");
    assert!(bounds.min_x <= 20.0 && bounds.max_x >= 400.0 && bounds.max_y >= 105.0);
    assert_eq!(doc.history.index(), before.max(0) + 1);

    doc.undo();
    assert!(ids(&doc).is_empty());
    assert_eq!(pixel(&doc, 200, 100)[3], 0);
    doc.redo();
    assert_eq!(ids(&doc), vec!["a"]);
    assert_eq!(pixel(&doc, 200, 100), [255, 0, 0, 255]);
}

#[test]
fn a_new_stroke_without_an_id_gets_a_unique_one() {
    let mut doc = doc_sized(128, 128);
    let mut a = line("", (10.0, 10.0), (60.0, 10.0), "#000000", 4.0);
    a.as_object_mut().unwrap().remove("id");
    let result = commit(&mut doc, json!({ "add": [a.clone(), a] })).unwrap();
    assert_eq!(result.added_ids.len(), 2);
    assert_ne!(result.added_ids[0], result.added_ids[1]);
    assert_eq!(ids(&doc), result.added_ids);
}

#[test]
fn correcting_one_strand_leaves_the_others_untouched() {
    let mut doc = doc_sized(600, 600);
    let strands: Vec<Value> = (0..6)
        .map(|i| {
            let x = 40.0 + i as f64 * 90.0;
            line(&format!("strand-{i}"), (x, 30.0), (x + 20.0, 560.0), "#222222", 9.0)
        })
        .collect();
    commit(&mut doc, json!({ "add": strands })).unwrap();
    let old = strokes(&doc, V);
    let old_pixels = pixels(&doc, V);

    let mut moved = serde_json::to_value(old[2].as_ref()).unwrap();
    moved["knots"][1]["x"] = json!(250.0);
    commit(&mut doc, json!({ "replace": [{ "id": "strand-2", "with": [moved] }] })).unwrap();

    let new = strokes(&doc, V);
    assert_eq!(new.len(), 6);
    for i in [0, 1, 3, 4, 5] {
        assert!(Arc::ptr_eq(&old[i], &new[i]), "strand {i} is the same data");
    }
    assert_eq!(new[2].id, "strand-2");
    // Only pixels near the edited strand, before or after, may differ.
    let new_pixels = pixels(&doc, V);
    assert_ne!(old_pixels, new_pixels);
    for (i, (a, b)) in old_pixels.chunks(4).zip(new_pixels.chunks(4)).enumerate() {
        let x = (i % 600) as f64;
        if x < 200.0 || x > 265.0 {
            assert_eq!(a, b, "pixel x={x} y={}", i / 600);
        }
    }
}

fn mixed_strokes() -> Vec<Value> {
    vec![
        line("long", (-40.0, 20.0), (700.0, 520.0), "#3366cc", 23.0),
        json!({
            "id": "blob", "color": "#111111", "baseWidth": 7.0, "opacity": 0.6, "hardness": 0.2,
            "fillColor": "#ffcc0080", "closed": true, "curveType": "bezier",
            "knots": [
                { "x": 120.0, "y": 300.0, "handleOut": { "x": 180.0, "y": 120.0 } },
                { "x": 420.0, "y": 300.0, "handleIn": { "x": 360.0, "y": 120.0 } },
                { "x": 270.0, "y": 470.0 },
            ],
        }),
        line("edge", (500.0, -30.0), (560.0, 900.0), "#00aa00", 40.0),
        line("across", (250.0, 250.0), (270.0, 265.0), "#ff00ff", 30.0),
    ]
}

#[test]
fn partial_redraws_give_the_same_pixels_as_a_full_redraw() {
    let mut doc = doc_sized(640, 560);
    commit(&mut doc, json!({ "add": mixed_strokes() })).unwrap();
    // The same list again changes nothing and records nothing.
    let index = doc.history.index();
    let same: Vec<Value> = strokes(&doc, V).iter().map(|s| serde_json::to_value(s.as_ref()).unwrap()).collect();
    assert!(!commit(&mut doc, json!({ "all": same })).unwrap().modified);
    assert_eq!(doc.history.index(), index);

    commit(&mut doc, json!({ "replace": [{ "id": "across", "with": [] }] })).unwrap();
    commit(&mut doc, json!({ "add": [line("new", (10.0, 540.0), (300.0, 260.0), "#009999", 18.0)] })).unwrap();
    commit(&mut doc, json!({ "front": ["long"] })).unwrap();
    commit(&mut doc, json!({ "back": ["edge"] })).unwrap();
    assert_eq!(ids(&doc), vec!["edge", "blob", "new", "long"]);

    let all: Vec<Value> = strokes(&doc, V).iter().map(|s| serde_json::to_value(s.as_ref()).unwrap()).collect();
    let mut fresh = doc_sized(640, 560);
    commit(&mut fresh, json!({ "all": all })).unwrap();
    assert!(pixels(&doc, V) == pixels(&fresh, V), "partial redraw differs from a full redraw");
}

#[test]
fn reordering_redraws_the_overlap() {
    let mut doc = doc_sized(128, 128);
    commit(&mut doc, json!({ "add": [
        line("red", (10.0, 60.0), (110.0, 60.0), "#ff0000", 20.0),
        line("blue", (60.0, 10.0), (60.0, 110.0), "#0000ff", 20.0),
    ] }))
    .unwrap();
    assert_eq!(pixel(&doc, 60, 60), [0, 0, 255, 255]);
    commit(&mut doc, json!({ "front": ["red"] })).unwrap();
    assert_eq!(pixel(&doc, 60, 60), [255, 0, 0, 255]);
    doc.undo();
    assert_eq!(pixel(&doc, 60, 60), [0, 0, 255, 255]);
}

#[test]
fn fills_holes_handles_and_opacity_are_drawn() {
    let mut doc = doc_sized(400, 200);
    let ring = |id: &str, x: f64, rule: &str, inner_clockwise: bool| {
        json!({
            "id": id, "color": "none", "baseWidth": 0.0, "fillColor": "#ff0000", "fillRule": rule,
            "closed": true, "knots": square(x, 10.0, 90.0, true),
            "contours": [{ "knots": square(x + 30.0, 40.0, 30.0, inner_clockwise) }],
        })
    };
    commit(&mut doc, json!({ "add": [
        ring("evenodd", 0.0, "evenodd", true),
        ring("nonzero-same", 100.0, "nonzero", true),
        ring("nonzero-opposite", 200.0, "nonzero", false),
        json!({ "id": "curve", "color": "#000000", "baseWidth": 6.0, "curveType": "bezier", "knots": [
            { "x": 20.0, "y": 190.0, "handleOut": { "x": 20.0, "y": 110.0 } },
            { "x": 100.0, "y": 190.0, "handleIn": { "x": 100.0, "y": 110.0 } },
        ] }),
        json!({ "id": "faint", "color": "#0000ff", "baseWidth": 20.0, "opacity": 0.5,
            "knots": [{ "x": 220.0, "y": 170.0 }, { "x": 300.0, "y": 170.0 }] }),
    ] }))
    .unwrap();
    assert_eq!(pixel(&doc, 15, 55), [255, 0, 0, 255], "ring body");
    assert_eq!(pixel(&doc, 45, 55)[3], 0, "evenodd hole");
    assert_eq!(pixel(&doc, 145, 55)[3], 255, "nonzero with the same direction fills");
    assert_eq!(pixel(&doc, 245, 55)[3], 0, "nonzero with the opposite direction is a hole");
    // A cubic with both handles at y=110 peaks three quarters of the way there.
    assert_eq!(pixel(&doc, 60, 130), [0, 0, 0, 255]);
    assert_eq!(pixel(&doc, 60, 190)[3], 0, "the curve is not a straight chord");
    assert_eq!(pixel(&doc, 260, 170)[3], 128);
}

#[test]
fn filled_contours_of_one_stroke_have_no_seam_where_they_touch() {
    let mut doc = doc_sized(128, 128);
    commit(&mut doc, json!({ "add": [{
        "id": "two", "color": "none", "fillColor": "#000000", "knots": square(10.0, 10.0, 50.0, true),
        "contours": [{ "knots": square(60.0, 10.0, 50.0, true) }],
    }] }))
    .unwrap();
    assert_eq!(pixel(&doc, 59, 30)[3], 255);
    assert_eq!(pixel(&doc, 60, 30)[3], 255);
}

#[test]
fn off_canvas_and_degenerate_strokes_are_fine() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [
        line("far", (-9000.0, -9000.0), (-8000.0, -8000.0), "#000000", 8.0),
        line("over", (-200.0, 32.0), (200.0, 32.0), "#000000", 8.0),
        { "id": "dot", "color": "#ff0000", "baseWidth": 10.0, "knots": [{ "x": 5.0, "y": 5.0 }] },
        { "id": "empty", "color": "#ff0000", "baseWidth": 10.0, "knots": [] },
    ] }))
    .unwrap();
    assert_eq!(pixel(&doc, 0, 32), [0, 0, 0, 255]);
    assert_eq!(pixel(&doc, 63, 32), [0, 0, 0, 255]);
    assert_eq!(pixel(&doc, 5, 5), [255, 0, 0, 255]);
    assert_eq!(ids(&doc).len(), 4);
}

#[test]
fn bad_edits_are_refused_and_change_nothing() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (1.0, 1.0), (30.0, 30.0), "#000000", 3.0)] })).unwrap();
    let before = (ids(&doc), pixels(&doc, V), doc.history.index());
    let many: Vec<Value> = (0..5000).map(|i| line(&format!("m{i}"), (1.0, 1.0), (2.0, 2.0), "#000000", 1.0)).collect();
    let long = json!({ "id": "long", "color": "#000000", "baseWidth": 2.0,
        "knots": (0..200_000).map(|i| json!({ "x": i % 50, "y": 4 })).collect::<Vec<_>>() });
    for (value, expected) in [
        (json!({ "replace": [{ "id": "nope", "with": [] }] }), "nope"),
        (json!({ "front": ["nope"] }), "nope"),
        (json!({ "add": [line("a", (1.0, 1.0), (2.0, 2.0), "#000000", 1.0)] }), "already"),
        (json!({ "add": many }), "5000"),
        (json!({ "add": [long] }), "200000"),
        (json!({ "add": [{ "id": "bad", "knots": [{ "x": "one", "y": 2 }] }] }), "not a valid stroke"),
        (json!({ "add": [{ "id": "huge", "knots": [{ "x": 1e300, "y": 2 }] }] }), "coordinates"),
    ] {
        let error = commit(&mut doc, value).unwrap_err();
        assert!(error.contains(expected), "{error}");
        assert!(error.contains("Nothing was changed."), "{error}");
    }
    assert!(before == (ids(&doc), pixels(&doc, V), doc.history.index()));

    doc.layer_mut(V).unwrap().meta.locked = true;
    assert!(commit(&mut doc, json!({ "back": ["a"] })).unwrap_err().contains("locked"));
    let id = doc.layers[1].meta.id.clone();
    let error = commit_vector_edit(&mut doc, &id, edit(json!({})), "Vector", true, None).unwrap_err();
    assert!(error.contains("not a vector layer"), "{error}");
}

#[test]
fn unknown_fields_survive_a_round_trip_and_deleted_strokes_are_dropped() {
    let meta: LayerNodeMeta = serde_json::from_value(json!({
        "id": "v", "name": "v", "type": "vector",
        "vectorStrokes": [
            { "id": "a", "color": "#000000", "baseWidth": 3, "someday": { "n": 1 }, "fillColor": null,
              "knots": [{ "x": 1, "y": 2, "tilt": 7, "handleIn": null }] },
            { "id": "gone", "deleted": true, "knots": [] },
            { "id": "a", "knots": [] },
        ],
    }))
    .unwrap();
    let out = serde_json::to_value(&meta).unwrap();
    let list = out["vectorStrokes"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["someday"]["n"], 1);
    assert_eq!(list[0]["knots"][0]["tilt"], 7);
    assert_eq!(list[0]["knots"][0]["x"], 1.0);
    assert!(list[0].get("deleted").is_none());
    assert!(list[0]["bounds"]["maxX"].as_f64().unwrap() >= 1.0);
    assert_ne!(list[0]["id"], list[1]["id"], "IDs are unique in their layer");
}

#[test]
fn fifty_undo_steps_share_the_strokes_they_did_not_change() {
    let mut doc = doc_sized(256, 256);
    let all: Vec<Value> = (0..5000)
        .map(|i| {
            let x = (i % 100) as f64 * 2.0;
            let y = (i / 100) as f64 * 4.0;
            line(&format!("s{i}"), (x, y), (x + 1.0, y + 1.0), "#000000", 2.0)
        })
        .collect();
    commit(&mut doc, json!({ "add": all })).unwrap();
    for i in 0..60 {
        let moved = line(&format!("s{i}"), (3.0, 3.0), (9.0 + i as f64 * 0.1, 9.0), "#000000", 2.0);
        commit(&mut doc, json!({ "replace": [{ "id": format!("s{i}"), "with": [moved] }] })).unwrap();
    }
    let mut unique = HashSet::new();
    let mut lists = HashSet::new();
    let mut seen = |meta: &LayerNodeMeta| {
        if let Some(list) = meta.vector_strokes.as_ref() {
            lists.insert(list.share_key());
            unique.extend(list.iter().map(|s| Arc::as_ptr(s) as usize));
        }
    };
    for entry in doc.history.entries() {
        let tree = entry.layer_tree_delta.iter();
        for meta in tree.flat_map(|t| t.before_layers.iter().chain(&t.after_layers)) {
            seen(meta);
        }
    }
    doc.layers.iter().for_each(|l| seen(&l.meta));
    let steps = doc.history.entries().len();
    assert_eq!(steps, 50, "the history is full");
    assert!(unique.len() <= 5000 + steps + 1, "{} stroke allocations", unique.len());
    assert!(lists.len() <= steps + 1, "{} stroke lists", lists.len());
}

#[test]
fn a_layer_sync_never_overwrites_native_strokes() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (1.0, 1.0), (30.0, 30.0), "#000000", 3.0)] })).unwrap();
    let mut stale: Vec<LayerNodeMeta> = doc.layers.iter().map(|l| l.meta.clone()).collect();
    stale[0].vector_strokes = None;
    stale[0].name = "Renamed".into();
    doc.sync_layers_metadata(stale.clone(), None);
    assert_eq!(doc.layers[0].meta.name, "Renamed");
    assert_eq!(ids(&doc), vec!["a"]);
    // Rasterizing changes the type, so the strokes go.
    stale[0].layer_type = LayerType::Raster;
    doc.sync_layers_metadata(stale, None);
    assert!(ids(&doc).is_empty());
}

#[test]
fn a_duplicated_layer_keeps_strokes_and_ids() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (1.0, 1.0), (30.0, 30.0), "#000000", 3.0)] })).unwrap();
    doc.duplicate_layer(V, "copy", true).unwrap();
    assert!(Arc::ptr_eq(&strokes(&doc, V)[0], &strokes(&doc, "copy")[0]));
    assert_eq!(pixels(&doc, V), pixels(&doc, "copy"));
}

#[test]
fn nothing_else_writes_pixels_on_a_vector_layer() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (5.0, 30.0), (60.0, 30.0), "#000000", 6.0)] })).unwrap();
    let before = (pixels(&doc, V), doc.history.index());
    let rect = RectI32::new(0, 0, 4, 4);
    let error = doc
        .ingest_dirty_rect(V, rect, &[255; 64], false, true, "paste", "Paste", None, None, None)
        .unwrap_err();
    assert!(error.contains("vector layer") && error.contains("Nothing was changed."), "{error}");
    let anchor = |x: f32| BezierAnchor { x, y: 10.0, handle_in: None, handle_out: None };
    let pen = BezierPathParams {
        anchors: vec![anchor(2.0), anchor(60.0)],
        closed: false,
        stroke_color: "#ff0000".into(),
        fill_color: None,
        stroke_width: 4.0,
        opacity: 1.0,
        stroke: true,
        fill: false,
        anti_alias: true,
        layer_id: Some(V.into()),
    };
    assert!(rasterize_bezier_path(&mut doc, &pen, None).unwrap_err().contains("vector layer"));

    // A tool that already painted the tiles (the live pen) is rolled back, not recorded.
    let layer = doc.layer_mut(V).unwrap();
    let snap = layer.grid.snapshot_all_cow(TileKind::Raster);
    layer.grid.write_rgba8_rect(&[255; 64], rect, 128, None).unwrap();
    let deltas = layer.grid.diff_from_full_snapshot(V, TileKind::Raster, &snap);
    assert!(doc.record_stroke_deltas(V, "stroke", "Brush", deltas, None, None).is_none());
    assert!(before == (pixels(&doc, V), doc.history.index()));

    // A mask still works as on a raster layer.
    doc.add_layer_mask(V, 255, true).unwrap();
    doc.ingest_dirty_rect(V, rect, &[0; 16], true, true, "mask", "Mask", None, None, None).unwrap();

    // Clearing the layer removes the strokes in one step.
    let index = doc.history.index();
    doc.clear_layer(V, true).unwrap();
    assert!(ids(&doc).is_empty());
    assert!(pixels(&doc, V).iter().all(|b| *b == 0));
    assert_eq!(doc.history.index(), index + 1);
    doc.undo();
    assert_eq!(ids(&doc), vec!["a"]);
}

#[test]
fn merging_down_bakes_a_vector_layer_but_never_paints_into_one() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (5.0, 30.0), (60.0, 30.0), "#000000", 6.0)] })).unwrap();
    doc.add_layer(LayerNodeMeta::new_raster("top", "Top"), Some(0), true, true);
    let error = doc.merge_down("top", None).unwrap_err();
    assert!(error.contains("vector layer") && error.contains("Nothing was changed."), "{error}");
    let (target, _) = doc.merge_down(V, None).unwrap();
    assert!(doc.layer(V).is_none());
    let merged = doc
        .layer(&target)
        .unwrap()
        .grid
        .read_rgba8_rect(RectI32::new(30, 30, 1, 1), false, None)
        .unwrap();
    assert_eq!(merged, vec![0, 0, 0, 255]);
    doc.undo();
    assert_eq!(ids(&doc), vec!["a"]);
}

#[test]
fn resizing_the_canvas_moves_and_scales_the_strokes() {
    let mut doc = doc_sized(100, 100);
    commit(&mut doc, json!({ "add": [line("a", (10.0, 50.0), (90.0, 50.0), "#000000", 10.0)] })).unwrap();
    let dims = CanvasDimensions { width: 200, height: 200, dpi: 300 };
    doc.resize_canvas(dims, 0, 0, true, "#ffffff", true, None).unwrap();
    let s = strokes(&doc, V);
    assert_eq!((s[0].knots[0].x, s[0].knots[0].y, s[0].base_width), (20.0, 100.0, 20.0));
    let mut fresh = doc_sized(200, 200);
    commit(&mut fresh, json!({ "add": [line("a", (20.0, 100.0), (180.0, 100.0), "#000000", 20.0)] })).unwrap();
    assert!(pixels(&doc, V) == pixels(&fresh, V), "resized strokes are redrawn, not resampled");
    doc.undo();
    assert_eq!(strokes(&doc, V)[0].knots[0].x, 10.0);
    assert_eq!(pixel(&doc, 50, 50), [0, 0, 0, 255]);

    // A crop keeps strokes that leave the canvas.
    let small = CanvasDimensions { width: 50, height: 100, dpi: 300 };
    doc.resize_canvas(small, -30, 0, false, "#ffffff", true, None).unwrap();
    assert_eq!(strokes(&doc, V)[0].knots[0].x, -20.0);
    assert_eq!(pixel(&doc, 0, 50), [0, 0, 0, 255]);
}

#[test]
fn transforming_a_layer_moves_its_strokes_in_the_same_undo_step() {
    let mut doc = doc_sized(200, 200);
    commit(&mut doc, json!({ "add": [line("a", (20.0, 40.0), (80.0, 40.0), "#000000", 6.0)] })).unwrap();
    // What the pixel transform records: resampled tiles in one "transform" entry.
    let layer = doc.layer_mut(V).unwrap();
    let snap = layer.grid.snapshot_all_cow(TileKind::Raster);
    layer.grid.clear_raster();
    layer.grid.write_rgba8_rect(&[9; 64], RectI32::new(100, 100, 4, 4), 128, None).unwrap();
    let deltas = layer.grid.diff_from_full_snapshot(V, TileKind::Raster, &snap);
    doc.record_tree_history(
        "transform",
        "Transform",
        Some(V.to_string()),
        doc.layers.iter().map(|l| l.meta.clone()).collect(),
        doc.active_layer_id.clone(),
        Vec::new(),
        Vec::new(),
        deltas,
        None,
    );
    let index = doc.history.index();

    // Move by (10, 100) and double around the origin.
    transform_vector_layers(&mut doc, &[V.to_string()], |p| [p[0] * 2.0 + 10.0, p[1] * 2.0 + 100.0], None).unwrap();
    assert_eq!(doc.history.index(), index, "still one step");
    let s = strokes(&doc, V);
    assert_eq!((s[0].knots[0].x, s[0].knots[0].y, s[0].knots[0].width), (50.0, 180.0, Some(12.0)));
    assert_eq!(pixel(&doc, 120, 180), [0, 0, 0, 255]);
    assert_eq!(pixel(&doc, 101, 101)[3], 0, "the resampled pixels are gone");
    doc.undo();
    assert_eq!(strokes(&doc, V)[0].knots[0].x, 20.0);
    assert_eq!(pixel(&doc, 50, 40), [0, 0, 0, 255]);
    doc.redo();
    assert_eq!(pixel(&doc, 120, 180), [0, 0, 0, 255]);
}

#[test]
fn strokes_without_pixels_are_drawn_when_a_document_is_built() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (5.0, 30.0), (60.0, 30.0), "#000000", 6.0)] })).unwrap();
    let drawn = pixels(&doc, V);
    let layers = doc
        .layers
        .iter()
        .map(|l| crate::document::LayerNode::new(l.meta.clone(), l.grid.format))
        .collect();
    let opened = Document::from_layers("open", "open", doc.dimensions, doc.color_mode, layers, None, 50);
    assert_eq!(pixels(&opened, V), drawn);
}

#[test]
fn crash_recovery_keeps_strokes_and_redraws_them() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (5.0, 30.0), (60.0, 30.0), "#000000", 6.0)] })).unwrap();
    let (manifest, snapshot, _) = encode_document_checkpoint(&doc, None).unwrap();
    commit(&mut doc, json!({ "add": [line("b", (30.0, 5.0), (30.0, 60.0), "#ff0000", 6.0)] })).unwrap();
    let list = serde_json::to_value(doc.layer(V).unwrap().meta.vector_strokes.as_ref().unwrap()).unwrap();
    let frame = WalRawEntry {
        entry_type: WAL_ENTRY_VECTOR_STROKE,
        payload: serde_json::to_vec(&json!({ "layerId": V, "strokes": list })).unwrap(),
    };
    let (restored, replayed, _) =
        replay_recovery_into_document("r", &manifest, Some(&snapshot), &[frame], 50).unwrap();
    assert_eq!(replayed, 1);
    assert_eq!(ids(&restored), vec!["a", "b"]);
    assert!(pixels(&restored, V) == pixels(&doc, V));
}

#[test]
fn a_new_layer_with_strokes_is_one_undo_step() {
    let mut doc = doc_sized(64, 64);
    let index = doc.history.index();
    let layers = doc.layers.len();
    let value = json!({ "add": [line("a", (5.0, 30.0), (60.0, 30.0), "#000000", 6.0)] });
    let result = commit_new_vector_layer(&mut doc, vector_meta("fresh"), Some(0), edit(value), "Draw", None).unwrap();
    assert_eq!(result.layer_id, "fresh");
    assert_eq!(doc.history.index(), index.max(0) + 1);
    assert_eq!(doc.layers.len(), layers + 1);
    assert_eq!(doc.active_layer_id.as_deref(), Some(V), "the active layer does not move");
    doc.undo();
    assert!(doc.layer("fresh").is_none());
    doc.redo();
    assert_eq!(strokes(&doc, "fresh").len(), 1);
    assert!(pixels(&doc, "fresh").iter().any(|b| *b != 0));

    // A refused edit leaves no empty layer behind.
    let bad = json!({ "add": [{ "id": "x", "knots": "no" }] });
    assert!(commit_new_vector_layer(&mut doc, vector_meta("never"), Some(0), edit(bad), "Draw", None).is_err());
    assert!(doc.layer("never").is_none());
}

#[test]
fn point_lists_from_a_peer_add_strokes_without_flattening_the_ones_here() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [{ "id": "a", "color": "#000000", "baseWidth": 4, "curveType": "bezier",
        "knots": [{ "x": 5, "y": 30, "handleOut": { "x": 20, "y": 2 } }, { "x": 60, "y": 30 }] }] }))
    .unwrap();
    let mine = strokes(&doc, V)[0].clone();
    let path = |id: &str, y: f32| VectorStrokePath {
        id: id.into(),
        points: vec![
            VectorStrokePoint { x: 5.0, y, pressure: 1.0, width: Some(4.0) },
            VectorStrokePoint { x: 60.0, y, pressure: 1.0, width: Some(4.0) },
        ],
        color: "#ff0000".into(),
        size: 4.0,
        opacity: 1.0,
        hardness: 0.92,
        closed: false,
    };
    let result = commit_point_strokes(&mut doc, V, &[path("a", 30.0), path("peer", 50.0)], false, None).unwrap();
    assert!(result.modified);
    assert_eq!(ids(&doc), vec!["a", "peer"]);
    assert!(Arc::ptr_eq(&mine, &strokes(&doc, V)[0]));
    assert_eq!(pixel(&doc, 30, 50), [255, 0, 0, 255]);
}

#[test]
fn a_layer_that_arrived_with_strokes_and_no_pixels_is_drawn_by_the_next_commit() {
    let mut doc = doc_sized(64, 64);
    commit(&mut doc, json!({ "add": [line("a", (5.0, 30.0), (60.0, 30.0), "#000000", 6.0)] })).unwrap();
    let drawn = pixels(&doc, V);
    doc.layer_mut(V).unwrap().grid.clear_raster();
    let index = doc.history.index();
    let same: Vec<Value> = strokes(&doc, V).iter().map(|s| serde_json::to_value(s.as_ref()).unwrap()).collect();
    assert!(commit(&mut doc, json!({ "all": same })).unwrap().modified);
    assert_eq!(pixels(&doc, V), drawn);
    assert_eq!(doc.history.index(), index, "drawing the same strokes is not an edit");
}

#[test]
fn recovery_keeps_strokes_journaled_before_the_frame_that_adds_their_layer() {
    let mut doc = doc_sized(64, 64);
    let (manifest, snapshot, _) = encode_document_checkpoint(&doc, None).unwrap();
    let add = json!({ "add": [line("a", (5.0, 30.0), (60.0, 30.0), "#000000", 6.0)] });
    commit_new_vector_layer(&mut doc, vector_meta("new"), Some(0), edit(add), "Draw", None).unwrap();
    let mut layers: Vec<Value> = doc.layers.iter().map(|l| serde_json::to_value(&l.meta).unwrap()).collect();
    let list = layers[0].as_object_mut().unwrap().remove("vectorStrokes").unwrap();
    let frame = |entry_type: u8, value: Value| WalRawEntry { entry_type, payload: serde_json::to_vec(&value).unwrap() };
    let frames = [
        frame(WAL_ENTRY_VECTOR_STROKE, json!({ "layerId": "new", "strokes": list })),
        frame(WAL_ENTRY_LAYER_MUTATION, json!({ "layers": layers, "activeLayerId": V })),
    ];
    let (restored, _, _) = replay_recovery_into_document("r", &manifest, Some(&snapshot), &frames, 50).unwrap();
    assert_eq!(strokes(&restored, "new").len(), 1);
    assert!(pixels(&restored, "new") == pixels(&doc, "new"));
}

