//! Agent strokes: real layer pixels, one undo step, and refusals that change nothing.

use crate::agent_strokes::*;
use crate::brush::{BrushTextureKind, NativeBrushConfig};
use crate::cpu::stroke::CpuTipStore;
use crate::document::{CanvasColorMode, CanvasDimensions, Document, LayerNodeMeta};
use crate::selection::SparseSelectionMask;

const RED: [u8; 3] = [208, 47, 65];

fn new_doc(w: u32, h: u32) -> (Document, String) {
    let doc = Document::new_blank(
        "agent",
        "Agent",
        CanvasDimensions {
            width: w,
            height: h,
            dpi: 72,
        },
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
        50,
    );
    let layer = doc.active_layer_id.clone().unwrap();
    (doc, layer)
}

fn line(
    color: [u8; 3],
    size: f32,
    opacity: f32,
    y: f64,
    x0: f64,
    x1: f64,
    pressure: f32,
) -> AgentStroke {
    let points = (0..=20)
        .map(|i| AgentPoint {
            x: x0 + (x1 - x0) * f64::from(i) / 20.0,
            y,
            pressure,
        })
        .collect();
    AgentStroke {
        color,
        size,
        opacity,
        points,
        ..Default::default()
    }
}

fn px(doc: &Document, layer: &str, x: i32, y: i32) -> [u8; 4] {
    doc.layer(layer).unwrap().grid.get_pixel_rgba8(x, y, None)
}

fn close(a: [u8; 4], b: [u8; 4]) -> bool {
    a.iter().zip(b.iter()).all(|(x, y)| x.abs_diff(*y) <= 2)
}

/// Rows painted (alpha > 0) in column `x`.
fn thickness(doc: &Document, layer: &str, x: i32, h: i32) -> usize {
    (0..h).filter(|&y| px(doc, layer, x, y)[3] > 0).count()
}

#[test]
fn agent_batch_paints_real_pixels_and_undoes_in_one_step() {
    let (mut doc, layer) = new_doc(300, 200);
    let start = doc.history.index();
    let batch = [
        line(RED, 12.0, 1.0, 50.0, 20.0, 280.0, 1.0),
        // Second stroke crosses the first and must paint over it.
        AgentStroke {
            color: [20, 90, 200],
            size: 8.0,
            opacity: 1.0,
            points: vec![
                AgentPoint {
                    x: 150.0,
                    y: 10.0,
                    pressure: 1.0,
                },
                AgentPoint {
                    x: 150.0,
                    y: 120.0,
                    pressure: 1.0,
                },
            ],
            ..Default::default()
        },
    ];
    let entry = paint_agent_strokes(&mut doc, &layer, &batch, "Agent strokes")
        .unwrap()
        .expect("pixels changed");
    assert_eq!(
        doc.history.index(),
        start + 1,
        "one undo step for the whole batch"
    );
    let last = doc.history.entries().last().unwrap();
    assert_eq!(last.meta.id, entry);
    assert_eq!(last.meta.layer_id.as_deref(), Some(layer.as_str()));
    assert_eq!(
        last.peer_id.as_deref(),
        Some("local"),
        "the artist's Undo must reach it"
    );
    assert!(last.stroke_id.as_deref().unwrap().starts_with("agent-"));
    assert!(doc.history.snapshot().can_undo);

    assert!(
        close(px(&doc, &layer, 60, 50), [208, 47, 65, 255]),
        "{:?}",
        px(&doc, &layer, 60, 50)
    );
    assert!(
        close(px(&doc, &layer, 150, 50), [20, 90, 200, 255]),
        "later stroke on top"
    );
    assert!(close(px(&doc, &layer, 150, 100), [20, 90, 200, 255]));
    assert_eq!(
        px(&doc, &layer, 60, 80)[3],
        0,
        "outside the stroke stays transparent"
    );
    assert_eq!(px(&doc, &layer, 5, 50)[3], 0, "before the stroke starts");
    let t = thickness(&doc, &layer, 60, 200);
    assert!((10..=16).contains(&t), "12 px brush painted {t} rows");

    doc.undo();
    assert_eq!(doc.history.index(), start);
    assert_eq!(px(&doc, &layer, 60, 50)[3], 0);
    assert_eq!(
        px(&doc, &layer, 150, 100)[3],
        0,
        "undo removes every stroke of the batch"
    );
    doc.redo();
    assert!(close(px(&doc, &layer, 60, 50), [208, 47, 65, 255]));
    assert!(close(px(&doc, &layer, 150, 100), [20, 90, 200, 255]));
}

