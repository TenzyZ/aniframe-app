//! Editable vector layers. The stroke list on the layer is the truth and the pixels are drawn from
//! it: [`commit_vector_edit`] changes both and records them as one undo step.
//!
//! Strokes are shared by `Arc`, so an undo step costs one list of pointers plus the strokes that
//! changed, not a copy of the layer's drawing.

use crate::document::types::{LayerId, LayerNodeMeta, LayerType, Point2D};
use crate::document::{Document, LayerNode};
use crate::history::{next_history_id, unix_now_ms};
use crate::memory::ScratchBackend;
use crate::tiles::{parse_hex_rgba8, RectI32, TileKind, TILE_SIZE_I32};
use rayon::prelude::*;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use super::{tessellate_vector_stroke, VectorStrokePath, VectorStrokePoint};

pub const VECTOR_MAX_STROKES: usize = 5_000;
pub const VECTOR_MAX_POINTS: usize = 200_000;
/// Far beyond any canvas, and small enough that the geometry stays exact.
const MAX_COORDINATE: f64 = 1_000_000.0;
const MAX_WIDTH: f64 = 4_096.0;
const HARDNESS: f64 = 0.92;
/// Scanlines per pixel row when filling.
const SUBROWS: usize = 4;

fn one() -> f64 {
    1.0
}
fn yes() -> bool {
    true
}
fn default_width() -> f64 {
    4.0
}
fn default_color() -> String {
    "#000000".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorKnot {
    pub x: f64,
    pub y: f64,
    #[serde(default = "one")]
    pub pressure: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle_in: Option<Point2D>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handle_out: Option<Point2D>,
    /// Fields the engine does not read, kept as they came.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

/// A further closed outline of the same stroke: a hole, or a separate part of one shape.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorContour {
    pub knots: Vec<VectorKnot>,
    /// The line returns to the first knot. A fill always does.
    #[serde(default = "yes")]
    pub closed: bool,
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorBounds {
    pub min_x: f64,
    pub min_y: f64,
    pub max_x: f64,
    pub max_y: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorStroke {
    #[serde(default)]
    pub id: String,
    pub knots: Vec<VectorKnot>,
    /// `"none"` draws no line.
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default = "default_width")]
    pub base_width: f64,
    #[serde(default = "one")]
    pub opacity: f64,
    #[serde(default)]
    pub closed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub curve_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_color: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contours: Vec<VectorContour>,
    /// `"evenodd"`, otherwise nonzero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_rule: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardness: Option<f64>,
    /// Always measured by the engine, never taken from the input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bounds: Option<VectorBounds>,
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

/// A layer's strokes, bottom to top.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct VectorStrokes(Arc<Vec<Arc<VectorStroke>>>);

impl VectorStrokes {
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn iter(&self) -> std::slice::Iter<'_, Arc<VectorStroke>> {
        self.0.iter()
    }
    /// Identifies the list's allocation, so tests can measure what undo steps share.
    pub fn share_key(&self) -> usize {
        Arc::as_ptr(&self.0) as usize
    }
}

impl Serialize for VectorStrokes {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().map(|s| s.as_ref()))
    }
}

/// Loading is forgiving, so that one bad entry never stops a project from opening.
impl<'de> Deserialize<'de> for VectorStrokes {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let Value::Array(entries) = Value::deserialize(deserializer)? else {
            return Ok(Self::default());
        };
        let mut used = HashSet::new();
        let list = entries
            .into_iter()
            .filter(|v| v.get("deleted").and_then(Value::as_bool) != Some(true))
            .filter_map(|v| VectorStroke::deserialize(v).ok())
            .map(|mut stroke| {
                if stroke.id.is_empty() || used.contains(&stroke.id) {
                    stroke.id = new_stroke_id();
                }
                used.insert(stroke.id.clone());
                stroke.normalize();
                Arc::new(stroke)
            })
            .collect();
        Ok(Self(Arc::new(list)))
    }
}

/// One stroke replaced, in place, by any number of strokes: none deletes it, several cut it.
#[derive(Debug, Clone, Deserialize)]
pub struct VectorReplace {
    pub id: String,
    #[serde(default)]
    pub with: Vec<Value>,
}

/// A change to a layer's strokes, by ID, so that it never depends on an old copy of the list.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct VectorEdit {
    /// The whole new list. The other fields then apply to it.
    pub all: Option<Vec<Value>>,
    pub replace: Vec<VectorReplace>,
    /// New strokes, on top.
    pub add: Vec<Value>,
    pub front: Vec<String>,
    pub back: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorCommitResult {
    pub modified: bool,
    pub layer_id: LayerId,
    pub dirty_rect: RectI32,
    pub added_ids: Vec<String>,
    pub strokes: VectorStrokes,
}

fn new_stroke_id() -> String {
    next_history_id("vs", unix_now_ms())
}

