use super::*;
use crate::agent_transaction::{history_key, PaintBatch, PaintOperation};
use crate::document::{CanvasColorMode, CanvasDimensions, LayerNodeMeta};
use crate::tools::{LassoFillParams, RetouchKind, RetouchSettings};

fn setup() -> (Document, String, Vec<AgentStroke>) {
    let mut doc = Document::new_blank(
        "doc",
        "Transaction",
        CanvasDimensions {
            width: 64,
            height: 64,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "transparent",
        60.0,
        2,
    );
    let ink = doc.active_layer_id.clone().unwrap();
    doc.add_layer(LayerNodeMeta::new_raster("cel", "Cel"), None, false, false);
    let strokes = vec![AgentStroke {
        size: 10.0,
        points: vec![AgentPoint {
            x: 20.0,
            y: 20.0,
            pressure: 1.0,
        }],
        ..Default::default()
    }];
    (doc, ink, strokes)
}

#[test]
fn agent_transaction_preserves_intervening_artist_history() {
    let (mut doc, ink, strokes) = setup();
    let rendered =
        render_agent_strokes(&doc, &ink, &strokes, &mut CpuTipStore::new(), None).unwrap();
    doc.add_layer(
        LayerNodeMeta::new_raster("artist", "Artist"),
        None,
        false,
        true,
    );
    let before = doc.history.index();
    assert!(commit_agent_strokes(&mut doc, rendered, "Agent").is_err());
    assert_eq!(doc.history.index(), before);
    assert!(doc.layer("artist").is_some());
    assert!(doc.layer(&ink).unwrap().grid.tiles.is_empty());
}

#[test]
fn agent_transaction_targets_an_inactive_cel_without_selecting_it() {
    let (mut doc, ink, strokes) = setup();
    let rendered =
        render_agent_strokes(&doc, "cel", &strokes, &mut CpuTipStore::new(), None).unwrap();
    assert!(commit_agent_strokes(&mut doc, rendered, "Agent")
        .unwrap()
        .is_some());
    assert_eq!(doc.active_layer_id.as_deref(), Some(ink.as_str()));
    assert!(doc.layer(&ink).unwrap().grid.tiles.is_empty());
    assert!(!doc.layer("cel").unwrap().grid.tiles.is_empty());
}

fn fill(id: &str, color: &str) -> PaintOperation {
    PaintOperation::Polygon(LassoFillParams {
        layer_id: Some(id.into()),
        color: color.into(),
        points: vec![[1.0, 1.0], [55.0, 1.0], [1.0, 55.0]],
        opacity: 1.0,
        anti_alias: true,
    })
}

fn pixel(doc: &Document, layer: &str) -> [u8; 4] {
    doc.layer(layer).unwrap().grid.get_pixel_rgba8(10, 10, None)
}

#[test]
fn agent_transaction_coalesces_overlapping_tiles_across_layers_in_one_undo() {
    let (mut doc, ink, _) = setup();
    let mut ops = vec![fill(&ink, "#ff0000"), fill("cel", "#00ff00")];
    for n in 0..15 {
        ops.push(fill(&ink, if n % 2 == 0 { "#0000ff" } else { "#ff0000" }));
    }
    let key = history_key(&doc);
    let staged = PaintBatch::begin(&doc, &key, ops)
        .unwrap()
        .render(&mut CpuTipStore::new(), None, || Ok(()))
        .unwrap();
    assert_eq!(history_key(&doc), key);
    assert_eq!(pixel(&doc, &ink)[3], 0);
    doc.active_layer_id = Some("cel".into());
    let receipt = staged.commit(&mut doc).unwrap();
    assert_eq!(doc.history.index(), 1);
    assert_eq!(
        receipt.entry_id.as_deref(),
        Some(doc.history.entries()[1].meta.id.as_str())
    );
    assert_eq!(doc.active_layer_id.as_deref(), Some("cel"));
    assert_eq!(pixel(&doc, &ink), [0, 0, 255, 255]);
    assert_eq!(pixel(&doc, "cel"), [0, 255, 0, 255]);
    doc.undo();
    assert_eq!(pixel(&doc, &ink)[3], 0);
    assert_eq!(pixel(&doc, "cel")[3], 0);
    doc.redo();
    assert_eq!(pixel(&doc, &ink), [0, 0, 255, 255]);
    assert_eq!(pixel(&doc, "cel"), [0, 255, 0, 255]);
}

#[test]
fn agent_transaction_retouch_binds_the_target_before_the_first_dab() {
    let (mut doc, ink, _) = setup();
    let op = PaintOperation::Retouch(
        "cel".into(),
        RetouchSettings {
            kind: RetouchKind::Sponge,
            sponge_mode: crate::tools::SpongeMode::Desaturate,
            size: 12.0,
            strength: 1.0,
            ..Default::default()
        },
        vec![AgentPoint {
            x: 10.0,
            y: 10.0,
            pressure: 1.0,
        }],
    );
    let staged = PaintBatch::begin(
        &doc,
        &history_key(&doc),
        vec![fill(&ink, "#ff0000"), fill("cel", "#ff0000"), op],
    )
    .unwrap()
    .render(&mut CpuTipStore::new(), None, || Ok(()))
    .unwrap();
    staged.commit(&mut doc).unwrap();
    assert_eq!(doc.active_layer_id.as_deref(), Some(ink.as_str()));
    assert_eq!(pixel(&doc, &ink), [255, 0, 0, 255]);
    let changed = pixel(&doc, "cel");
    assert!(changed[1] > 0 && changed[2] > 0);
    doc.undo();
    assert_eq!(pixel(&doc, "cel")[3], 0);
}

#[test]
fn agent_transaction_discards_partial_render_on_revocation_or_late_lock() {
    let (mut doc, ink, _) = setup();
    let key = history_key(&doc);
    let ops = || vec![fill(&ink, "#ff0000"), fill("cel", "#00ff00")];
    let mut checks = 0;
    let cancelled =
        PaintBatch::begin(&doc, &key, ops())
            .unwrap()
            .render(&mut CpuTipStore::new(), None, || {
                checks += 1;
                if checks == 2 {
                    Err("revoked".into())
                } else {
                    Ok(())
                }
            });
    assert!(cancelled.is_err());
    assert_eq!(checks, 2);
    let staged = PaintBatch::begin(&doc, &key, ops())
        .unwrap()
        .render(&mut CpuTipStore::new(), None, || Ok(()))
        .unwrap();
    doc.layer_mut("cel").unwrap().meta.locked = true;
    assert!(staged.commit(&mut doc).is_err());
    assert_eq!(history_key(&doc), key);
    assert_eq!(pixel(&doc, &ink)[3], 0);
    assert_eq!(pixel(&doc, "cel")[3], 0);
}

#[test]
fn agent_transaction_rejects_artist_edit_even_when_history_index_is_reused() {
    let (mut doc, ink, _) = setup();
    for n in 0..10 {
        let id = format!("artist-{n}");
        doc.add_layer(LayerNodeMeta::new_raster(&id, &id), None, false, true);
    }
    let key = history_key(&doc);
    let index = doc.history.index();
    let staged = PaintBatch::begin(&doc, &key, vec![fill(&ink, "#ff0000")])
        .unwrap()
        .render(&mut CpuTipStore::new(), None, || Ok(()))
        .unwrap();
    doc.add_layer(LayerNodeMeta::new_raster("last", "Last"), None, false, true);
    assert_eq!(doc.history.index(), index);
    let artist = history_key(&doc);
    assert_ne!(key, artist);
    assert!(staged.commit(&mut doc).is_err());
    assert!(PaintBatch::begin(&doc, &key, vec![fill(&ink, "#ff0000")]).is_err());
    assert_eq!(history_key(&doc), artist);
    assert_eq!(pixel(&doc, &ink)[3], 0);
}

#[test]
fn agent_transaction_notices_retiming_on_an_extra_track() {
    let (mut doc, ink, _) = setup();
    let timeline = |frame: &str, name: &str| {
        serde_json::json!({
            "currentFrame": 0, "cels": { "0": ink },
            "tracks": [{ "id": "mouth", "name": name, "cels": { frame: "cel" } }],
        })
    };
    doc.animation_timeline = Some(timeline("0", "Mouth"));
    let key = history_key(&doc);
    let staged = || {
        PaintBatch::begin(&doc, &key, vec![fill(&ink, "#ff0000")])
            .unwrap()
            .render(&mut CpuTipStore::new(), None, || Ok(()))
            .unwrap()
    };
    let (renamed, retimed) = (staged(), staged());

    doc.animation_timeline = Some(timeline("1", "Mouth"));
    assert!(retimed.commit(&mut doc).is_err());
    assert_eq!(pixel(&doc, &ink)[3], 0);
    // A track's name is not timing, as scrubbing is not.
    doc.animation_timeline = Some(timeline("0", "Lips"));
    renamed.commit(&mut doc).unwrap();
    assert_eq!(pixel(&doc, &ink)[3], 255);
}