#[test]
fn agent_pressure_and_opacity_shape_the_stroke() {
    let (mut doc, layer) = new_doc(256, 256);
    let batch = [
        line(RED, 40.0, 1.0, 60.0, 30.0, 220.0, 1.0),
        line(RED, 40.0, 1.0, 180.0, 30.0, 220.0, 0.25),
    ];
    paint_agent_strokes(&mut doc, &layer, &batch, "Pressure")
        .unwrap()
        .unwrap();
    let full = (0..120)
        .filter(|&y| px(&doc, &layer, 120, y)[3] > 0)
        .count();
    let light = (120..256)
        .filter(|&y| px(&doc, &layer, 120, y)[3] > 0)
        .count();
    assert!(full >= 36, "full pressure width {full}");
    assert!(
        light < full / 2,
        "quarter pressure is thinner: {light} vs {full}"
    );
    assert!(light > 0);

    let (mut doc, layer) = new_doc(128, 64);
    paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 16.0, 0.5, 32.0, 10.0, 118.0, 1.0)],
        "Half",
    )
    .unwrap()
    .unwrap();
    let p = px(&doc, &layer, 64, 32);
    assert!(p[3].abs_diff(128) <= 3, "half opacity alpha {}", p[3]);
    assert!(
        p[0].abs_diff(208) <= 3 && p[1].abs_diff(47) <= 3,
        "straight color kept: {p:?}"
    );
}

#[test]
fn agent_single_point_paints_a_dot() {
    let (mut doc, layer) = new_doc(64, 64);
    let dot = AgentStroke {
        color: [0, 0, 0],
        size: 10.0,
        opacity: 1.0,
        points: vec![AgentPoint {
            x: 32.0,
            y: 32.0,
            pressure: 1.0,
        }],
        ..Default::default()
    };
    paint_agent_strokes(&mut doc, &layer, &[dot], "Dot")
        .unwrap()
        .unwrap();
    assert!(close(px(&doc, &layer, 32, 32), [0, 0, 0, 255]));
    assert_eq!(px(&doc, &layer, 32, 45)[3], 0);
}

#[test]
fn agent_invisible_batch_records_no_history() {
    let (mut doc, layer) = new_doc(64, 64);
    let start = doc.history.index();
    let r = paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 8.0, 0.0, 32.0, 4.0, 60.0, 1.0)],
        "None",
    );
    assert_eq!(r, Ok(None));
    assert_eq!(doc.history.index(), start);
    assert_eq!(px(&doc, &layer, 32, 32)[3], 0);
}