/// Why no tool may paint on a vector layer's tiles: the next redraw would throw the paint away.
pub fn refuse_vector_pixels(meta: &LayerNodeMeta) -> Result<(), String> {
    if meta.layer_type != LayerType::Vector {
        return Ok(());
    }
    Err(format!(
        "\"{}\" is a vector layer: its pixels are drawn from its strokes. Rasterize it first. Nothing was changed.",
        meta.name
    ))
}

impl VectorStroke {
    fn all_knots(&self) -> impl Iterator<Item = &VectorKnot> {
        self.knots.iter().chain(self.contours.iter().flat_map(|c| &c.knots))
    }

    /// Fills in what the drawing code and the interface both rely on: widths and bounds.
    fn normalize(&mut self) {
        let base = self.base_width;
        let knots = self.knots.iter_mut().chain(self.contours.iter_mut().flat_map(|c| c.knots.iter_mut()));
        for knot in knots {
            if knot.width.is_none() {
                knot.width = Some(base * knot.pressure.clamp(0.05, 1.0));
            }
        }
        self.bounds = None;
        let mut bounds: Option<VectorBounds> = None;
        for [x, y, r] in self.outlines().into_iter().flat_map(|(points, _)| points) {
            let (x, y, r) = (x as f64, y as f64, r as f64);
            let b = bounds.get_or_insert(VectorBounds { min_x: x - r, min_y: y - r, max_x: x + r, max_y: y + r });
            b.min_x = b.min_x.min(x - r);
            b.min_y = b.min_y.min(y - r);
            b.max_x = b.max_x.max(x + r);
            b.max_y = b.max_y.max(y + r);
        }
        self.bounds = bounds;
    }

    fn check(&self) -> Result<(), String> {
        let fine = |v: f64| v.is_finite() && v.abs() <= MAX_COORDINATE;
        let points = |p: &Point2D| fine(p.x) && fine(p.y);
        let placed = self.all_knots().all(|k| {
            fine(k.x) && fine(k.y) && k.handle_in.iter().chain(&k.handle_out).all(points)
        });
        if !placed {
            return Err(format!("Stroke \"{}\": coordinates must be within {MAX_COORDINATE} of the canvas.", self.id));
        }
        let widths = self.all_knots().filter_map(|k| k.width).chain([self.base_width]);
        if !widths.into_iter().all(|w| (0.0..=MAX_WIDTH).contains(&w)) {
            return Err(format!("Stroke \"{}\": widths must be between 0 and {MAX_WIDTH}.", self.id));
        }
        Ok(())
    }

    /// Each outline as points `[x, y, radius]`, with whether its line closes.
    fn outlines(&self) -> Vec<(Vec<[f32; 3]>, bool)> {
        let bezier = self.curve_type.as_deref() == Some("bezier")
            || self.all_knots().any(|k| k.handle_in.is_some() || k.handle_out.is_some());
        std::iter::once((&self.knots, self.closed))
            .chain(self.contours.iter().map(|c| (&c.knots, c.closed)))
            .filter(|(knots, _)| !knots.is_empty())
            .map(|(knots, closed)| {
                let points = if bezier {
                    self.flatten_bezier(knots, closed)
                } else {
                    self.flatten_spline(knots, closed)
                };
                (points, closed)
            })
            .collect()
    }

    fn radius(&self, knot: &VectorKnot) -> f32 {
        let width = knot.width.unwrap_or(self.base_width * knot.pressure.clamp(0.05, 1.0));
        ((width * 0.5) as f32).max(0.5)
    }

    fn flatten_spline(&self, knots: &[VectorKnot], closed: bool) -> Vec<[f32; 3]> {
        let path = VectorStrokePath {
            id: String::new(),
            points: knots
                .iter()
                .map(|k| VectorStrokePoint {
                    x: k.x as f32,
                    y: k.y as f32,
                    pressure: k.pressure as f32,
                    width: Some(self.radius(k) * 2.0),
                })
                .collect(),
            color: String::new(),
            size: self.base_width as f32,
            opacity: 1.0,
            hardness: 1.0,
            closed: closed && knots.len() > 2,
        };
        let capsules = tessellate_vector_stroke(&path);
        capsules
            .first()
            .map(|c| [c[0], c[1], c[2]])
            .into_iter()
            .chain(capsules.iter().map(|c| [c[3], c[4], c[5]]))
            .collect()
    }

