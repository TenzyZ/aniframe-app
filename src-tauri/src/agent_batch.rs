//! Claimed MCP paint requests only. The live document is never used as a staging buffer.
use super::{
    convert_strokes, decode_tips, require_main, WirePoint, WireStroke, WireTip, ACTIVE, BATCH_TOOL,
    MAX_BATCH_DRAWS,
};
use crate::{native_docs, native_engine};
use ink_engine::agent_strokes::{AgentPoint, AgentStroke};
use ink_engine::agent_transaction::{history_key, PaintBatch, PaintOperation, PaintReceipt};
use ink_engine::cpu::stroke::CpuTipStore;
use ink_engine::history::HistoryStateSnapshot;
use ink_engine::tools::{
    BezierPathParams, LassoFillParams, RetouchKind, RetouchSettings, ShapeMode, ShapeParams,
    SpongeMode,
};
use serde::Deserialize;
use std::sync::atomic::Ordering;
use std::time::Instant;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PaintTransaction {
    session_id: String,
    request_id: String,
    doc_id: String,
    history_key: String,
    operations: Vec<WireOperation>,
    #[serde(default)]
    tips: Vec<WireTip>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Effect {
    Smudge,
    Blur,
    Dodge,
    Burn,
    Saturate,
    Desaturate,
}

#[derive(Deserialize)]
#[serde(
    tag = "tool",
    content = "params",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum WireOperation {
    DrawStrokes {
        layer_id: String,
        strokes: Vec<WireStroke>,
    },
    DrawShape(ShapeParams),
    DrawPath {
        mode: ShapeMode,
        #[serde(flatten)]
        path: BezierPathParams,
    },
    FillPolygon(LassoFillParams),
    RetouchStroke {
        layer_id: String,
        effect: Effect,
        size: f32,
        strength: f32,
        hardness: f32,
        points: Vec<WirePoint>,
    },
}

impl WireOperation {
    fn tool(&self) -> &'static str {
        match self {
            Self::DrawStrokes { .. } => "draw_strokes",
            Self::DrawShape(_) => "draw_shape",
            Self::DrawPath { .. } => "draw_path",
            Self::FillPolygon(_) => "fill_polygon",
            Self::RetouchStroke { .. } => "retouch_stroke",
        }
    }

    fn into_operation(self) -> Result<PaintOperation, String> {
        Ok(match self {
            Self::DrawStrokes { layer_id, strokes } => {
                PaintOperation::Strokes(layer_id, convert_strokes(strokes)?)
            }
            Self::DrawShape(shape) => PaintOperation::Shape(shape),
            Self::DrawPath { mode, mut path } => {
                path.stroke = mode != ShapeMode::Fill;
                path.fill = mode != ShapeMode::Stroke;
                if !path.fill {
                    path.fill_color = None;
                }
                PaintOperation::Path(path)
            }
            Self::FillPolygon(polygon) => PaintOperation::Polygon(polygon),
            Self::RetouchStroke {
                layer_id,
                effect,
                size,
                strength,
                hardness,
                points,
            } => {
                let settings = RetouchSettings {
                    size,
                    strength,
                    hardness,
                    kind: match effect {
                        Effect::Smudge => RetouchKind::Smudge,
                        Effect::Blur => RetouchKind::Blur,
                        Effect::Dodge => RetouchKind::Dodge,
                        Effect::Burn => RetouchKind::Burn,
                        Effect::Saturate | Effect::Desaturate => RetouchKind::Sponge,
                    },
                    sponge_mode: if matches!(effect, Effect::Desaturate) {
                        SpongeMode::Desaturate
                    } else {
                        SpongeMode::Saturate
                    },
                    ..Default::default()
                };
                let points = points
                    .into_iter()
                    .map(|p| AgentPoint {
                        x: p.x,
                        y: p.y,
                        pressure: p.pressure as f32,
                    })
                    .collect();
                PaintOperation::Retouch(layer_id, settings, points)
            }
        })
    }
}

struct Access<'a> {
    session: &'a str,
    request: &'a str,
    doc: &'a str,
    first_tool: &'static str,
    count: u32,
}