#[test]
fn agent_invalid_batches_change_nothing() {
    let (mut doc, layer) = new_doc(100, 100);
    let ok = line(RED, 8.0, 1.0, 50.0, 10.0, 90.0, 1.0);
    let with = |f: &dyn Fn(&mut AgentStroke)| {
        let mut s = ok.clone();
        f(&mut s);
        vec![ok.clone(), s]
    };
    let cases: Vec<(&str, Vec<AgentStroke>)> = vec![
        ("empty", vec![]),
        ("too many strokes", vec![ok.clone(); MAX_AGENT_STROKES + 1]),
        ("too many points", {
            let mut s = ok.clone();
            s.points = vec![
                AgentPoint {
                    x: 1.0,
                    y: 1.0,
                    pressure: 1.0
                };
                MAX_AGENT_POINTS
            ];
            vec![ok.clone(), s]
        }),
        ("no points", with(&|s| s.points.clear())),
        ("NaN x", with(&|s| s.points[3].x = f64::NAN)),
        ("infinite y", with(&|s| s.points[3].y = f64::INFINITY)),
        ("x far off the canvas", with(&|s| s.points[3].x = 200.5)),
        ("y far above the canvas", with(&|s| s.points[3].y = -100.5)),
        ("pressure > 1", with(&|s| s.points[3].pressure = 1.5)),
        ("NaN pressure", with(&|s| s.points[3].pressure = f32::NAN)),
        ("size < 1", with(&|s| s.size = 0.5)),
        ("size > 256", with(&|s| s.size = 257.0)),
        ("NaN size", with(&|s| s.size = f32::NAN)),
        ("opacity > 1", with(&|s| s.opacity = 1.01)),
    ];
    let version = doc.layer(&layer).unwrap().grid.layer_version;
    let start = doc.history.index();
    for (name, batch) in cases {
        assert!(
            paint_agent_strokes(&mut doc, &layer, &batch, "x").is_err(),
            "{name} accepted"
        );
        assert_eq!(doc.history.index(), start, "{name}");
        assert_eq!(
            doc.layer(&layer).unwrap().grid.layer_version,
            version,
            "{name}"
        );
        assert_eq!(px(&doc, &layer, 50, 50)[3], 0, "{name} painted");
    }
    assert_eq!(parse_hex_color("#D02f41"), Some(RED));
    for bad in ["D02F41", "#D02F4", "#D02F411", "#G02F41", "#+1+2+3", ""] {
        assert_eq!(parse_hex_color(bad), None, "{bad}");
    }
}

#[test]
fn agent_work_is_bounded() {
    let (mut doc, layer) = new_doc(4000, 4000);
    let points = (0..2000)
        .map(|i| AgentPoint {
            x: if i % 2 == 0 { 0.0 } else { 4000.0 },
            y: 2000.0,
            pressure: 1.0,
        })
        .collect();
    let huge = AgentStroke {
        color: RED,
        size: 256.0,
        opacity: 1.0,
        points,
        ..Default::default()
    };
    let start = doc.history.index();
    let err = paint_agent_strokes(&mut doc, &layer, &[huge], "x").unwrap_err();
    assert!(err.contains("split"), "{err}");
    assert_eq!(doc.history.index(), start);
}

#[test]
fn agent_refuses_unsafe_targets() {
    let (mut doc, layer) = new_doc(64, 64);
    let s = [line(RED, 8.0, 1.0, 32.0, 4.0, 60.0, 1.0)];
    let start = doc.history.index();
    let bg = doc
        .layers
        .iter()
        .find(|l| l.meta.id != layer)
        .unwrap()
        .meta
        .id
        .clone();

    // The background is locked, and is not the active layer.
    assert!(paint_agent_strokes(&mut doc, &bg, &s, "x").is_err());
    assert!(paint_agent_strokes(&mut doc, "missing", &s, "x").is_err());

    doc.layer_mut(&layer).unwrap().meta.locked = true;
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("locked"));
    doc.layer_mut(&layer).unwrap().meta.locked = false;

    doc.layer_mut(&layer).unwrap().meta.visible = false;
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("hidden"));
    doc.layer_mut(&layer).unwrap().meta.visible = true;

    let mut folder = LayerNodeMeta::new_folder("folder", "Folder");
    folder.visible = false;
    doc.add_layer(folder, None, false, false);
    doc.layer_mut(&layer).unwrap().meta.parent_id = Some("folder".into());
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("hidden"));
    doc.layer_mut("folder").unwrap().meta.visible = true;
    doc.layer_mut("folder").unwrap().meta.locked = true;
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("locked"));
    doc.layer_mut("folder").unwrap().meta.locked = false;
    assert!(
        paint_agent_strokes(&mut doc, "folder", &s, "x").is_err(),
        "folders are not raster"
    );

    doc.selection = Some(SparseSelectionMask::new_all(64, 64));
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap_err()
        .contains("selection"));
    doc.selection = None;

    let other = doc.add_layer(
        LayerNodeMeta::new_raster("other", "Other"),
        None,
        false,
        false,
    );
    assert!(paint_agent_strokes(&mut doc, &other.id, &s, "x")
        .unwrap_err()
        .contains("active"));

    assert_eq!(doc.history.index(), start);
    assert_eq!(px(&doc, &layer, 32, 32)[3], 0);
    assert!(paint_agent_strokes(&mut doc, &layer, &s, "x")
        .unwrap()
        .is_some());
}

