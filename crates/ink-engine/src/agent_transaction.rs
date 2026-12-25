//! Pixel-only agent transactions. Rendering never borrows the live document mutably.
use crate::agent_strokes::{
    check_agent_paint_target, commit_agent_strokes, parse_hex_color, render_agent_strokes,
    validate_agent_strokes, AgentPoint, AgentStroke, MAX_AGENT_DABS, MAX_AGENT_DAB_AREA,
};
use crate::cpu::stroke::CpuTipStore;
use crate::document::{CanvasDimensions, Document};
use crate::memory::ScratchBackend;
use crate::tiles::{allocate_tile_version, CowTileDelta, TileCoord, TileKind};
use crate::tools::{
    commit_shape_to_document, lasso_fill_document, rasterize_bezier_path, BezierPathParams,
    LassoFillParams, RetouchKind, RetouchSession, RetouchSettings, RetouchStepParams, ShapeParams,
};
use std::collections::{BTreeMap, BTreeSet, HashMap};

const MAX_STEPS: usize = 40;
// Each distinct 256x256 RGBA tile can retain another 256 KiB until publication.
const MAX_CHANGED_TILES: usize = 1024;

/// Same key as the MCP editor bridge, including the entry ID when the history ring is full.
pub fn history_key(doc: &Document) -> String {
    let index = doc.history.index();
    let entries = doc.history.entries();
    let id = entries
        .get(index as usize)
        .map_or("", |e| e.meta.id.as_str());
    format!("{index}:{id}:{}", entries.len())
}

#[derive(PartialEq)]
struct Target {
    version: u64,
    parent: Option<String>,
    alpha_locked: Option<bool>,
    mono_threshold: Option<u8>,
}

#[derive(PartialEq)]
pub(crate) struct PaintGuard {
    doc_id: String,
    dimensions: CanvasDimensions,
    history: String,
    cels: Option<serde_json::Value>,
    targets: BTreeMap<String, Target>,
}

impl PaintGuard {
    pub(crate) fn capture<'a>(
        doc: &Document,
        ids: impl IntoIterator<Item = &'a str>,
    ) -> Result<Self, String> {
        let mut targets = BTreeMap::new();
        for id in ids {
            if targets.contains_key(id) {
                continue;
            }
            check_agent_paint_target(doc, id)?;
            let layer = doc.layer(id).ok_or("Layer not found")?;
            targets.insert(
                id.to_owned(),
                Target {
                    version: layer.grid.layer_version,
                    parent: layer.meta.parent_id.clone(),
                    alpha_locked: layer.meta.alpha_locked,
                    mono_threshold: layer.meta.mono_threshold,
                },
            );
        }
        Ok(Self {
            doc_id: doc.id.clone(),
            dimensions: doc.dimensions,
            history: history_key(doc),
            // Scrubbing, selecting another layer and renaming a track are not edits.
            cels: doc.animation_timeline.as_ref().map(|t| {
                let extra = t["tracks"].as_array().into_iter().flatten();
                std::iter::once(&t["cels"]).chain(extra.map(|track| &track["cels"])).cloned().collect()
            }),
            targets,
        })
    }

    pub(crate) fn validate(&self, doc: &Document) -> Result<(), String> {
        let current = Self::capture(doc, self.targets.keys().map(String::as_str))?;
        if self != &current {
            return Err("The document changed while drawing; nothing was applied".into());
        }
        Ok(())
    }
}

pub enum PaintOperation {
    Strokes(String, Vec<AgentStroke>),
    Shape(ShapeParams),
    Path(BezierPathParams),
    Polygon(LassoFillParams),
    Retouch(String, RetouchSettings, Vec<AgentPoint>),
}

fn valid_pair([x, y]: [f32; 2]) -> bool {
    x.abs() <= 32768.0 && y.abs() <= 32768.0
}

