use crate::{native_docs, native_engine};
use ink_engine::{Document, DocumentMetaSnapshot, LayerNodeMeta, RectI32, SparseLayerGrid, TileFormat};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Patch {
    layer_id: String,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

#[derive(Deserialize)]
struct LayerCopy {
    from: String,
    to: String,
}

#[derive(Deserialize)]
struct Timing {
    before: serde_json::Value,
    after: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LayerEdit {
    layers: Vec<LayerNodeMeta>,
    active_layer_id: Option<String>,
    history_label: String,
    replacements: Vec<Patch>,
    timeline: Option<Timing>,
    /// New layers that start with another layer's pixels.
    #[serde(default)]
    copies: Vec<LayerCopy>,
    /// The artist's own edit, which must not be dropped because a stroke has just begun.
    #[serde(default)]
    by_artist: bool,
}

fn apply(doc: &mut Document, edit: LayerEdit, mut pixels: &[u8]) -> Result<(), String> {
    let incoming: HashMap<_, _> = edit.layers.iter().map(|l| (l.id.as_str(), l)).collect();
    if incoming.len() != edit.layers.len()
        || edit.active_layer_id.as_ref().is_some_and(|id| !incoming.contains_key(id.as_str()))
    {
        return Err("Invalid layer list or active layer".into());
    }
    // Build replacement grids off-document. Clear the paint only once per layer,
    // preserving its mask and any chunks already written by this edit.
    let mut staged = HashMap::new();
    for LayerCopy { from, to } in edit.copies {
        if !incoming.contains_key(to.as_str()) || doc.layer(&to).is_some() {
            return Err("A copy needs a new layer".into());
        }
        let source = doc.layer(&from).ok_or("Unknown layer to copy")?;
        staged.insert(to, source.grid.clone_cow());
    }
    for patch in edit.replacements {
        let meta = incoming.get(patch.layer_id.as_str()).ok_or("Unknown replacement layer")?;
        let size = (patch.width as usize)
            .checked_mul(patch.height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or("Invalid layer dimensions")?;
        if size > pixels.len() || (patch.width == 0) != (patch.height == 0) {
            return Err("Invalid layer pixel data".into());
        }
        let grid = staged.entry(patch.layer_id).or_insert_with(|| {
            let mut grid = doc.layer(&meta.id)
                .map(|layer| layer.grid.clone_cow())
                .unwrap_or_else(|| SparseLayerGrid::new(TileFormat::Color32Bit));
            grid.clear_raster();
            if meta.has_mask && !grid.has_mask {
                grid.init_mask(255);
            }
            grid
        });
        if size != 0 {
            let rect = RectI32::new(patch.x, patch.y, patch.width, patch.height);
            grid.write_rgba8_rect(&pixels[..size], rect, meta.mono_threshold.unwrap_or(128), None)?;
            pixels = &pixels[size..];
        }
    }
    if !pixels.is_empty() {
        return Err("Unexpected trailing layer pixels".into());
    }
    let before = doc.layers.iter().map(|l| l.meta.clone()).collect();
    let old_grids = doc.layers.iter()
        .filter(|l| !incoming.contains_key(l.meta.id.as_str()) || staged.contains_key(&l.meta.id))
        .map(|l| (l.meta.id.clone(), l.grid.clone_cow()))
        .collect();
    let active = doc.active_layer_id.clone();
    doc.sync_layers_metadata(edit.layers, edit.active_layer_id);
    let mut new_grids = Vec::with_capacity(staged.len());
    for layer in &mut doc.layers {
        if let Some(grid) = staged.remove(&layer.meta.id) {
            new_grids.push((layer.meta.id.clone(), grid.clone_cow()));
            layer.grid = grid;
        }
    }
    doc.record_tree_history(
        "layer", edit.history_label, doc.active_layer_id.clone(),
        before, active, old_grids, new_grids, vec![], None,
    );
    if let Some(timing) = edit.timeline {
        let entry = doc.history.entries_mut().last_mut().expect("recorded layer edit");
        entry.meta.action_type = "animation".into();
        entry.document_state_delta = Some(serde_json::json!({
            "beforeAnimationTimeline": timing.before,
            "afterAnimationTimeline": timing.after,
        }));
        doc.animation_timeline = Some(if timing.after.is_null() {
            serde_json::json!({"disabled": true})
        } else {
            timing.after
        });
    }
    Ok(())
}

pub fn commit(doc_id: &str, body: &[u8]) -> Result<DocumentMetaSnapshot, String> {
    let header: [u8; 4] = body.get(..4).ok_or("Missing layer header")?.try_into().unwrap();
    let len = u32::from_le_bytes(header) as usize;
    let data = &body[4..];
    let edit = serde_json::from_slice(data.get(..len).ok_or("Truncated layer header")?)
        .map_err(|e| format!("Invalid layer edit: {e}"))?;
    let edit: LayerEdit = edit;
    let by_artist = edit.by_artist;
    if by_artist {
        native_engine::barrier_flush_active_stroke(true)?;
    }
    let docs = native_docs::documents_handle();
    let snapshot = {
        let mut mgr = docs.write();
        if !by_artist && (native_engine::is_stroke_active() || mgr.active_document_id() != Some(doc_id)) {
            return Err("The artist is drawing or switched tabs. Nothing was changed; try again.".into());
        }
        let doc = mgr.get_document_mut(doc_id).ok_or("Document not found")?;
        apply(doc, edit, &data[len..])?;
        let snapshot = doc.snapshot_meta();
        let _ = mgr.enforce_memory_budget();
        snapshot
    };
    native_engine::sync_active_document();
    Ok(snapshot)
}

#[cfg(test)]
#[path = "native_layers_tests.rs"]
mod tests;