#[test]
fn agent_commit_refuses_a_layer_edited_after_rendering() {
    let (mut doc, layer) = new_doc(64, 64);
    let s = [line(RED, 8.0, 1.0, 32.0, 4.0, 60.0, 1.0)];
    let rendered = render_agent_strokes(&doc, &layer, &s, &mut CpuTipStore::new(), None).unwrap();
    assert!(rendered.touched_tiles() > 0);
    // A human edit lands between rendering and committing.
    doc.layer_mut(&layer)
        .unwrap()
        .grid
        .fill_solid_layer(64, 64, [0, 255, 0, 255]);
    let start = doc.history.index();
    let err = commit_agent_strokes(&mut doc, rendered, "x").unwrap_err();
    assert!(err.contains("changed"), "{err}");
    assert_eq!(doc.history.index(), start);
    assert_eq!(
        px(&doc, &layer, 32, 32),
        [0, 255, 0, 255],
        "the human edit is untouched"
    );
}

/// Scratch disk that serves `inner` or, when `fail` is set, refuses every read. Counts reads.
struct FlakyScratch {
    inner: crate::memory::InMemoryScratchBackend,
    fail: std::sync::atomic::AtomicBool,
    reads: std::sync::atomic::AtomicUsize,
}

impl crate::memory::ScratchBackend for FlakyScratch {
    fn init_session(&self, s: &str) -> Result<(), String> {
        self.inner.init_session(s)
    }
    fn write_tiles(
        &self,
        s: &str,
        tiles: Vec<crate::memory::ScratchTileWrite>,
    ) -> Result<usize, String> {
        self.inner.write_tiles(s, tiles)
    }
    fn read_tile(&self, s: &str, k: &str, tx: i32, ty: i32) -> Result<Vec<u8>, String> {
        self.read_tile_versioned(s, k, tx, ty, 0)
    }
    fn read_tile_versioned(
        &self,
        s: &str,
        k: &str,
        tx: i32,
        ty: i32,
        v: u64,
    ) -> Result<Vec<u8>, String> {
        use std::sync::atomic::Ordering;
        self.reads.fetch_add(1, Ordering::SeqCst);
        if self.fail.load(Ordering::SeqCst) {
            return Err("scratch disk unavailable".into());
        }
        self.inner.read_tile_versioned(s, k, tx, ty, v)
    }
    fn clear_session(&self, s: &str) -> Result<(), String> {
        self.inner.clear_session(s)
    }
}

/// A doc whose single tile holds a red line and is paged out to `scratch`.
fn doc_with_paged_tile(scratch: &FlakyScratch) -> (Document, String) {
    use crate::tiles::TileCoord;
    let (mut doc, layer) = new_doc(64, 64);
    paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 6.0, 1.0, 10.0, 4.0, 60.0, 1.0)],
        "setup",
    )
    .unwrap()
    .unwrap();
    let grid = &mut doc.layer_mut(&layer).unwrap().grid;
    let c = TileCoord::new(0, 0);
    let paged = grid.tiles[&c]
        .to_demoted_disk("s", &layer, c, scratch)
        .unwrap()
        .expect("tile paged out")
        .0;
    grid.tiles.insert(c, std::sync::Arc::new(paged));
    (doc, layer)
}