impl PaintOperation {
    fn preflight(&self, doc: &Document) -> Result<&str, String> {
        let valid_style = |width: f32, opacity: f32| {
            (1.0..=256.0).contains(&width) && (0.0..=1.0).contains(&opacity)
        };
        let layer = match self {
            Self::Strokes(id, strokes) => {
                validate_agent_strokes(strokes, doc.dimensions.width, doc.dimensions.height)?;
                return Ok(id);
            }
            Self::Shape(p) => {
                if !valid_pair(p.start)
                    || !valid_pair(p.end)
                    || !valid_style(p.stroke_width, p.opacity)
                    || !(3..=32).contains(&p.polygon_sides)
                    || !(0.0..=4096.0).contains(&p.corner_radius)
                    || !(0.1..=0.95).contains(&p.star_inner_ratio)
                    || parse_hex_color(&p.stroke_color).is_none()
                    || parse_hex_color(&p.fill_color).is_none()
                {
                    return Err("Invalid shape".into());
                }
                p.layer_id.as_deref()
            }
            Self::Path(p) => {
                if !(2..=256).contains(&p.anchors.len())
                    || !valid_style(p.stroke_width, p.opacity)
                    || parse_hex_color(&p.stroke_color).is_none()
                    || p.fill_color
                        .as_ref()
                        .is_some_and(|c| parse_hex_color(c).is_none())
                    || p.anchors.iter().any(|a| {
                        !valid_pair([a.x, a.y])
                            || !a.handle_in.is_none_or(valid_pair)
                            || !a.handle_out.is_none_or(valid_pair)
                    })
                {
                    return Err("Invalid path".into());
                }
                p.layer_id.as_deref()
            }
            Self::Polygon(p) => {
                if !(3..=1024).contains(&p.points.len())
                    || !p.points.iter().copied().all(valid_pair)
                    || !(0.0..=1.0).contains(&p.opacity)
                    || parse_hex_color(&p.color).is_none()
                {
                    return Err("Invalid fill polygon".into());
                }
                p.layer_id.as_deref()
            }
            Self::Retouch(id, settings, points) => {
                if !(1..=512).contains(&points.len())
                    || !(3.0..=512.0).contains(&settings.size)
                    || !(0.01..=1.0).contains(&settings.strength)
                    || !(0.0..=1.0).contains(&settings.hardness)
                    || matches!(settings.kind, RetouchKind::CloneStamp | RetouchKind::Heal)
                    || points.iter().any(|p| {
                        !valid_pair([p.x as f32, p.y as f32]) || !(0.0..=1.0).contains(&p.pressure)
                    })
                {
                    return Err("Invalid retouch stroke".into());
                }
                let size = f64::from(settings.size);
                let spacing = (size * 0.14).max(1.5);
                let dabs = 1.0
                    + points
                        .windows(2)
                        .map(|p| ((p[1].x - p[0].x).hypot(p[1].y - p[0].y) / spacing).ceil())
                        .sum::<f64>();
                if dabs > MAX_AGENT_DABS as f64 || dabs * size * size > MAX_AGENT_DAB_AREA {
                    return Err("Retouch stroke is too large; split it".into());
                }
                return Ok(id);
            }
        };
        layer.ok_or_else(|| "An explicit paint target is required".to_string())
    }

    fn render(
        self,
        doc: &mut Document,
        tips: &mut CpuTipStore,
        scratch: Option<&dyn ScratchBackend>,
    ) -> Result<(), String> {
        match self {
            Self::Strokes(id, strokes) => {
                let rendered = render_agent_strokes(doc, &id, &strokes, tips, scratch)?;
                commit_agent_strokes(doc, rendered, "Agent Strokes")?;
            }
            Self::Shape(p) => {
                commit_shape_to_document(doc, &p, scratch)?;
            }
            Self::Path(p) => {
                rasterize_bezier_path(doc, &p, scratch)?;
            }
            Self::Polygon(p) => {
                lasso_fill_document(doc, &p, scratch)?;
            }
            Self::Retouch(id, settings, points) => {
                let mut session = RetouchSession::default();
                // Keep sparse input below the 64-dab limit per retouch event, as in the editor.
                let max_step = (f64::from(settings.size) * 0.14).max(1.5) * 48.0;
                for (i, to) in points.iter().enumerate() {
                    let from = &points[i.saturating_sub(1)];
                    let distance = (to.x - from.x).hypot(to.y - from.y);
                    let count = (distance / max_step).ceil().max(1.0) as usize;
                    for n in 1..=count {
                        let t = n as f64 / count as f64;
                        let step = RetouchStepParams {
                            x: (from.x + (to.x - from.x) * t) as f32,
                            y: (from.y + (to.y - from.y) * t) as f32,
                            pressure: (from.pressure + (to.pressure - from.pressure) * t as f32)
                                .max(0.05),
                            settings: settings.clone(),
                            clone_source: None,
                        };
                        if !session.is_active() {
                            session.begin_on_layer(doc, &id, &step, scratch)?;
                        }
                        session.apply_step(doc, &step, scratch)?;
                    }
                }
                session.commit(doc);
            }
        }
        Ok(())
    }
}