impl Access<'_> {
    // Keep both locks through publication. Stop removes ACTIVE; expiry/response removes pending.
    // No document locks are acquired here: the caller takes docs.write() first for publication.
    fn authorized<T>(
        &self,
        publish: bool,
        action: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let active = ACTIVE.lock();
        let session = active
            .as_ref()
            .filter(|s| s.id == self.session && !s.revoked.load(Ordering::Acquire))
            .ok_or("The agent session has ended")?;
        if session.doc_id.as_deref().is_some_and(|id| id != self.doc) {
            return Err("The agent may only draw in the document it was given".into());
        }
        let mut pending = session.pending.lock();
        let call = pending
            .get_mut(self.request)
            .ok_or("The request has ended")?;
        if !call.claimed || Instant::now() >= call.deadline {
            return Err("The request was not claimed or has expired".into());
        }
        let allowed = if call.name == BATCH_TOOL {
            MAX_BATCH_DRAWS
        } else if call.name == self.first_tool && self.count == 1 {
            1
        } else {
            return Err("The paint operation does not match the claimed tool".into());
        };
        if self.count > allowed.saturating_sub(call.draws) {
            return Err("This request has already drawn".into());
        }
        if native_engine::is_stroke_active() {
            return Err("The artist is drawing; try again when the pen is up".into());
        }
        let result = action()?;
        if publish {
            call.draws += self.count;
        }
        Ok(result)
    }
}

impl PaintTransaction {
    fn run(self) -> Result<(PaintReceipt, HistoryStateSnapshot), String> {
        if self.operations.is_empty() || self.operations.len() > MAX_BATCH_DRAWS as usize {
            return Err("Invalid number of paint operations".into());
        }
        let access = Access {
            session: &self.session_id,
            request: &self.request_id,
            doc: &self.doc_id,
            first_tool: self.operations[0].tool(),
            count: self.operations.len() as u32,
        };
        access.authorized(false, || Ok(()))?;
        let operations = self
            .operations
            .into_iter()
            .map(WireOperation::into_operation)
            .collect::<Result<Vec<_>, _>>()?;
        let mut tips = decode_tips(self.tips)?;
        access.paint(operations, &mut tips, Some(&self.history_key))
    }
}

impl Access<'_> {
    fn paint(
        &self,
        operations: Vec<PaintOperation>,
        tips: &mut CpuTipStore,
        expected: Option<&str>,
    ) -> Result<(PaintReceipt, HistoryStateSnapshot), String> {
        let check = || self.authorized(false, || Ok(()));
        check()?;
        let docs = native_docs::documents_handle();
        let (batch, scratch, key) = {
            let mgr = docs.read();
            native_docs::require_active_in(&mgr, self.doc)?;
            let doc = mgr.get_document(self.doc).ok_or("Document not found")?;
            let key = expected
                .map(str::to_owned)
                .unwrap_or_else(|| history_key(doc));
            (
                PaintBatch::begin(doc, &key, operations)?,
                mgr.scratch_backend().clone(),
                key,
            )
        };
        // The commit refuses a changed document anyway; asking between steps stops wasted rendering.
        let still_current = || {
            check()?;
            match docs.read().get_document(self.doc) {
                Some(doc) if history_key(doc) == key => Ok(()),
                _ => Err("The document changed while drawing; nothing was applied".into()),
            }
        };
        let staged = batch.render(tips, Some(scratch.as_ref()), still_current)?;
        let mut mgr = docs.write();
        native_docs::require_active_in(&mgr, self.doc)?;
        let doc = mgr.get_document_mut(self.doc).ok_or("Document not found")?;
        let receipt = self.authorized(true, || staged.commit(doc))?;
        let history = doc.history.snapshot();
        if receipt.modified {
            let _ = mgr.enforce_memory_budget();
        }
        Ok((receipt, history))
    }
}

/// Legacy mcp_draw_strokes has no history key; capture the baseline under the snapshot lock.
pub(super) fn draw_strokes(
    session: &str,
    request: &str,
    doc: &str,
    layer: &str,
    strokes: Vec<AgentStroke>,
    tips: &mut CpuTipStore,
) -> Result<(bool, HistoryStateSnapshot), String> {
    let access = Access {
        session,
        request,
        doc,
        first_tool: "draw_strokes",
        count: 1,
    };
    let (receipt, history) = access.paint(
        vec![PaintOperation::Strokes(layer.to_owned(), strokes)],
        tips,
        None,
    )?;
    if receipt.modified {
        native_engine::sync_active_document();
    }
    Ok((receipt.modified, history))
}

