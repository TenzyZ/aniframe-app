//! A project with more than 240 frames must open here and be refused by Aniframe 0.2.0, which
//! would silently drop the drawings after frame 240 and lose them on save.

use super::*;

const NEEDS_NEWER: &str = "This project needs Aniframe 0.3 or newer";

/// Aniframe 0.2.0's manifest, exactly as its reader declares it (commit 118615a).
#[allow(dead_code)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OldManifest {
    format: String,
    app: String,
    version: String,
    tile_size: usize,
    name: String,
    dimensions: CanvasDimensions,
    color_mode: CanvasColorMode,
    layers: Vec<LayerNodeMeta>,
    #[serde(default)]
    layer_formats: HashMap<String, TileFormat>,
    #[serde(default)]
    layer_tile_keys: HashMap<String, String>,
    #[serde(default)]
    masks_meta: HashMap<String, MaskManifestMeta>,
    #[serde(default)]
    perspective_ruler: Option<serde_json::Value>,
    #[serde(default)]
    straight_ruler: Option<serde_json::Value>,
    #[serde(default)]
    animation_timeline: Option<serde_json::Value>,
    #[serde(default)]
    timelapse: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    canvas_texture: Option<CanvasTextureConfig>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tone_textures: Vec<ToneTextureManifestEntry>,
    #[serde(default)]
    work_time_ms: u64,
    #[serde(default)]
    preview: Option<PreviewManifestRef>,
    #[serde(default)]
    saved_at: u64,
}

fn timeline(total_frames: u32, cel_frames: &[u32]) -> serde_json::Value {
    let cels: serde_json::Map<String, serde_json::Value> = cel_frames
        .iter()
        .map(|f| (f.to_string(), serde_json::json!("layer-bg")))
        .collect();
    serde_json::json!({ "fps": 24, "totalFrames": total_frames, "currentFrame": 0, "cels": cels })
}

fn save(timeline: serde_json::Value) -> Vec<u8> {
    let size = CanvasDimensions { width: 64, height: 64, dpi: 72 };
    let mut doc = Document::new_blank("long", "Long", size, CanvasColorMode::Color, "#ffffff", 60.0, 10);
    doc.animation_timeline = Some(timeline);
    serialize_ink_document(&doc, 1, None).unwrap().bytes
}

fn manifest(zip: &[u8]) -> Vec<u8> {
    let entries = parse_zip_directory(zip).unwrap();
    let entry = entries.iter().find(|e| e.name == "manifest.json").unwrap();
    inflate_zip_entry(entry, MAX_MANIFEST_BYTES).unwrap()
}

/// A project holding only this manifest, which is all the checks before the tiles read.
fn project(manifest: &serde_json::Value) -> Vec<u8> {
    let mut writer = StreamingZipWriter::new(Vec::<u8>::new());
    let bytes = serde_json::to_vec(manifest).unwrap();
    writer.write_entry(prepare_zip_entry("manifest.json".to_string(), &bytes, Some(6)).unwrap()).unwrap();
    writer.finish().unwrap().0
}

fn open(zip: &[u8]) -> Result<Document, String> {
    parse_ink_document(zip, "reopened", "Long.ink", 10)
}

#[test]
fn a_480_frame_project_opens_with_every_drawing() {
    let long = timeline(480, &[0, 240, 479]);
    let reopened = open(&save(long.clone())).unwrap();
    assert_eq!(reopened.animation_timeline, Some(long));
}

#[test]
fn aniframe_0_2_0_refuses_a_project_it_would_damage_and_says_why() {
    // Too long, or a drawing it would not keep, however long the timeline says it is.
    for long in [timeline(241, &[0]), timeline(240, &[0, 240])] {
        let error = serde_json::from_slice::<OldManifest>(&manifest(&save(long))).unwrap_err().to_string();
        assert!(error.contains(&format!("invalid type: string \"{NEEDS_NEWER}\"")), "{error}");
    }
    let written: serde_json::Value = serde_json::from_slice(&manifest(&save(timeline(480, &[0])))).unwrap();
    assert_eq!(written["requires"], serde_json::json!(["long-timeline"]));
}

#[test]
fn a_240_frame_project_is_written_as_before() {
    let zip = save(timeline(240, &[0, 239]));
    let bytes = manifest(&zip);
    assert_eq!(serde_json::from_slice::<OldManifest>(&bytes).unwrap().tile_size, TILE_SIZE);
    let written: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert!(written.get("requires").is_none());
    assert!(open(&zip).is_ok());
}