    fn flatten_bezier(&self, knots: &[VectorKnot], closed: bool) -> Vec<[f32; 3]> {
        let at = |p: &Option<Point2D>, k: &VectorKnot| match p {
            Some(p) => [p.x as f32, p.y as f32],
            None => [k.x as f32, k.y as f32],
        };
        let mut points = vec![[knots[0].x as f32, knots[0].y as f32, self.radius(&knots[0])]];
        let segments = if closed && knots.len() > 1 { knots.len() } else { knots.len() - 1 };
        for i in 0..segments {
            let (a, b) = (&knots[i], &knots[(i + 1) % knots.len()]);
            let end = [b.x as f32, b.y as f32];
            let (ra, rb) = (self.radius(a), self.radius(b));
            if a.handle_out.is_none() && b.handle_in.is_none() {
                points.push([end[0], end[1], rb]);
                continue;
            }
            let start = [a.x as f32, a.y as f32];
            let (c1, c2) = (at(&a.handle_out, a), at(&b.handle_in, b));
            let length = [(start, c1), (c1, c2), (c2, end)]
                .iter()
                .map(|(p, q)| (q[0] - p[0]).hypot(q[1] - p[1]))
                .sum::<f32>();
            let steps = ((length / 3.0).ceil() as usize).clamp(4, 512);
            for step in 1..=steps {
                let t = step as f32 / steps as f32;
                let u = 1.0 - t;
                let w = [u * u * u, 3.0 * u * u * t, 3.0 * u * t * t, t * t * t];
                let axis = |i: usize| w[0] * start[i] + w[1] * c1[i] + w[2] * c2[i] + w[3] * end[i];
                points.push([axis(0), axis(1), ra + (rb - ra) * t]);
            }
        }
        points
    }
}

// ----------------------------------------------------------------------------
// Drawing
// ----------------------------------------------------------------------------

struct Prepared {
    line: Option<[u8; 4]>,
    fill: Option<[u8; 4]>,
    even_odd: bool,
    opacity: f32,
    hardness: f32,
    capsules: Vec<[f32; 6]>,
    /// Fill edges `[x0, y0, x1, y1]`, every outline closed.
    edges: Vec<[f32; 4]>,
    /// The pixels the stroke can touch.
    area: RectI32,
}

/// The canvas pixels a stroke can touch.
fn stroke_area(stroke: &VectorStroke, doc_rect: RectI32) -> RectI32 {
    let Some(b) = stroke.bounds else { return RectI32::empty() };
    // Two pixels for anti-aliasing around the outline.
    let (x0, y0) = ((b.min_x - 2.0).floor() as i32, (b.min_y - 2.0).floor() as i32);
    let (x1, y1) = ((b.max_x + 2.0).ceil() as i32, (b.max_y + 2.0).ceil() as i32);
    RectI32::new(x0, y0, (x1 - x0).max(0) as u32, (y1 - y0).max(0) as u32).intersect(doc_rect)
}

fn prepare(stroke: &VectorStroke, doc_rect: RectI32) -> Option<Prepared> {
    let area = stroke_area(stroke, doc_rect);
    if area.is_empty() {
        return None;
    }
    let paint = |color: &str| {
        (color != "none").then(|| parse_hex_rgba8(color).unwrap_or([0, 0, 0, 255]))
    };
    let line = paint(&stroke.color);
    let fill = stroke.fill_color.as_deref().and_then(paint);
    let outlines = stroke.outlines();
    let mut capsules = Vec::new();
    let mut edges = Vec::new();
    for (points, _) in &outlines {
        if line.is_some() {
            if points.len() == 1 {
                let p = points[0];
                capsules.push([p[0], p[1], p[2], p[0], p[1], p[2]]);
            }
            capsules.extend(points.windows(2).map(|w| [w[0][0], w[0][1], w[0][2], w[1][0], w[1][1], w[1][2]]));
        }
        if fill.is_some() && points.len() > 2 {
            let next = points.iter().skip(1).chain(points.first());
            edges.extend(points.iter().zip(next).map(|(a, b)| [a[0], a[1], b[0], b[1]]));
        }
    }
    Some(Prepared {
        line,
        fill,
        even_odd: stroke.fill_rule.as_deref() == Some("evenodd"),
        opacity: stroke.opacity.clamp(0.0, 1.0) as f32,
        hardness: stroke.hardness.unwrap_or(HARDNESS).clamp(0.0, 1.0) as f32,
        capsules,
        edges,
        area,
    })
}

