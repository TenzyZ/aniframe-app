use super::*;
use ink_engine::document::{CanvasColorMode, CanvasDimensions};
use ink_engine::LayerNodeMeta;

fn doc_with_vector_layer() -> Document {
    let size = CanvasDimensions { width: 64, height: 64, dpi: 72 };
    let mut doc = Document::new_blank("v", "V", size, CanvasColorMode::Color, "#ffffff", 60.0, 10);
    let mut lines = LayerNodeMeta::new_raster("lines", "Lines");
    lines.layer_type = LayerType::Vector;
    doc.add_layer(lines, Some(0), true, false);
    doc
}

#[test]
fn pixel_tools_are_refused_on_a_vector_layer_only() {
    let doc = doc_with_vector_layer();
    let error = refuse_vector_target(&doc, None).unwrap_err();
    assert!(error.contains("vector layer") && error.contains("Nothing was changed."), "{error}");
    let raster = doc.layers[1].meta.id.clone();
    assert!(refuse_vector_target(&doc, Some(&raster)).is_ok());
}

#[test]
fn a_vector_layer_can_be_moved_but_not_warped() {
    let doc = doc_with_vector_layer();
    let ids = vec!["lines".to_string()];
    assert!(refuse_vector_transform(&doc, &ids, TransformMode::Affine, true).is_ok());
    for mode in [TransformMode::Perspective, TransformMode::Mesh, TransformMode::Puppet, TransformMode::Cage] {
        assert!(refuse_vector_transform(&doc, &ids, mode, true).is_err());
    }
}

#[test]
fn the_affine_map_follows_the_transform_box() {
    let from = RectI32::new(10, 20, 30, 40);
    let mut affine = AffineState {
        x: 10.0,
        y: 20.0,
        width: 30.0,
        height: 40.0,
        rotation: 0.0,
        skew_x: 0.0,
        skew_y: 0.0,
        flip_x: false,
        flip_y: false,
    };
    assert_eq!(affine_map(from, affine)([25.0, 30.0]), [25.0, 30.0]);
    // Moved by (5, 0) and twice as wide.
    affine.x = 15.0 - 15.0;
    affine.width = 60.0;
    assert_eq!(affine_map(from, affine)([10.0, 20.0]), [0.0, 20.0]);
    assert_eq!(affine_map(from, affine)([40.0, 60.0]), [60.0, 60.0]);
}
