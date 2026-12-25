use super::*;
use ink_engine::{CanvasColorMode, CanvasDimensions, RectI32};
use serde_json::json;

fn document() -> Document {
    Document::new_blank(
        "layer-edit", "Untitled", CanvasDimensions { width: 8, height: 8, dpi: 72 },
        CanvasColorMode::Color, "transparent", 60.0, 20,
    )
}

fn pixel(doc: &Document, id: &str, x: i32) -> Vec<u8> {
    doc.layer(id).unwrap().grid.read_rgba8_rect(RectI32::new(x, 0, 1, 1), false, None).unwrap()
}

fn edit(doc: &Document, id: &str) -> LayerEdit {
    let mut layers: Vec<_> = doc.layers.iter().map(|layer| layer.meta.clone()).collect();
    if doc.layer(id).is_none() {
        layers.insert(0, LayerNodeMeta::new_raster(id, "Baked 3D"));
    }
    layers[0].text_data = Some(json!({"text": "New"}));
    LayerEdit {
        layers, active_layer_id: Some(id.into()), history_label: "Edit".into(),
        replacements: [2, 4].map(|x| Patch { layer_id: id.into(), x, y: 0, width: 1, height: 1 }).into(),
        timeline: None,
        copies: vec![],
        by_artist: false,
    }
}

const PIXELS: &[u8] = &[12, 34, 56, 255, 78, 90, 12, 255];

#[test]
fn text_metadata_and_all_chunks_are_one_undo() {
    let mut doc = document();
    let id = doc.active_layer_id.clone().unwrap();
    doc.layers[0].meta.text_data = Some(json!({"text":"Old"}));
    doc.layers[0].grid.write_rgba8_rect(&PIXELS[..4], RectI32::new(0, 0, 1, 1), 128, None).unwrap();
    let request = edit(&doc, &id);
    apply(&mut doc, request, PIXELS).unwrap();
    assert_eq!(pixel(&doc, &id, 0), [0; 4]);
    assert_eq!(pixel(&doc, &id, 2), &PIXELS[..4]);
    doc.undo();
    assert_eq!(doc.layers[0].meta.text_data.as_ref().unwrap()["text"], "Old");
    assert_eq!(pixel(&doc, &id, 0), &PIXELS[..4]);
    assert_eq!(pixel(&doc, &id, 4), [0; 4]);
    doc.redo();
    assert_eq!(doc.layers[0].meta.text_data.as_ref().unwrap()["text"], "New");
    assert_eq!(pixel(&doc, &id, 4), &PIXELS[4..]);
}

#[test]
fn new_layer_redo_restores_pixels_and_animatic_timing_together() {
    let mut doc = document();
    let mut request = edit(&doc, "baked");
    let before = json!({"fps":12, "cels":{}});
    let after = json!({"fps":24, "cels":{"0":"baked"}});
    doc.animation_timeline = Some(before.clone());
    request.timeline = Some(Timing { before: before.clone(), after: after.clone() });
    apply(&mut doc, request, PIXELS).unwrap();
    doc.undo();
    assert!(doc.layer("baked").is_none());
    assert_eq!(doc.animation_timeline.as_ref(), Some(&before));
    doc.redo();
    assert_eq!(pixel(&doc, "baked", 2), &PIXELS[..4]);
    assert_eq!(doc.animation_timeline.as_ref(), Some(&after));
}

#[test]
fn truncated_second_chunk_does_not_publish_a_partial_edit() {
    let mut doc = document();
    let history = doc.history.index();
    let request = edit(&doc, "partial");
    assert!(apply(&mut doc, request, &PIXELS[..7]).is_err());
    assert!(doc.layer("partial").is_none());
    assert_eq!(doc.history.index(), history);
}

#[test]
fn a_copied_drawing_is_undone_and_redone_with_its_new_layer() {
    let mut doc = document();
    let id = doc.active_layer_id.clone().unwrap();
    doc.layers[0].grid.write_rgba8_rect(&PIXELS[..4], RectI32::new(1, 0, 1, 1), 128, None).unwrap();
    let mut layers: Vec<_> = doc.layers.iter().map(|layer| layer.meta.clone()).collect();
    layers.insert(0, LayerNodeMeta::new_raster("copy", "Copy"));
    let request = LayerEdit {
        layers, active_layer_id: Some(id.clone()), history_label: "Divide".into(),
        replacements: vec![], timeline: None,
        copies: vec![LayerCopy { from: id.clone(), to: "copy".into() }], by_artist: true,
    };
    apply(&mut doc, request, &[]).unwrap();
    assert_eq!(pixel(&doc, "copy", 1), &PIXELS[..4]);
    doc.undo();
    assert!(doc.layer("copy").is_none());
    assert_eq!(pixel(&doc, &id, 1), &PIXELS[..4]);
    doc.redo();
    assert_eq!(pixel(&doc, "copy", 1), &PIXELS[..4]);
}

#[test]
fn a_mouth_track_comes_and_goes_without_touching_the_face() {
    let mut doc = document();
    let face = doc.active_layer_id.clone().unwrap();
    doc.layers[0].grid.write_rgba8_rect(&PIXELS[..4], RectI32::new(1, 0, 1, 1), 128, None).unwrap();
    let face_only = json!({"fps":12, "cels":{"0": face, "1": face}});
    let with_mouth = json!({"fps":12, "cels":{"0": face, "1": face},
        "tracks":[{"id":"track-2", "name":"Mouth", "cels":{"1":"mouth"}}]});
    doc.animation_timeline = Some(face_only.clone());
    let face_pixels = pixel(&doc, &face, 1);
    let unchanged = |doc: &Document, timing: &serde_json::Value| {
        assert_eq!(pixel(doc, &face, 1), face_pixels);
        assert_eq!(doc.animation_timeline.as_ref(), Some(timing));
        assert_eq!(doc.animation_timeline.as_ref().unwrap()["cels"], face_only["cels"]);
    };

    let mut add = edit(&doc, "mouth");
    add.active_layer_id = Some(face.clone());
    add.layers[0].text_data = None;
    add.timeline = Some(Timing { before: face_only.clone(), after: with_mouth.clone() });
    apply(&mut doc, add, PIXELS).unwrap();
    unchanged(&doc, &with_mouth);
    assert_eq!(doc.layers[0].meta.id, "mouth");

    let layers = doc.layers.iter().filter(|l| l.meta.id != "mouth").map(|l| l.meta.clone()).collect();
    let delete = LayerEdit {
        layers, active_layer_id: Some(face.clone()), history_label: "Delete Track".into(),
        replacements: vec![], copies: vec![], by_artist: true,
        timeline: Some(Timing { before: with_mouth.clone(), after: face_only.clone() }),
    };
    apply(&mut doc, delete, &[]).unwrap();
    assert!(doc.layer("mouth").is_none());
    unchanged(&doc, &face_only);

    doc.undo();
    assert_eq!(pixel(&doc, "mouth", 2), &PIXELS[..4]);
    unchanged(&doc, &with_mouth);
    doc.redo();
    assert!(doc.layer("mouth").is_none());
    unchanged(&doc, &face_only);
}