/// Coverage of the line at each pixel of `area`: the closest part of the outline wins.
fn line_coverage(p: &Prepared, area: RectI32, coverage: &mut [f32]) {
    let w = area.width as usize;
    for c in &p.capsules {
        let reach = c[2].max(c[5]) + 1.5;
        let x0 = ((c[0].min(c[3]) - reach).floor() as i32).max(area.x);
        let x1 = ((c[0].max(c[3]) + reach).ceil() as i32).min(area.x + area.width as i32);
        let y0 = ((c[1].min(c[4]) - reach).floor() as i32).max(area.y);
        let y1 = ((c[1].max(c[4]) + reach).ceil() as i32).min(area.y + area.height as i32);
        let (abx, aby) = (c[3] - c[0], c[4] - c[1]);
        let ab2 = abx * abx + aby * aby;
        for y in y0..y1 {
            let py = y as f32 + 0.5;
            let row = (y - area.y) as usize * w;
            for x in x0..x1 {
                let px = x as f32 + 0.5;
                let t = if ab2 > 1e-5 {
                    (((px - c[0]) * abx + (py - c[1]) * aby) / ab2).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let d = (px - (c[0] + abx * t)).hypot(py - (c[1] + aby * t));
                let r = c[2] + (c[5] - c[2]) * t;
                let edge = (r * (1.0 - p.hardness)).max(1.0);
                let value = ((r + 0.5 - d) / edge).clamp(0.0, 1.0);
                let slot = &mut coverage[row + (x - area.x) as usize];
                *slot = slot.max(value);
            }
        }
    }
}

/// Coverage of the fill, scanline by scanline, so that outlines of one shape never leave a seam.
fn fill_coverage(p: &Prepared, area: RectI32, coverage: &mut [f32]) {
    let w = area.width as usize;
    let (left, right) = (area.x as f32, (area.x + area.width as i32) as f32);
    let mut rows: Vec<Vec<u32>> = vec![Vec::new(); area.height as usize];
    for (i, e) in p.edges.iter().enumerate() {
        let first = (e[1].min(e[3]).floor() as i32 - area.y).max(0);
        let last = (e[1].max(e[3]).ceil() as i32 - area.y).min(area.height as i32 - 1);
        for row in first..=last {
            rows[row as usize].push(i as u32);
        }
    }
    let mut crossings: Vec<(f32, i32)> = Vec::new();
    for (row, edges) in rows.iter().enumerate() {
        for sub in 0..SUBROWS {
            let y = (area.y + row as i32) as f32 + (sub as f32 + 0.5) / SUBROWS as f32;
            crossings.clear();
            for &i in edges {
                let [x0, y0, x1, y1] = p.edges[i as usize];
                if (y0 <= y) != (y1 <= y) {
                    let x = x0 + (y - y0) * (x1 - x0) / (y1 - y0);
                    crossings.push((x, if y1 > y0 { 1 } else { -1 }));
                }
            }
            crossings.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut winding = 0;
            for pair in crossings.windows(2) {
                winding += pair[0].1;
                let inside = if p.even_odd { winding % 2 != 0 } else { winding != 0 };
                if !inside {
                    continue;
                }
                let (from, to) = (pair[0].0.max(left), pair[1].0.min(right));
                let mut x = from.floor();
                while x < to {
                    let part = (to.min(x + 1.0) - from.max(x)) / SUBROWS as f32;
                    coverage[row * w + (x - left) as usize] += part;
                    x += 1.0;
                }
            }
        }
    }
}

fn composite(out: &mut [u8], rect: RectI32, area: RectI32, coverage: &[f32], color: [u8; 4], opacity: f32) {
    let source = [color[0] as f32 / 255.0, color[1] as f32 / 255.0, color[2] as f32 / 255.0];
    let alpha = color[3] as f32 / 255.0 * opacity;
    for (row, values) in coverage.chunks(area.width as usize).enumerate() {
        let start = ((area.y - rect.y) as usize + row) * rect.width as usize + (area.x - rect.x) as usize;
        for (column, value) in values.iter().enumerate() {
            let sa = value.min(1.0) * alpha;
            if sa <= 1e-4 {
                continue;
            }
            let pixel = &mut out[(start + column) * 4..][..4];
            let da = pixel[3] as f32 / 255.0;
            let out_a = sa + da * (1.0 - sa);
            for c in 0..3 {
                let dc = pixel[c] as f32 / 255.0;
                pixel[c] = ((source[c] * sa + dc * da * (1.0 - sa)) / out_a * 255.0).round().clamp(0.0, 255.0) as u8;
            }
            pixel[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
}

/// Each pixel depends only on the strokes over it, in order, so drawing some tiles gives the same
/// pixels as drawing all of them.
fn render(strokes: &[Prepared], rect: RectI32) -> Vec<u8> {
    let mut out = vec![0u8; rect.width as usize * rect.height as usize * 4];
    let mut coverage = Vec::new();
    for p in strokes {
        let area = p.area.intersect(rect);
        if area.is_empty() {
            continue;
        }
        let pixels = area.width as usize * area.height as usize;
        for (color, is_fill) in [(p.fill, true), (p.line, false)] {
            let Some(color) = color else { continue };
            coverage.clear();
            coverage.resize(pixels, 0.0);
            if is_fill {
                fill_coverage(p, area, &mut coverage);
            } else {
                line_coverage(p, area, &mut coverage);
            }
            composite(&mut out, rect, area, &coverage, color, p.opacity);
        }
    }
    out
}

fn add_tiles(tiles: &mut BTreeSet<(i32, i32)>, area: RectI32) {
    if area.is_empty() {
        return;
    }
    let tile = |v: i32| v.div_euclid(TILE_SIZE_I32);
    for ty in tile(area.y)..=tile(area.y + area.height as i32 - 1) {
        for tx in tile(area.x)..=tile(area.x + area.width as i32 - 1) {
            tiles.insert((tx, ty));
        }
    }
}

fn canvas(doc: &Document) -> RectI32 {
    RectI32::new(0, 0, doc.dimensions.width, doc.dimensions.height)
}

/// Draws the given tiles of a layer from its strokes. `None` draws every tile that has paint now
/// or should have.
fn draw(
    layer: &mut LayerNode,
    doc_rect: RectI32,
    tiles: Option<BTreeSet<(i32, i32)>>,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    let strokes = layer.meta.vector_strokes.clone().unwrap_or_default();
    let tiles = tiles.unwrap_or_else(|| {
        let mut all: BTreeSet<(i32, i32)> = layer.grid.tiles.keys().map(|c| (c.tx, c.ty)).collect();
        for s in strokes.iter() {
            add_tiles(&mut all, stroke_area(s, doc_rect));
        }
        all
    });
    let size = TILE_SIZE_I32 as u32;
    let rects: Vec<RectI32> = tiles
        .into_iter()
        .map(|(tx, ty)| RectI32::new(tx * TILE_SIZE_I32, ty * TILE_SIZE_I32, size, size).intersect(doc_rect))
        .filter(|r| !r.is_empty())
        .collect();
    let touching = |area: RectI32| rects.iter().any(|r| !area.intersect(*r).is_empty());
    let prepared: Vec<Prepared> = strokes
        .iter()
        .filter(|s| touching(stroke_area(s, doc_rect)))
        .filter_map(|s| prepare(s, doc_rect))
        .collect();
    let drawn: Vec<Vec<u8>> = rects.par_iter().map(|&rect| render(&prepared, rect)).collect();
    let threshold = layer.meta.mono_threshold.unwrap_or(128);
    for (rect, pixels) in rects.into_iter().zip(drawn) {
        layer.grid.write_rgba8_rect(&pixels, rect, threshold, scratch)?;
    }
    Ok(())
}

/// Draws every vector layer that has strokes and no pixels, as a document from an older file may.
pub(crate) fn draw_missing_vector_pixels(doc: &mut Document) {
    let doc_rect = canvas(doc);
    for layer in &mut doc.layers {
        let strokes = layer.meta.vector_strokes.as_ref();
        if layer.meta.layer_type == LayerType::Vector
            && layer.grid.tiles.is_empty()
            && strokes.is_some_and(|s| !s.is_empty())
        {
            if let Err(error) = draw(layer, doc_rect, None, None) {
                eprintln!("[vector] could not draw \"{}\": {error}", layer.meta.name);
            }
        }
    }
}

/// Redraws one vector layer completely from its strokes, without history.
pub(crate) fn redraw_vector_layer(doc: &mut Document, layer_id: &str) -> Result<(), String> {
    let doc_rect = canvas(doc);
    match doc.layer_mut(layer_id) {
        Some(layer) if layer.meta.layer_type == LayerType::Vector => draw(layer, doc_rect, None, None),
        _ => Ok(()),
    }
}

// ----------------------------------------------------------------------------
// Changing strokes
// ----------------------------------------------------------------------------

fn parse(value: &Value) -> Result<VectorStroke, String> {
    let mut stroke = VectorStroke::deserialize(value).map_err(|error| {
        let id = value.get("id").and_then(Value::as_str).unwrap_or("?");
        format!("Stroke \"{id}\" is not a valid stroke: {error}.")
    })?;
    stroke.other.remove("deleted");
    stroke.check()?;
    Ok(stroke)
}

fn measured(mut stroke: VectorStroke) -> Arc<VectorStroke> {
    stroke.normalize();
    Arc::new(stroke)
}

/// Applies an edit to a list. Strokes that come out equal to what they were stay the same
/// allocation, so undo steps and redraws can tell that they did not change.
fn apply(old: &VectorStrokes, edit: VectorEdit) -> Result<(VectorStrokes, Vec<String>), String> {
    let existing: HashMap<&str, &Arc<VectorStroke>> = old.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut taken: HashSet<String> = HashSet::new();
    let mut list: Vec<Arc<VectorStroke>> = match edit.all {
        Some(all) => all
            .iter()
            .map(|value| {
                let mut stroke = parse(value)?;
                if stroke.id.is_empty() {
                    stroke.id = new_stroke_id();
                }
                Ok(measured(stroke))
            })
            .collect::<Result<_, String>>()?,
        None => old.iter().cloned().collect(),
    };
    let position = |list: &[Arc<VectorStroke>], id: &str| {
        list.iter()
            .position(|s| s.id == id)
            .ok_or_else(|| format!("Stroke \"{id}\" is not in this layer."))
    };
    for VectorReplace { id, with } in edit.replace {
        let at = position(&list, &id)?;
        let mut next = Vec::with_capacity(with.len());
        for value in &with {
            let mut stroke = parse(value)?;
            if stroke.id.is_empty() {
                stroke.id = new_stroke_id();
            }
            next.push(measured(stroke));
        }
        list.splice(at..=at, next);
    }
    taken.extend(list.iter().map(|s| s.id.clone()));
    if taken.len() != list.len() {
        return Err("A stroke ID is used already: IDs are unique in their layer.".to_string());
    }
    for value in &edit.add {
        let mut stroke = parse(value)?;
        if stroke.id.is_empty() {
            stroke.id = new_stroke_id();
        }
        if !taken.insert(stroke.id.clone()) {
            return Err(format!("Stroke ID \"{}\" is used already in this layer.", stroke.id));
        }
        list.push(measured(stroke));
    }
    for (ids, to_front) in [(edit.front, true), (edit.back, false)] {
        let mut moved = Vec::with_capacity(ids.len());
        for id in &ids {
            let at = position(&list, id)?;
            moved.push(list.remove(at));
        }
        if to_front {
            list.extend(moved);
        } else {
            list.splice(0..0, moved);
        }
    }

    if list.len() > VECTOR_MAX_STROKES {
        return Err(format!(
            "A vector layer holds at most {VECTOR_MAX_STROKES} strokes; this would make {}. Use another layer.",
            list.len()
        ));
    }
    let points: usize = list.iter().map(|s| s.all_knots().count()).sum();
    if points > VECTOR_MAX_POINTS {
        return Err(format!(
            "A vector layer holds at most {VECTOR_MAX_POINTS} points; this would make {points}. Use fewer points or another layer."
        ));
    }

    let mut added = Vec::new();
    for stroke in &mut list {
        match existing.get(stroke.id.as_str()) {
            Some(before) if ***before == **stroke => *stroke = Arc::clone(before),
            Some(_) => {}
            None => added.push(stroke.id.clone()),
        }
    }
    Ok((VectorStrokes(Arc::new(list)), added))
}

fn same_list(a: &VectorStrokes, b: &VectorStrokes) -> bool {
    a.len() == b.len() && a.iter().zip(b.iter()).all(|(a, b)| Arc::ptr_eq(a, b))
}

/// The positions of one longest increasing run of `values`: those strokes kept their order.
fn longest_increasing(values: &[usize]) -> HashSet<usize> {
    let mut tails: Vec<usize> = Vec::new();
    let mut previous = vec![usize::MAX; values.len()];
    for (i, value) in values.iter().enumerate() {
        let at = tails.partition_point(|&j| values[j] < *value);
        if at > 0 {
            previous[i] = tails[at - 1];
        }
        if at == tails.len() {
            tails.push(i);
        } else {
            tails[at] = i;
        }
    }
    let mut kept = HashSet::new();
    let mut i = tails.last().copied().unwrap_or(usize::MAX);
    while i != usize::MAX {
        kept.insert(i);
        i = previous[i];
    }
    kept
}

/// Tiles whose pixels can differ between two lists: under strokes that were added, removed,
/// changed or moved past another.
fn changed_tiles(old: &VectorStrokes, new: &VectorStrokes, doc_rect: RectI32) -> (BTreeSet<(i32, i32)>, RectI32) {
    let key = |s: &Arc<VectorStroke>| Arc::as_ptr(s) as usize;
    let before: HashMap<usize, usize> = old.iter().enumerate().map(|(i, s)| (key(s), i)).collect();
    let after: HashSet<usize> = new.iter().map(key).collect();
    let common: Vec<(&Arc<VectorStroke>, usize)> =
        new.iter().filter_map(|s| before.get(&key(s)).map(|&i| (s, i))).collect();
    let in_order = longest_increasing(&common.iter().map(|c| c.1).collect::<Vec<_>>());
    let moved = common.iter().enumerate().filter(|(i, _)| !in_order.contains(i)).map(|(_, c)| c.0);
    let removed = old.iter().filter(|s| !after.contains(&key(s)));
    let added = new.iter().filter(|s| !before.contains_key(&key(s)));

    let mut tiles = BTreeSet::new();
    let mut dirty = RectI32::empty();
    for stroke in removed.chain(added).chain(moved) {
        let area = stroke_area(stroke, doc_rect);
        add_tiles(&mut tiles, area);
        dirty = dirty.union(area);
    }
    (tiles, dirty)
}

fn vector_layer<'a>(doc: &'a Document, layer_id: &str) -> Result<&'a LayerNode, String> {
    let layer = doc.layer(layer_id).ok_or_else(|| format!("Layer not found: {layer_id}."))?;
    if layer.meta.layer_type != LayerType::Vector {
        return Err(format!("\"{}\" is not a vector layer.", layer.meta.name));
    }
    if layer.meta.locked {
        return Err(format!("\"{}\" is locked.", layer.meta.name));
    }
    Ok(layer)
}

fn metas(doc: &Document) -> Vec<LayerNodeMeta> {
    doc.layers.iter().map(|l| l.meta.clone()).collect()
}

/// Changes a layer's strokes and pixels together and records them as one undo step. Nothing
/// changes when it fails.
pub fn commit_vector_edit(
    doc: &mut Document,
    layer_id: &str,
    edit: VectorEdit,
    label: &str,
    record_history: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<VectorCommitResult, String> {
    let refused = |error: String| format!("{error} Nothing was changed.");
    let layer = vector_layer(doc, layer_id).map_err(refused)?;
    let old = layer.meta.vector_strokes.clone().unwrap_or_default();
    // Strokes that arrived without pixels, from a peer or a copy, are drawn whole.
    let undrawn = layer.grid.tiles.is_empty() && !old.is_empty();
    let (new, added_ids) = apply(&old, edit).map_err(refused)?;
    let changed = !same_list(&old, &new);
    let mut result = VectorCommitResult {
        modified: changed || undrawn,
        layer_id: layer_id.to_string(),
        dirty_rect: RectI32::empty(),
        added_ids,
        strokes: new.clone(),
    };
    if !result.modified {
        result.strokes = old;
        return Ok(result);
    }
    let doc_rect = canvas(doc);
    let (tiles, dirty) = changed_tiles(&old, &new, doc_rect);
    result.dirty_rect = dirty;
    let before_layers = metas(doc);
    let active = doc.active_layer_id.clone();
    let layer = doc.layer_mut(layer_id).expect("checked above");
    let tiles = (!undrawn).then_some(tiles);
    let snapshot = layer.grid.snapshot_all_cow(TileKind::Raster);
    layer.meta.vector_strokes = Some(new);
    if let Err(error) = draw(layer, doc_rect, tiles, scratch) {
        layer.grid.tiles = snapshot;
        layer.meta.vector_strokes = Some(old);
        return Err(refused(format!("The layer could not be drawn: {error}.")));
    }
    let deltas = layer.grid.diff_from_full_snapshot(layer_id, TileKind::Raster, &snapshot);
    doc.dirty_for_render = true;
    if record_history && changed {
        doc.record_tree_history(
            "vector",
            label,
            Some(layer_id.to_string()),
            before_layers,
            active,
            Vec::new(),
            Vec::new(),
            deltas,
            None,
        );
    }
    Ok(result)
}

/// Point lists, the form collaboration peers send. New IDs are added and missing ones removed;
/// strokes this document already has keep their own data, which a point list cannot carry.
pub fn commit_point_strokes(
    doc: &mut Document,
    layer_id: &str,
    paths: &[VectorStrokePath],
    record_history: bool,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<VectorCommitResult, String> {
    let mine = vector_layer(doc, layer_id)
        .map_err(|error| format!("{error} Nothing was changed."))?
        .meta
        .vector_strokes
        .clone()
        .unwrap_or_default();
    let mine: HashMap<&str, &Arc<VectorStroke>> = mine.iter().map(|s| (s.id.as_str(), s)).collect();
    let all = paths
        .iter()
        .map(|path| match mine.get(path.id.as_str()) {
            Some(stroke) => serde_json::to_value(stroke.as_ref()),
            None => Ok(serde_json::json!({
                "id": path.id,
                "color": path.color,
                "baseWidth": path.size,
                "opacity": path.opacity,
                "hardness": path.hardness,
                "closed": path.closed,
                "knots": path.points,
            })),
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("{error}. Nothing was changed."))?;
    let edit = VectorEdit { all: Some(all), ..Default::default() };
    commit_vector_edit(doc, layer_id, edit, "Vector Stroke", record_history, scratch)
}

/// Adds a vector layer with its first strokes as one undo step, without selecting it.
pub fn commit_new_vector_layer(
    doc: &mut Document,
    layer: LayerNodeMeta,
    insert_index: Option<usize>,
    edit: VectorEdit,
    label: &str,
    scratch: Option<&dyn ScratchBackend>,
) -> Result<VectorCommitResult, String> {
    let id = layer.id.clone();
    if doc.layer(&id).is_some() || layer.layer_type != LayerType::Vector {
        return Err("A new vector layer needs an unused ID and the type vector. Nothing was changed.".to_string());
    }
    let before_layers = metas(doc);
    let active = doc.active_layer_id.clone();
    let mut meta = layer;
    meta.vector_strokes = None;
    let name = meta.name.clone();
    doc.add_layer(meta, insert_index, false, false);
    match commit_vector_edit(doc, &id, edit, label, false, scratch) {
        Ok(result) => {
            let grid = doc.layer(&id).expect("just added").grid.clone_cow();
            let label = if label.is_empty() { format!("Add {name}") } else { label.to_string() };
            doc.record_tree_history(
                "vector",
                label,
                Some(id.clone()),
                before_layers,
                active,
                Vec::new(),
                vec![(id, grid)],
                Vec::new(),
                None,
            );
            Ok(result)
        }
        Err(error) => {
            doc.layers.retain(|l| l.meta.id != id);
            Err(error)
        }
    }
}

/// Moves every knot and handle through `map`; widths follow the change in size.
fn mapped_strokes(strokes: &VectorStrokes, map: &impl Fn([f64; 2]) -> [f64; 2]) -> VectorStrokes {
    let origin = map([0.0, 0.0]);
    let (right, down) = (map([1.0, 0.0]), map([0.0, 1.0]));
    let det = (right[0] - origin[0]) * (down[1] - origin[1]) - (right[1] - origin[1]) * (down[0] - origin[0]);
    let scale = det.abs().sqrt();
    let point = |x: f64, y: f64| {
        let [x, y] = map([x, y]);
        Point2D { x, y }
    };
    let knot = |k: &mut VectorKnot| {
        let at = point(k.x, k.y);
        (k.x, k.y) = (at.x, at.y);
        k.handle_in = k.handle_in.map(|h| point(h.x, h.y));
        k.handle_out = k.handle_out.map(|h| point(h.x, h.y));
        k.width = k.width.map(|w| (w * scale).min(MAX_WIDTH));
    };
    let list = strokes
        .iter()
        .map(|stroke| {
            let mut stroke = VectorStroke::clone(stroke);
            stroke.knots.iter_mut().for_each(&knot);
            stroke.contours.iter_mut().flat_map(|c| &mut c.knots).for_each(&knot);
            stroke.base_width = (stroke.base_width * scale).min(MAX_WIDTH);
            measured(stroke)
        })
        .collect();
    VectorStrokes(Arc::new(list))
}

/// Canvas resize or crop: the strokes move with the canvas and are drawn again at its new size.
pub(crate) fn resize_vector_layer(
    layer: &mut LayerNode,
    canvas: RectI32,
    scale: [f64; 2],
    offset: [f64; 2],
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    let strokes = layer.meta.vector_strokes.clone().unwrap_or_default();
    if layer.meta.layer_type != LayerType::Vector || strokes.is_empty() {
        return Ok(());
    }
    let map = |[x, y]: [f64; 2]| [x * scale[0] + offset[0], y * scale[1] + offset[1]];
    layer.meta.vector_strokes = Some(mapped_strokes(&strokes, &map));
    draw(layer, canvas, None, scratch)
}

/// Applies the layer transform to vector layers. The strokes move and are drawn again, so nothing
/// is resampled. When the pixel transform has just recorded its step (`amend`), the strokes join
/// that step in place of the resampled tiles.
pub fn transform_vector_layers(
    doc: &mut Document,
    layer_ids: &[LayerId],
    map: impl Fn([f64; 2]) -> [f64; 2],
    scratch: Option<&dyn ScratchBackend>,
) -> Result<(), String> {
    let doc_rect = canvas(doc);
    let amend = doc.history.entries().get(doc.history.index().max(0) as usize).is_some_and(|e| {
        e.meta.action_type == "transform" && e.tile_deltas.iter().any(|d| layer_ids.contains(&d.layer_id))
    });
    let before_layers = metas(doc);
    let active = doc.active_layer_id.clone();
    let mut deltas = Vec::new();
    for id in layer_ids {
        let resampled: Vec<_> = if amend {
            let index = doc.history.index() as usize;
            doc.history.entries()[index].tile_deltas.iter().filter(|d| &d.layer_id == id).cloned().collect()
        } else {
            Vec::new()
        };
        let Some(layer) = doc.layer_mut(id) else { continue };
        if layer.meta.layer_type != LayerType::Vector {
            continue;
        }
        let Some(strokes) = layer.meta.vector_strokes.clone() else { continue };
        for delta in &resampled {
            layer.grid.apply_delta(delta, true);
        }
        let snapshot = layer.grid.snapshot_all_cow(TileKind::Raster);
        layer.meta.vector_strokes = Some(mapped_strokes(&strokes, &map));
        draw(layer, doc_rect, None, scratch)?;
        deltas.extend(layer.grid.diff_from_full_snapshot(id, TileKind::Raster, &snapshot));
    }
    doc.dirty_for_render = true;
    if amend {
        let after_layers = metas(doc);
        let index = doc.history.index() as usize;
        let entry = &mut doc.history.entries_mut()[index];
        entry.tile_deltas.retain(|d| !layer_ids.contains(&d.layer_id));
        entry.tile_deltas.extend(deltas);
        match entry.layer_tree_delta.as_mut() {
            Some(tree) => tree.after_layers = after_layers,
            None => {
                entry.layer_tree_delta = Some(crate::history::LayerTreeMutation {
                    before_layers,
                    after_layers,
                    before_active_layer_id: active.clone(),
                    after_active_layer_id: active,
                    before_grids: Vec::new(),
                    after_grids: Vec::new(),
                    coalesce_key: None,
                })
            }
        }
    } else {
        doc.record_tree_history(
            "transform",
            "Transform",
            layer_ids.first().cloned(),
            before_layers,
            active,
            Vec::new(),
            Vec::new(),
            deltas,
            None,
        );
    }
    Ok(())
}

#[cfg(test)]
#[path = "vector_layer_tests.rs"]
mod tests;