#[test]
fn agent_batch_on_an_unreadable_paged_tile_changes_nothing() {
    use crate::memory::ScratchBackend;
    use std::sync::atomic::Ordering;
    let scratch = FlakyScratch {
        inner: crate::memory::InMemoryScratchBackend::new(),
        fail: false.into(),
        reads: 0.into(),
    };
    let (doc, layer) = doc_with_paged_tile(&scratch);
    let start = doc.history.index();
    let version = doc.layer(&layer).unwrap().grid.layer_version;
    let s = [line([0, 0, 255], 6.0, 1.0, 40.0, 4.0, 60.0, 1.0)];

    // No backend at all, and a backend whose reads fail: both refuse the whole batch.
    for backend in [None, Some(&scratch as &dyn ScratchBackend)] {
        scratch.fail.store(true, Ordering::SeqCst);
        let err = render_agent_strokes(&doc, &layer, &s, &mut CpuTipStore::new(), backend)
            .err()
            .expect("an unreadable tile must refuse the batch");
        assert!(err.contains("nothing was drawn"), "{err}");
    }
    assert_eq!(doc.history.index(), start, "no history entry");
    let grid = &doc.layer(&layer).unwrap().grid;
    assert_eq!(grid.layer_version, version, "layer untouched");
    assert!(grid.tiles[&crate::tiles::TileCoord::new(0, 0)].is_paged_to_disk());
    scratch.fail.store(false, Ordering::SeqCst);
    assert!(
        close(
            grid.get_pixel_rgba8(30, 10, Some(&scratch)),
            [208, 47, 65, 255]
        ),
        "the existing line survives"
    );
}

#[test]
fn agent_batch_on_a_readable_paged_tile_keeps_its_pixels() {
    use std::sync::atomic::Ordering;
    let scratch = FlakyScratch {
        inner: crate::memory::InMemoryScratchBackend::new(),
        fail: false.into(),
        reads: 0.into(),
    };
    let (mut doc, layer) = doc_with_paged_tile(&scratch);
    let start = doc.history.index();
    let s = [line([0, 0, 255], 6.0, 1.0, 40.0, 4.0, 60.0, 1.0)];
    let rendered =
        render_agent_strokes(&doc, &layer, &s, &mut CpuTipStore::new(), Some(&scratch)).unwrap();
    assert_eq!(
        scratch.reads.load(Ordering::SeqCst),
        1,
        "the paged tile is read once"
    );
    commit_agent_strokes(&mut doc, rendered, "x")
        .unwrap()
        .expect("pixels changed");
    assert_eq!(doc.history.index(), start + 1);
    assert!(
        close(px(&doc, &layer, 30, 10), [208, 47, 65, 255]),
        "earlier line kept: {:?}",
        px(&doc, &layer, 30, 10)
    );
    assert!(close(px(&doc, &layer, 30, 40), [0, 0, 255, 255]));
    doc.undo();
    assert!(close(
        doc.layer(&layer)
            .unwrap()
            .grid
            .get_pixel_rgba8(30, 10, Some(&scratch)),
        [208, 47, 65, 255]
    ));
    assert_eq!(px(&doc, &layer, 30, 40)[3], 0);
}

#[test]
fn eraser_removes_paint_and_undoes() {
    let (mut doc, layer) = new_doc(200, 100);
    paint_agent_strokes(
        &mut doc,
        &layer,
        &[line(RED, 30.0, 1.0, 50.0, 20.0, 180.0, 1.0)],
        "p",
    )
    .unwrap()
    .unwrap();
    let erase = AgentStroke {
        eraser: true,
        ..line([0, 255, 0], 14.0, 1.0, 50.0, 90.0, 110.0, 1.0)
    };
    paint_agent_strokes(&mut doc, &layer, &[erase], "e")
        .unwrap()
        .expect("erasing changes pixels");
    assert_eq!(px(&doc, &layer, 100, 50)[3], 0, "erased through");
    assert!(
        close(px(&doc, &layer, 50, 50), [208, 47, 65, 255]),
        "the rest stays"
    );
    assert!(
        close(px(&doc, &layer, 100, 62), [208, 47, 65, 255]),
        "beside the eraser"
    );
    doc.undo();
    assert!(close(px(&doc, &layer, 100, 50), [208, 47, 65, 255]));
}