pub struct PaintBatch {
    guard: PaintGuard,
    snapshot: Document,
    operations: Vec<PaintOperation>,
}

impl PaintBatch {
    pub fn begin(
        doc: &Document,
        expected: &str,
        operations: Vec<PaintOperation>,
    ) -> Result<Self, String> {
        if !(1..=MAX_STEPS).contains(&operations.len()) {
            return Err("A paint transaction needs 1 to 40 steps".into());
        }
        if history_key(doc) != expected {
            return Err("The document history changed before drawing".into());
        }
        let targets = operations
            .iter()
            .enumerate()
            .map(|(i, op)| {
                op.preflight(doc)
                    .map_err(|e| format!("Step {}: {e}", i + 1))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let guard = PaintGuard::capture(doc, targets)?;
        Ok(Self {
            guard,
            snapshot: doc.clone_cow_snapshot_for_tool(),
            operations,
        })
    }

    pub fn render(
        mut self,
        tips: &mut CpuTipStore,
        scratch: Option<&dyn ScratchBackend>,
        mut check_access: impl FnMut() -> Result<(), String>,
    ) -> Result<StagedPaint, String> {
        let mut tiles = HashMap::<(String, TileCoord), CowTileDelta>::new();
        for (i, op) in self.operations.into_iter().enumerate() {
            check_access()?;
            op.render(&mut self.snapshot, tips, scratch)
                .map_err(|e| format!("Step {}: {e}", i + 1))?;
            // Drain immediately: the snapshot's small history can evict entries mid-batch.
            // Repeated edits of a tile keep only its first before and last after.
            if let Some(entry) = self.snapshot.history.entries_mut().last_mut() {
                for delta in entry.tile_deltas.drain(..) {
                    if delta.kind != TileKind::Raster
                        || !self.guard.targets.contains_key(&delta.layer_id)
                    {
                        return Err("Unexpected batch paint target".into());
                    }
                    let key = (delta.layer_id.clone(), delta.coord);
                    if let Some(existing) = tiles.get_mut(&key) {
                        existing.after = delta.after;
                    } else {
                        tiles.insert(key, delta);
                    }
                }
            }
            if tiles.len() > MAX_CHANGED_TILES {
                return Err("Too many changed tiles; split the batch".into());
            }
        }
        Ok(StagedPaint {
            guard: self.guard,
            deltas: tiles.into_values().collect(),
        })
    }
}

pub struct StagedPaint {
    guard: PaintGuard,
    deltas: Vec<CowTileDelta>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaintReceipt {
    pub modified: bool,
    pub entry_id: Option<String>,
    pub changed_layer_ids: Vec<String>,
}

impl StagedPaint {
    /// Called with exclusive document access. All fallible checks precede the first pixel write.
    pub fn commit(self, doc: &mut Document) -> Result<PaintReceipt, String> {
        self.guard.validate(doc)?;
        let ids: BTreeSet<_> = self.deltas.iter().map(|d| d.layer_id.clone()).collect();
        for delta in &self.deltas {
            let layer = doc
                .layer_mut(&delta.layer_id)
                .expect("validated paint target");
            layer.grid.apply_delta(delta, false);
        }
        let entry_id = ids.first().and_then(|id| {
            doc.record_stroke_deltas(
                id,
                "brush",
                "Agent Paint",
                self.deltas,
                Some("local".into()),
                Some(format!("agent-{}", allocate_tile_version())),
            )
        });
        Ok(PaintReceipt {
            modified: entry_id.is_some(),
            entry_id,
            changed_layer_ids: ids.into_iter().collect(),
        })
    }
}