#[test]
fn shortening_a_long_project_removes_the_guard() {
    let mut reopened = open(&save(timeline(480, &[0]))).unwrap();
    reopened.animation_timeline = Some(timeline(24, &[0]));
    let saved = serialize_ink_document(&reopened, 1, None).unwrap().bytes;
    assert!(serde_json::from_slice::<OldManifest>(&manifest(&saved)).is_ok());
}

#[test]
fn a_feature_this_version_does_not_know_is_refused_by_name() {
    let mut newer: serde_json::Value = serde_json::from_slice(&manifest(&save(timeline(24, &[0])))).unwrap();
    newer["requires"] = serde_json::json!(["long-timeline", "audio-tracks"]);
    let error = open(&project(&newer)).err().expect("an unknown requirement must be refused");
    assert!(error.contains("audio-tracks") && error.contains("newer version of Aniframe"), "{error}");

    newer["requires"] = serde_json::json!([]);
    newer["tileSize"] = serde_json::json!("sixty");
    let error = open(&project(&newer)).err().expect("a tile size that is not a number must be refused");
    assert!(error.contains("tileSize"), "{error}");
}

/// Saves a short animation with or without each feature an older app would lose, and checks the guard.
fn saved_with(long: bool, tracks: bool, vector: bool) -> (Vec<u8>, serde_json::Value) {
    let size = CanvasDimensions { width: 64, height: 64, dpi: 72 };
    let mut doc = Document::new_blank("f", "F", size, CanvasColorMode::Color, "#ffffff", 60.0, 10);
    let mut animation = timeline(if long { 480 } else { 24 }, &[0]);
    if tracks {
        animation["tracks"] = serde_json::json!([{ "id": "mouth", "name": "Mouth", "cels": { "0": "layer-1" } }]);
    }
    doc.animation_timeline = Some(animation);
    let mut lines = LayerNodeMeta::new_raster("lines", "Lines");
    lines.layer_type = crate::document::LayerType::Vector;
    let strokes = if vector { serde_json::json!([{ "id": "a", "knots": [{ "x": 1, "y": 1 }] }]) } else { serde_json::json!([]) };
    lines.vector_strokes = Some(serde_json::from_value(strokes).unwrap());
    doc.add_layer(lines, Some(0), false, false);
    let zip = serialize_ink_document(&doc, 1, None).unwrap().bytes;
    let written = serde_json::from_slice(&manifest(&zip)).unwrap();
    (zip, written)
}

#[test]
fn each_feature_an_older_app_would_lose_is_named_and_refused_by_it() {
    for (long, tracks, vector, names) in [
        (true, false, false, vec!["long-timeline"]),
        (false, true, false, vec!["animation-tracks"]),
        (false, false, true, vec!["vector-layers"]),
        (true, true, true, vec!["long-timeline", "animation-tracks", "vector-layers"]),
    ] {
        let (zip, written) = saved_with(long, tracks, vector);
        assert_eq!(written["requires"], serde_json::json!(names));
        let error = serde_json::from_slice::<OldManifest>(&manifest(&zip)).unwrap_err().to_string();
        assert!(error.contains(NEEDS_NEWER), "{error}");
        open(&zip).unwrap();
    }
}

#[test]
fn a_one_track_project_has_no_guard_even_with_an_empty_track_list_or_vector_layer() {
    let (zip, written) = saved_with(false, false, false);
    assert!(written.get("requires").is_none());
    assert_eq!(written["tileSize"], serde_json::json!(TILE_SIZE));
    open(&zip).unwrap();
    let mut empty = timeline(24, &[0]);
    empty["tracks"] = serde_json::json!([]);
    assert!(serde_json::from_slice::<OldManifest>(&manifest(&save(empty))).is_ok());
}

#[test]
fn a_drawing_late_on_an_extra_track_counts_as_a_long_timeline() {
    let mut late = timeline(24, &[0]);
    late["tracks"] = serde_json::json!([{ "id": "mouth", "name": "Mouth", "cels": { "240": "layer-bg" } }]);
    let written: serde_json::Value = serde_json::from_slice(&manifest(&save(late))).unwrap();
    assert_eq!(written["requires"], serde_json::json!(["long-timeline", "animation-tracks"]));
}