#[test]
fn a_soft_low_flow_stroke_fades_towards_its_edge() {
    let (mut doc, layer) = new_doc(200, 100);
    let soft = AgentStroke {
        hardness: 0.0,
        flow: 0.2,
        ..line(RED, 60.0, 1.0, 50.0, 40.0, 160.0, 1.0)
    };
    paint_agent_strokes(&mut doc, &layer, &[soft], "s")
        .unwrap()
        .unwrap();
    let a = |y| px(&doc, &layer, 100, y)[3];
    assert!(
        a(50) > a(62) && a(62) > a(74),
        "{} {} {}",
        a(50),
        a(62),
        a(74)
    );
    assert!(
        a(74) > 0 && a(74) < 128,
        "a soft edge, not a cut one: {}",
        a(74)
    );
}

#[test]
fn a_brush_preset_uses_its_own_tip_with_the_requested_colour_and_size() {
    let (mut doc, layer) = new_doc(200, 100);
    // An 8x8 tip that is opaque in its left half only.
    let mut tip = vec![255u8; 8 * 8 * 4];
    for (i, p) in tip.chunks_exact_mut(4).enumerate() {
        p[3] = if i % 8 < 4 { 255 } else { 0 };
    }
    let mut tips = CpuTipStore::new();
    tips.upload("tip:half".into(), BrushTextureKind::Tip, false, 8, 8, tip)
        .unwrap();
    let preset = NativeBrushConfig {
        fg_color: [0.0, 1.0, 0.0],
        size: 3.0,
        tip_key: Some("tip:half".into()),
        use_pressure: false,
        ..NativeBrushConfig::default()
    };
    let dot = AgentStroke {
        color: RED,
        size: 40.0,
        points: vec![AgentPoint {
            x: 100.0,
            y: 50.0,
            pressure: 1.0,
        }],
        brush: Some(Box::new(preset)),
        ..Default::default()
    };
    let rendered = render_agent_strokes(&doc, &layer, &[dot], &mut tips, None).unwrap();
    commit_agent_strokes(&mut doc, rendered, "t")
        .unwrap()
        .unwrap();
    assert!(
        close(px(&doc, &layer, 90, 50), [208, 47, 65, 255]),
        "{:?}",
        px(&doc, &layer, 90, 50)
    );
    assert_eq!(px(&doc, &layer, 112, 50)[3], 0, "the empty half of the tip");
}

#[test]
fn preset_limits_are_checked_before_painting() {
    let (mut doc, layer) = new_doc(4096, 4096);
    let dense = AgentStroke {
        brush: Some(Box::new(NativeBrushConfig {
            spacing: 0.0,
            ..NativeBrushConfig::default()
        })),
        ..line(RED, 256.0, 1.0, 2000.0, 0.0, 4096.0, 1.0)
    };
    let many = vec![dense; 8];
    assert!(paint_agent_strokes(&mut doc, &layer, &many, "d").is_err());
    let bad = AgentStroke {
        flow: f32::NAN,
        ..line(RED, 5.0, 1.0, 5.0, 1.0, 9.0, 1.0)
    };
    assert!(paint_agent_strokes(&mut doc, &layer, &[bad], "b").is_err());
}