#[tauri::command]
pub async fn mcp_paint_transaction(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    transaction: PaintTransaction,
) -> Result<PaintReceipt, String> {
    require_main(&window)?;
    let doc_id = transaction.doc_id.clone();
    let (receipt, history) = tauri::async_runtime::spawn_blocking(move || transaction.run())
        .await
        .map_err(|e| format!("Agent paint worker failed: {e}"))??;
    if receipt.modified {
        native_engine::sync_active_document();
        crate::emit_doc_history(&app, &doc_id, &history);
    }
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_server::{
        live_session, start_session, stop_session, tests::SERIAL, McpEvents, McpRequestEvent,
        McpStoppedEvent, Pending,
    };
    use serde_json::json;
    use std::sync::Arc;
    use std::time::Duration;

    struct NoEvents;
    impl McpEvents for NoEvents {
        fn request(&self, _: &McpRequestEvent) -> Result<(), String> {
            Err("unexpected request".into())
        }
        fn stopped(&self, _: &McpStoppedEvent) {}
    }

    #[tokio::test]
    async fn agent_transaction_requires_a_live_matching_claim_at_publication() {
        let _serial = SERIAL.lock().await;
        let tools = vec![
            json!({"name":"batch_edit","description":"Batch","inputSchema":{"type":"object"}}),
        ];
        let session = start_session(
            "art".into(),
            tools,
            Arc::new(NoEvents),
            Duration::from_secs(5),
        )
        .await
        .unwrap();
        let access = Access {
            session: &session.session_id,
            request: "request",
            doc: "art",
            first_tool: "draw_strokes",
            count: 2,
        };
        let live = live_session(access.session).unwrap();
        let (tx, _rx) = tokio::sync::oneshot::channel();
        let call = Pending {
            name: "batch_edit".into(),
            deadline: Instant::now(),
            claimed: true,
            draws: 0,
            tx,
        };
        live.pending.lock().insert(access.request.into(), call);
        assert!(access.authorized(true, || Ok(())).is_err());
        live.pending
            .lock()
            .get_mut(access.request)
            .unwrap()
            .deadline = Instant::now() + Duration::from_secs(5);
        assert!(Access {
            doc: "other",
            ..access
        }
        .authorized(true, || Ok(()))
        .is_err());
        access.authorized(false, || Ok(())).unwrap();
        assert_eq!(live.pending.lock()[access.request].draws, 0);
        assert!(stop_session(Some(access.session)));
        assert!(access
            .authorized(true, || -> Result<(), String> {
                panic!("published after Stop")
            })
            .is_err());
    }

    #[test]
    fn agent_transaction_accepts_what_the_interface_sends_for_each_paint_tool() {
        // Kept in step with `preparePaint` in src/services/mcp/batchTransaction.ts.
        let payload = json!({
            "sessionId":"s", "requestId":"r", "docId":"d", "historyKey":"-1::0",
            "tips":[{"key":"tip:a","png":"AAAA"}],
            "operations":[
                {"tool":"draw_strokes","params":{"layerId":"ink","strokes":[{
                    "color":"#000000","size":4,"opacity":1,"eraser":true,"hardness":0,"flow":0.2,
                    "points":[{"x":1,"y":2,"pressure":0.5}]
                }]}},
                {"tool":"draw_shape","params":{
                    "layerId":"ink","kind":"rounded-rect","mode":"both","start":[1,2],"end":[30,40],
                    "strokeColor":"#000000","fillColor":"#FF0000","strokeWidth":4,"opacity":1,
                    "cornerRadius":6,"polygonSides":5,"starInnerRatio":0.5,"dashed":true
                }},
                {"tool":"draw_path","params":{
                    "layerId":"ink","mode":"stroke","closed":false,"strokeWidth":4,"opacity":1,
                    "strokeColor":"#000000","fillColor":"#000000",
                    "anchors":[{"x":1,"y":2,"handleIn":null,"handleOut":[3,4]},{"x":5,"y":6,"handleIn":null,"handleOut":null}]
                }},
                {"tool":"fill_polygon","params":{
                    "layerId":"ink","points":[[0,0],[9,0],[9,9]],"color":"#00FF00","opacity":0.5
                }},
                {"tool":"retouch_stroke","params":{
                    "layerId":"ink","effect":"desaturate","size":20,"strength":0.5,"hardness":0.5,
                    "points":[{"x":1,"y":2,"pressure":1}]
                }}
            ]
        });
        let request: PaintTransaction = serde_json::from_value(payload).unwrap();
        for operation in request.operations {
            operation.into_operation().unwrap();
        }
    }

    #[test]
    fn agent_transaction_converts_path_mode_and_rejects_unsupported_operations() {
        let mut payload = json!({
            "sessionId":"s", "requestId":"r", "docId":"d", "historyKey":"1:entry:2",
            "operations":[{"tool":"draw_path","params":{
                "layerId":"ink","mode":"fill","anchors":[{"x":1,"y":2},{"x":3,"y":4}],
                "fillColor":"#ff0000","strokeColor":"#000000"
            }}]
        });
        let mut request: PaintTransaction = serde_json::from_value(payload.clone()).unwrap();
        let operation = request.operations.pop().unwrap().into_operation().unwrap();
        let PaintOperation::Path(path) = operation else {
            panic!("not a path")
        };
        assert!(!path.stroke && path.fill);
        assert_eq!(path.layer_id.as_deref(), Some("ink"));
        payload["operations"][0]["tool"] = json!("layer_create");
        assert!(serde_json::from_value::<PaintTransaction>(payload).is_err());
    }
}