#[test]
fn pixels_an_agent_writes_come_back_exactly_after_saving() {
    let size = CanvasDimensions { width: 64, height: 64, dpi: 72 };
    let mut doc = Document::new_blank("px", "Px", size, CanvasColorMode::Color, "#ffffff", 60.0, 10);
    let layer = doc.active_layer_id.clone().unwrap();
    let rect = RectI32::new(3, 5, 2, 2);
    // Barely visible, half transparent, fully transparent and nearly opaque.
    let written = vec![200, 100, 50, 3, 1, 2, 3, 128, 9, 8, 7, 0, 255, 255, 255, 254];
    doc.ingest_dirty_rect(&layer, rect, &written, false, true, "raster", "Agent", None, None, None).unwrap();
    let read = |d: &Document| d.layer(&layer).unwrap().grid.read_rgba8_rect(rect, false, None).unwrap();
    assert_eq!(read(&doc), written);
    let reopened = open(&serialize_ink_document(&doc, 1, None).unwrap().bytes).unwrap();
    assert_eq!(read(&reopened), written);
}

#[test]
fn the_saved_preview_shows_the_drawings_of_the_playheads_frame_on_every_visible_track() {
    let size = CanvasDimensions { width: 64, height: 64, dpi: 72 };
    let mut doc = Document::new_blank("p", "P", size, CanvasColorMode::Color, "transparent", 60.0, 10);
    // Each drawing paints its own pixel: two faces, a mouth, and one on a hidden track.
    for (at, id) in ["face-1", "face-2", "mouth", "guide"].into_iter().enumerate() {
        doc.add_layer(LayerNodeMeta::new_raster(id, id), Some(0), false, false);
        let rect = RectI32::new(at as i32 * 8, 0, 1, 1);
        doc.ingest_dirty_rect(id, rect, &[255, 0, 0, 255], false, true, "raster", "Paint", None, None, None).unwrap();
    }
    doc.animation_timeline = Some(serde_json::json!({
        "fps": 12, "totalFrames": 4, "currentFrame": 1, "cels": { "0": "face-1", "1": "face-1", "2": "face-2" },
        "tracks": [
            { "id": "mouth", "name": "Mouth", "cels": { "1": "mouth" } },
            { "id": "guide", "name": "Guide", "cels": { "1": "guide" }, "hidden": true },
        ],
    }));
    let zip = serialize_ink_document(&doc, 1, None).unwrap().bytes;
    let entries = parse_zip_directory(&zip).unwrap();
    let preview = entries.iter().find(|e| e.name == "preview.png").unwrap();
    let (width, _, rgba) = png_codec::decode_png_rgba8(&inflate_zip_entry(preview, 1 << 20).unwrap()).unwrap();
    assert_eq!(width, 64);
    // Painted pixels are red on the white of the preview.
    let painted = |at: usize| rgba[at * 8 * 4 + 1] == 0;
    assert_eq!([painted(0), painted(1), painted(2), painted(3)], [true, false, true, false]);
    let (_, _, recovery) = crate::io::wal::encode_document_checkpoint(&doc, None).unwrap();
    let (_, _, recovered_rgba) = png_codec::decode_png_rgba8(&recovery).unwrap();
    assert!(recovered_rgba == rgba, "recovery and saved preview should show the same drawings");
    // The document itself keeps every layer as the artist set it.
    assert!(doc.layers.iter().all(|l| l.meta.visible));
}

/// Every stroke is kept in the manifest, about 40 MB for a full vector layer. Padded names reach
/// the same size without building 400,000 points.
#[test]
fn a_project_with_two_full_vector_layers_of_manifest_opens_again() {
    let size = CanvasDimensions { width: 64, height: 64, dpi: 72 };
    let mut doc = Document::new_blank("v", "V", size, CanvasColorMode::Color, "#ffffff", 60.0, 10);
    let name = "x".repeat(33 << 20);
    for id in ["lines", "more-lines"] {
        let mut meta = LayerNodeMeta::new_raster(id, id);
        meta.layer_type = LayerType::Vector;
        let strokes = serde_json::json!([{ "id": "a", "name": name, "knots": [{ "x": -100.0, "y": -100.0 }] }]);
        meta.vector_strokes = Some(serde_json::from_value(strokes).unwrap());
        doc.add_layer(meta, Some(0), false, false);
    }
    let zip = serialize_ink_document(&doc, 1, None).unwrap().bytes;
    let reopened = open(&zip).unwrap();
    assert_eq!(reopened.layer("more-lines").unwrap().meta.vector_strokes.as_ref().unwrap().len(), 1);
}
