use super::drawing_of_another_track;

#[test]
fn the_gpu_brush_leaves_vector_ink_to_the_vector_editor_but_can_paint_masks() {
    use crate::document::LayerType;
    assert!(!super::accepts_pixel_stroke(LayerType::Vector, false));
    assert!(super::accepts_pixel_stroke(LayerType::Vector, true));
    assert!(super::accepts_pixel_stroke(LayerType::Raster, false));
    assert!(!super::accepts_pixel_stroke(LayerType::Folder, false));
}

#[test]
fn a_stroke_on_an_empty_frame_never_lands_in_another_tracks_drawing() {
    let timeline = |active: &str| {
        serde_json::json!({
            "cels": { "0": "face" }, "activeTrackId": active,
            "tracks": [{ "id": "mouth", "cels": { "0": "mouth" } }, { "id": "eyes", "cels": { "3": "eyes" } }],
        })
    };
    let other = |active: &str, layer: &str| drawing_of_another_track(Some(&timeline(active)), layer);
    assert!(other("mouth", "face") && other("mouth", "eyes") && !other("mouth", "mouth"));
    // A track that is gone means the main one, as it does everywhere else.
    assert!(!other("gone", "face") && other("gone", "mouth"));
    assert!(!other("mouth", "scenery"));
    // An empty hidden track must not redirect a stroke onto the visible face.
    let mut hidden = timeline("eyes");
    hidden["tracks"][1]["hidden"] = true.into();
    assert!(drawing_of_another_track(Some(&hidden), "face"));
    let one_track = serde_json::json!({ "cels": { "0": "face" } });
    assert!(!drawing_of_another_track(Some(&one_track), "face"));
    assert!(!drawing_of_another_track(None, "face"));
}

#[test]
fn a_pen_stroke_is_refused_only_while_the_artists_own_track_is_hidden() {
    let timeline = |active: &str| {
        serde_json::json!({
            "cels": { "0": "face" }, "activeTrackId": active,
            "tracks": [{ "id": "mouth", "cels": { "0": "mouth" } }],
        })
    };
    let refused = |t: &serde_json::Value, layer: &str| super::hidden_track_refuses_stroke(Some(t), layer);
    // Undo of a timing step can bring the track back without the active layer: the pen still works
    // on the drawing the artist sees.
    assert!(!refused(&timeline("main"), "mouth"));
    assert!(!refused(&timeline("mouth"), "face"));
    // The empty hidden track gets no new drawing, and the stroke must not land elsewhere.
    let mut hidden = timeline("mouth");
    hidden["tracks"][0]["hidden"] = true.into();
    assert!(refused(&hidden, "face"));
    assert!(!refused(&hidden, "scenery"));
    let mut main_hidden = timeline("main");
    main_hidden["mainTrackHidden"] = true.into();
    assert!(refused(&main_hidden, "mouth"));
    assert!(!refused(&main_hidden, "face"));
}