#[test]
fn a_fill_bounded_by_the_line_layer_ignores_other_colours() {
    use crate::document::LayerType;
    use crate::tools::{flood_fill_document, FloodFillParams};
    let (mut doc, lines) = new_doc(200, 100);
    // A closed box of line art, and a flat layer that already has a colour edge through it.
    let edge = |x0, y0, x1, y1| AgentStroke {
        size: 5.0,
        points: vec![
            AgentPoint {
                x: x0,
                y: y0,
                pressure: 1.0,
            },
            AgentPoint {
                x: x1,
                y: y1,
                pressure: 1.0,
            },
        ],
        ..Default::default()
    };
    let sides = [
        edge(40.0, 20.0, 160.0, 20.0),
        edge(160.0, 20.0, 160.0, 80.0),
        edge(160.0, 80.0, 40.0, 80.0),
        edge(40.0, 80.0, 40.0, 20.0),
    ];
    paint_agent_strokes(&mut doc, &lines, &sides, "box")
        .unwrap()
        .unwrap();
    let flat = "flat".to_string();
    let meta = LayerNodeMeta {
        id: flat.clone(),
        layer_type: LayerType::Raster,
        ..doc.layer(&lines).unwrap().meta.clone()
    };
    doc.add_layer(meta, None, true, false);
    let patch = line([0, 0, 255], 30.0, 1.0, 50.0, 100.0, 199.0, 1.0);
    paint_agent_strokes(&mut doc, &flat, &[patch], "patch")
        .unwrap()
        .unwrap();

    let mut params: FloodFillParams =
        serde_json::from_value(serde_json::json!({ "x": 60, "y": 50, "color": "#D02F41" }))
            .unwrap();
    params.layer_id = Some(flat.clone());
    params.boundary_layer_id = Some(lines);
    assert!(
        flood_fill_document(&mut doc, &params, None)
            .unwrap()
            .modified
    );
    assert!(close(px(&doc, &flat, 60, 50), [208, 47, 65, 255]));
    assert!(
        close(px(&doc, &flat, 130, 50), [208, 47, 65, 255]),
        "past the other colour"
    );
    assert_eq!(px(&doc, &flat, 20, 50)[3], 0, "outside the line art");
}

#[test]
fn graphite_catches_on_the_paper_and_fills_it_when_pressed_hard() {
    let patch = |grain: f32, pressure: f32| {
        let (mut doc, layer) = new_doc(240, 120);
        let s = AgentStroke {
            grain,
            flow: 0.7,
            ..line([30, 30, 30], 40.0, 1.0, 60.0, 30.0, 210.0, pressure)
        };
        paint_agent_strokes(&mut doc, &layer, &[s], "g")
            .unwrap()
            .unwrap();
        let a: Vec<f64> = (60..180)
            .flat_map(|x| (56..64).map(move |y| (x, y)))
            .map(|(x, y)| f64::from(px(&doc, &layer, x, y)[3]))
            .collect();
        let mean = a.iter().sum::<f64>() / a.len() as f64;
        let spread = (a.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / a.len() as f64).sqrt();
        (mean, spread)
    };
    let (_, smooth) = patch(0.0, 0.5);
    let (light, textured) = patch(0.8, 0.5);
    let (hard, _) = patch(0.8, 1.0);
    assert!(smooth < 1.0, "a plain brush lays down flat paint: {smooth}");
    assert!(textured > 8.0, "graphite shows the paper: {textured}");
    assert!(
        hard > light,
        "pressing harder fills the paper: {light} {hard}"
    );
}

#[test]
fn strokes_may_run_off_the_canvas_but_not_far_away() {
    let (mut doc, layer) = new_doc(200, 100);
    let off = line(RED, 10.0, 1.0, 50.0, -60.0, 260.0, 1.0);
    paint_agent_strokes(&mut doc, &layer, &[off], "off")
        .unwrap()
        .unwrap();
    assert!(close(px(&doc, &layer, 0, 50), [208, 47, 65, 255]));
    assert!(close(px(&doc, &layer, 199, 50), [208, 47, 65, 255]));
    let far = line(RED, 10.0, 1.0, 50.0, 0.0, 900.0, 1.0);
    assert!(paint_agent_strokes(&mut doc, &layer, &[far], "far").is_err());
}
