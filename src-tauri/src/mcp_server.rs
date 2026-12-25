//! Local MCP tools server for one existing or newly reserved document (Streamable HTTP).
//!
//! Off until the artist turns it on for a document (`mcp_start`). It listens on 127.0.0.1 on an
//! allocated port and accepts only requests that carry the session's bearer token, a local
//! `Host` and no browser `Origin`. It implements `initialize`, `notifications/initialized`,
//! `ping`, `tools/list` and `tools/call`; no SSE streams, batches, resources or prompts.
//!
//! The tool catalog comes from the interface (`tools` in `mcp_start`), which also performs
//! each call: Rust emits [`EVENT_MCP_REQUEST`] to the main window, the interface claims the
//! request (`mcp_claim`), does the work and answers with `mcp_respond`. Calls run one at a
//! time and expire after a deadline, after which neither a claim, an answer nor a native draw
//! for them is accepted. Stopping the session revokes the token, fails waiting calls and closes
//! the listener. Painting goes through `mcp_draw_strokes` during a claimed draw call.
//!
//! A *link* session (`mcp_link_start`) serves the permanent connection instead: it follows the
//! artist's active tab rather than one document, and the `--mcp` helper in [`crate::mcp_link`]
//! reaches it at `/link/call`. Its address and token are published in the user's private data
//! folder and removed when the session ends.
//!
//! The token is never logged or put in a URL. A one-time grant's token is never saved.

use axum::{
    body::{to_bytes, Body},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
    routing::any,
    Router,
};
use base64::Engine as _;
use ink_engine::agent_strokes::{parse_hex_color, AgentPoint, AgentStroke};
use ink_engine::brush::{BrushTextureKind, NativeBrushConfig};
use ink_engine::cpu::stroke::CpuTipStore;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};

/// Rust → main window: `{sessionId, requestId, docId, name, arguments}`.
pub const EVENT_MCP_REQUEST: &str = "aniframe-mcp-request";
/// Rust → main window when native code ends a session: `{sessionId, reason}`.
pub const EVENT_MCP_STOPPED: &str = "aniframe-mcp-stopped";

pub const LATEST_PROTOCOL_VERSION: &str = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SESSION_HEADER: &str = "mcp-session-id";
/// How the `--mcp` helper names itself, so calls of different AI clients are told apart.
pub(crate) const CLIENT_HEADER: &str = "x-aniframe-client";
const PROTOCOL_HEADER: &str = "mcp-protocol-version";

/// Room for reference pictures sent as base64.
pub(crate) const MAX_BODY_BYTES: usize = 12 * 1024 * 1024;
const BODY_DEADLINE: Duration = Duration::from_secs(10);
pub const CALL_DEADLINE: Duration = Duration::from_secs(30);
const MAX_HTTP_IN_FLIGHT: usize = 4;
/// Several agents can share the permanent connection, so their calls queue for this long.
const LINK_QUEUE_DEADLINE: Duration = Duration::from_secs(20);
const MAX_LINK_IN_FLIGHT: usize = 16;
const MAX_TOOLS: usize = 96;
const MAX_TOOL_NAME: usize = 64;
const MAX_TOOL_DESCRIPTION: usize = 8 * 1024;
const MAX_CATALOG_BYTES: usize = 512 * 1024;
const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
const MAX_RESULT_ITEMS: usize = 32;
/// Brush tip images one draw call may bring along, and their size limit.
const MAX_WIRE_TIPS: usize = 32;
const MAX_WIRE_TIP_BYTES: usize = 8 * 1024 * 1024;
/// Tools whose claimed call may paint with `mcp_draw_strokes`.
#[cfg(test)]
const DRAW_TOOLS: [&str; 2] = ["draw_strokes", "draw_shape"];
/// Runs several drawing tools in one call, each with its own native draw.
const BATCH_TOOL: &str = "batch_edit";
const MAX_BATCH_DRAWS: u32 = 40;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpRequestEvent {
    pub session_id: String,
    pub request_id: String,
    pub doc_id: String,
    pub name: String,
    pub arguments: Value,
    /// The same for every call of one client, and different between clients.
    pub client_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStoppedEvent {
    pub session_id: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStartResult {
    pub url: String,
    pub token: String,
    pub session_id: String,
    pub doc_id: String,
}

/// The permanent connection, and the command an AI client runs to use it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpLinkResult {
    pub session_id: String,
    pub command: String,
    pub args: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpDrawResult {
    pub modified: bool,
}

/// How a session reaches the interface.
pub trait McpEvents: Send + Sync {
    /// Delivers a tool call. An error fails the call at once.
    fn request(&self, event: &McpRequestEvent) -> Result<(), String>;
    /// Native code ended the session (document closed, switched away, window gone).
    fn stopped(&self, event: &McpStoppedEvent);
}

struct Pending {
    name: String,
    deadline: Instant,
    claimed: bool,
    draws: u32,
    tx: oneshot::Sender<Value>,
}

struct Session {
    id: String,
    /// The one document a grant covers, or `None` for a link that follows the active tab.
    doc_id: Option<String>,
    /// Where a link session is published for the `--mcp` helper.
    link_file: Option<PathBuf>,
    port: u16,
    token_digest: [u8; 32],
    tools: Vec<Value>,
    tool_names: HashSet<String>,
    call_deadline: Duration,
    mcp_session: Mutex<Option<String>>,
    pending: Mutex<HashMap<String, Pending>>,
    call_slot: Arc<Semaphore>,
    http_slots: Arc<Semaphore>,
    revoked: AtomicBool,
    shutdown: Mutex<Option<oneshot::Sender<()>>>,
    events: Arc<dyn McpEvents>,
}

impl Session {
    /// Idempotent. Fails waiting calls (their senders drop) and closes the listener.
    fn revoke(&self) {
        self.revoked.store(true, Ordering::Release);
        self.pending.lock().clear();
        *self.mcp_session.lock() = None;
        if let Some(path) = &self.link_file {
            crate::mcp_link::withdraw(path, &self.id);
        }
        if let Some(tx) = self.shutdown.lock().take() {
            let _ = tx.send(());
        }
    }
}

static ACTIVE: LazyLock<Mutex<Option<Arc<Session>>>> = LazyLock::new(|| Mutex::new(None));

fn live_session(session_id: &str) -> Option<Arc<Session>> {
    ACTIVE
        .lock()
        .as_ref()
        .filter(|s| s.id == session_id && !s.revoked.load(Ordering::Acquire))
        .cloned()
}

fn random_hex(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf)
        .map_err(|e| format!("Secure random numbers unavailable: {e}"))?;
    Ok(hex::encode(buf))
}

fn digest(s: &[u8]) -> [u8; 32] {
    Sha256::digest(s).into()
}

/// Compares fixed-size digests without an early exit.
fn digests_equal(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter()
        .zip(b.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

fn valid_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_TOOL_NAME
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
}

/// Checks the catalog the interface offers. Each tool is `{name, description, inputSchema}`
/// with optional `title`, `outputSchema` and `annotations`.
fn validate_tools(tools: Vec<Value>) -> Result<(Vec<Value>, HashSet<String>), String> {
    if tools.len() > MAX_TOOLS {
        return Err(format!("At most {MAX_TOOLS} tools can be offered"));
    }
    let size = serde_json::to_vec(&tools)
        .map(|v| v.len())
        .unwrap_or(usize::MAX);
    if size > MAX_CATALOG_BYTES {
        return Err("The tool catalog is too large".into());
    }
    let mut names = HashSet::new();
    for (i, tool) in tools.iter().enumerate() {
        let obj = tool
            .as_object()
            .ok_or_else(|| format!("Tool {i} is not an object"))?;
        for key in obj.keys() {
            if !matches!(
                key.as_str(),
                "name" | "title" | "description" | "inputSchema" | "outputSchema" | "annotations"
            ) {
                return Err(format!("Tool {i} has an unsupported field: {key}"));
            }
        }
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .filter(|n| valid_tool_name(n))
            .ok_or_else(|| format!("Tool {i} needs a name of letters, digits, _ - or ."))?;
        if !names.insert(name.to_string()) {
            return Err(format!("Tool {name} is listed twice"));
        }
        let description = obj
            .get("description")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("Tool {name} needs a description"))?;
        if description.len() > MAX_TOOL_DESCRIPTION {
            return Err(format!("Tool {name} has a description that is too long"));
        }
        for key in ["inputSchema", "outputSchema"] {
            match obj.get(key) {
                None if key == "outputSchema" => {}
                Some(Value::Object(s)) if s.get("type") == Some(&json!("object")) => {}
                _ => {
                    return Err(format!(
                        "Tool {name} needs an object {key} with type \"object\""
                    ))
                }
            }
        }
        if obj.get("title").is_some_and(|t| !t.is_string()) {
            return Err(format!("Tool {name} has a title that is not text"));
        }
        if obj.get("annotations").is_some_and(|a| !a.is_object()) {
            return Err(format!(
                "Tool {name} has annotations that are not an object"
            ));
        }
    }
    Ok((tools, names))
}

/// Starts a session for `doc_id`, ending any previous one. Returns the endpoint and token.
pub async fn start_session(
    doc_id: String,
    tools: Vec<Value>,
    events: Arc<dyn McpEvents>,
    call_deadline: Duration,
) -> Result<McpStartResult, String> {
    if doc_id.is_empty() {
        return Err("A document is required".into());
    }
    open_session(Some(doc_id), None, tools, events, call_deadline).await
}

/// Starts the permanent connection, ending any previous session, and publishes it at
/// `link_file` for the `--mcp` helper.
pub async fn start_link_session(
    link_file: PathBuf,
    tools: Vec<Value>,
    events: Arc<dyn McpEvents>,
    call_deadline: Duration,
) -> Result<McpStartResult, String> {
    let started = open_session(
        None,
        Some(link_file.clone()),
        tools.clone(),
        events,
        call_deadline,
    )
    .await?;
    let published = crate::mcp_link::publish(
        &link_file,
        &started.session_id,
        &started.url,
        &started.token,
        tools,
    );
    if let Err(e) = published {
        stop_session(Some(&started.session_id));
        return Err(format!("Could not save the agent connection: {e}"));
    }
    Ok(started)
}

async fn open_session(
    doc_id: Option<String>,
    link_file: Option<PathBuf>,
    tools: Vec<Value>,
    events: Arc<dyn McpEvents>,
    call_deadline: Duration,
) -> Result<McpStartResult, String> {
    let http_in_flight = if link_file.is_some() {
        MAX_LINK_IN_FLIGHT
    } else {
        MAX_HTTP_IN_FLIGHT
    };
    let (tools, tool_names) = validate_tools(tools)?;
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|e| format!("Could not open a local port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read the local port: {e}"))?
        .port();
    let token = random_hex(32)?;
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let session = Arc::new(Session {
        id: random_hex(16)?,
        doc_id,
        link_file,
        port,
        token_digest: digest(token.as_bytes()),
        tools,
        tool_names,
        call_deadline,
        mcp_session: Mutex::new(None),
        pending: Mutex::new(HashMap::new()),
        call_slot: Arc::new(Semaphore::new(1)),
        http_slots: Arc::new(Semaphore::new(http_in_flight)),
        revoked: AtomicBool::new(false),
        shutdown: Mutex::new(Some(shutdown_tx)),
        events,
    });
    let router = Router::new()
        .route("/mcp", any(handle_mcp))
        .route("/link/call", any(handle_link_call))
        .fallback(any(handle_other))
        .with_state(Arc::clone(&session));
    let previous = ACTIVE.lock().replace(Arc::clone(&session));
    if let Some(prev) = previous {
        prev.revoke();
    }
    tokio::spawn(async move {
        let _ = axum::serve(listener, router)
            .with_graceful_shutdown(async {
                let _ = shutdown_rx.await;
            })
            .await;
    });
    Ok(McpStartResult {
        url: format!("http://127.0.0.1:{port}/mcp"),
        token,
        session_id: session.id.clone(),
        doc_id: session.doc_id.clone().unwrap_or_default(),
    })
}

/// Stops `session_id`, or any session when `None`. Returns whether a session ended.
pub fn stop_session(session_id: Option<&str>) -> bool {
    let ended = {
        let mut active = ACTIVE.lock();
        match (active.as_ref(), session_id) {
            (Some(s), Some(id)) if s.id != id => None,
            (Some(_), _) => active.take(),
            (None, _) => None,
        }
    };
    match ended {
        Some(s) => {
            s.revoke();
            true
        }
        None => false,
    }
}

/// Ends the session if it is for `doc_id` (`closed`), or else if it is for a document other
/// than `doc_id`, which just became active. A link follows the artist, so neither ends it.
fn revoke_for_document(doc_id: &str, closed: bool, reason: &str) {
    let ended = {
        let mut active = ACTIVE.lock();
        let granted = active.as_ref().and_then(|s| s.doc_id.as_deref());
        let hit = granted.is_some_and(|id| (id == doc_id) == closed);
        if hit {
            active.take()
        } else {
            None
        }
    };
    if let Some(s) = ended {
        s.revoke();
        s.events.stopped(&McpStoppedEvent {
            session_id: s.id.clone(),
            reason: reason.into(),
        });
    }
}

/// The document was closed.
pub fn notify_document_closed(doc_id: &str) {
    revoke_for_document(doc_id, true, "documentClosed");
}

/// Another document became active.
pub fn notify_document_switched(active_doc_id: &str) {
    revoke_for_document(active_doc_id, false, "documentSwitched");
}

/// The main window is gone.
pub fn notify_window_closed() {
    if let Some(s) = ACTIVE.lock().take() {
        s.revoke();
    }
}

/// Marks a waiting call as being handled. `false` if it is unknown, expired or claimed.
pub fn claim(session_id: &str, request_id: &str) -> bool {
    let Some(s) = live_session(session_id) else {
        return false;
    };
    let mut pending = s.pending.lock();
    match pending.get_mut(request_id) {
        Some(p) if !p.claimed && Instant::now() < p.deadline => {
            p.claimed = true;
            true
        }
        _ => false,
    }
}

/// Keeps the parts of an MCP `CallToolResult` the client needs, within size limits.
fn sanitize_result(result: Value) -> Result<Value, String> {
    let Value::Object(obj) = result else {
        return Err("The result must be an object".into());
    };
    for key in obj.keys() {
        if !matches!(key.as_str(), "content" | "structuredContent" | "isError") {
            return Err(format!("Unsupported result field: {key}"));
        }
    }
    let content = obj
        .get("content")
        .and_then(Value::as_array)
        .ok_or("The result needs a content array")?;
    if content.len() > MAX_RESULT_ITEMS {
        return Err("The result has too many content items".into());
    }
    for item in content {
        let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();
        let ok = match kind {
            "text" => item.get("text").is_some_and(Value::is_string),
            "image" => {
                item.get("data").is_some_and(Value::is_string)
                    && matches!(
                        item.get("mimeType").and_then(Value::as_str),
                        Some("image/png" | "image/jpeg" | "image/webp")
                    )
            }
            _ => false,
        };
        if !ok {
            return Err("Each content item must be text or a PNG, JPEG or WebP image".into());
        }
    }
    if obj.get("structuredContent").is_some_and(|v| !v.is_object()) {
        return Err("structuredContent must be an object".into());
    }
    if obj.get("isError").is_some_and(|v| !v.is_boolean()) {
        return Err("isError must be true or false".into());
    }
    let out = Value::Object(obj);
    let size = serde_json::to_vec(&out)
        .map(|v| v.len())
        .unwrap_or(usize::MAX);
    if size > MAX_RESULT_BYTES {
        return Err("The result is too large".into());
    }
    Ok(out)
}

fn tool_error(text: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

/// Answers a claimed or waiting call. Fails if the call expired or the session ended.
pub fn respond(session_id: &str, request_id: &str, result: Value) -> Result<(), String> {
    let s = live_session(session_id).ok_or("The agent session has ended")?;
    let pending = s
        .pending
        .lock()
        .remove(request_id)
        .ok_or("The request expired or was already answered")?;
    match sanitize_result(result) {
        Ok(r) => {
            let _ = pending.tx.send(r);
            Ok(())
        }
        Err(e) => {
            let _ = pending
                .tx
                .send(tool_error("Aniframe could not complete this call."));
            Err(e)
        }
    }
}

/// Allows the native draw of a claimed, unexpired draw call on the session's document: one, or
/// a bounded number for a batch. A link has no fixed document; the draw itself only accepts the
/// active one.
#[cfg(test)]
pub fn authorize_draw(session_id: &str, request_id: &str, doc_id: &str) -> Result<(), String> {
    let s = live_session(session_id).ok_or("The agent session has ended")?;
    if s.doc_id.as_deref().is_some_and(|granted| granted != doc_id) {
        return Err("The agent may only draw in the document it was given".into());
    }
    let mut pending = s.pending.lock();
    let p = pending
        .get_mut(request_id)
        .ok_or("The request expired or was already answered")?;
    if !p.claimed {
        return Err("The request was not claimed".into());
    }
    if Instant::now() >= p.deadline {
        return Err("The request expired".into());
    }
    let allowed = match p.name.as_str() {
        BATCH_TOOL => MAX_BATCH_DRAWS,
        name if DRAW_TOOLS.contains(&name) => 1,
        _ => return Err("This tool cannot draw".into()),
    };
    if p.draws >= allowed {
        return Err("This request already drew".into());
    }
    p.draws += 1;
    Ok(())
}

/// The session's document, if `session_id` is live.
#[cfg(test)]
fn session_document(session_id: &str) -> Option<String> {
    live_session(session_id).and_then(|s| s.doc_id.clone())
}

// ---------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------

fn plain(status: StatusCode, text: &str) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from(text.to_string()))
        .unwrap_or_default()
}

fn json_response(status: StatusCode, body: &Value, session: Option<&str>) -> Response {
    let mut b = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CACHE_CONTROL, "no-store");
    if let Some(id) = session {
        b = b.header(SESSION_HEADER, id);
    }
    b.body(Body::from(body.to_string())).unwrap_or_default()
}

fn rpc_result(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn header_str<'a>(headers: &'a HeaderMap, name: impl header::AsHeaderName) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Rejects requests that are not from a local, authenticated, non-browser client.
fn check_access(s: &Session, headers: &HeaderMap) -> Result<(), Response> {
    if s.revoked.load(Ordering::Acquire) {
        return Err(plain(StatusCode::NOT_FOUND, "Agent access is off"));
    }
    let host_ok = header_str(headers, header::HOST).is_some_and(|h| {
        h == format!("127.0.0.1:{}", s.port) || h == format!("localhost:{}", s.port)
    });
    if !host_ok || headers.get_all(header::HOST).iter().count() != 1 {
        return Err(plain(StatusCode::FORBIDDEN, "Host not allowed"));
    }
    if headers.contains_key(header::ORIGIN) {
        return Err(plain(
            StatusCode::FORBIDDEN,
            "Browser requests are not allowed",
        ));
    }
    let token = header_str(headers, header::AUTHORIZATION).and_then(|v| v.strip_prefix("Bearer "));
    let authorized = headers.get_all(header::AUTHORIZATION).iter().count() == 1
        && token.is_some_and(|t| digests_equal(&digest(t.as_bytes()), &s.token_digest));
    if !authorized {
        let mut r = plain(StatusCode::UNAUTHORIZED, "A valid bearer token is required");
        r.headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
        return Err(r);
    }
    Ok(())
}

async fn handle_other(State(s): State<Arc<Session>>, req: Request) -> Response {
    if let Err(r) = check_access(&s, req.headers()) {
        return r;
    }
    plain(StatusCode::NOT_FOUND, "Not found")
}

/// One tool call from the `--mcp` helper: `{name, arguments}` in, `{result}` or
/// `{error: {code, message}}` out. The helper speaks MCP to the client itself, so any number of
/// clients can come and go without an MCP session here.
async fn handle_link_call(State(s): State<Arc<Session>>, req: Request) -> Response {
    if let Err(r) = check_access(&s, req.headers()) {
        return r;
    }
    if s.link_file.is_none() {
        return plain(StatusCode::NOT_FOUND, "Not found");
    }
    let client_id = header_str(req.headers(), CLIENT_HEADER)
        .unwrap_or_default()
        .chars()
        .take(64)
        .collect();
    let (_slot, _, msg) = match read_json_post(&s, req).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    // An empty call only asks whether the connection is alive.
    let body = if msg == json!({}) {
        json!({ "result": {} })
    } else {
        match call_tool(&s, Some(&msg), Some(LINK_QUEUE_DEADLINE), client_id).await {
            Ok(result) => json!({ "result": result }),
            Err((code, message)) => json!({ "error": { "code": code, "message": message } }),
        }
    };
    json_response(StatusCode::OK, &body, None)
}

async fn handle_mcp(State(s): State<Arc<Session>>, req: Request) -> Response {
    if let Err(r) = check_access(&s, req.headers()) {
        return r;
    }
    let (_slot, headers, msg) = match read_json_post(&s, req).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    handle_message(&s, &headers, msg).await
}

/// Checks an authorized request and reads its JSON body. The permit bounds requests in flight.
async fn read_json_post(
    s: &Session,
    req: Request,
) -> Result<(OwnedSemaphorePermit, HeaderMap, Value), Response> {
    if req.method() != Method::POST {
        let mut r = plain(StatusCode::METHOD_NOT_ALLOWED, "Only POST is supported");
        r.headers_mut()
            .insert(header::ALLOW, HeaderValue::from_static("POST"));
        return Err(r);
    }
    let Ok(slot) = Arc::clone(&s.http_slots).try_acquire_owned() else {
        return Err(plain(StatusCode::TOO_MANY_REQUESTS, "Too many requests"));
    };
    let headers = req.headers().clone();
    let is_json = header_str(&headers, header::CONTENT_TYPE).is_some_and(|c| {
        c.split(';')
            .next()
            .is_some_and(|m| m.trim().eq_ignore_ascii_case("application/json"))
    });
    if !is_json {
        return Err(plain(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Content-Type must be application/json",
        ));
    }
    if let Some(accept) = header_str(&headers, header::ACCEPT) {
        let ok = accept.split(',').any(|m| {
            let m = m.split(';').next().unwrap_or("").trim();
            m.eq_ignore_ascii_case("application/json") || m == "*/*" || m == "application/*"
        });
        if !ok {
            return Err(plain(
                StatusCode::NOT_ACCEPTABLE,
                "Accept must allow application/json",
            ));
        }
    }
    if let Some(v) = header_str(&headers, PROTOCOL_HEADER) {
        if !SUPPORTED_PROTOCOL_VERSIONS.contains(&v) {
            return Err(plain(
                StatusCode::BAD_REQUEST,
                "Unsupported MCP-Protocol-Version",
            ));
        }
    } else if headers.contains_key(PROTOCOL_HEADER) {
        return Err(plain(
            StatusCode::BAD_REQUEST,
            "Unsupported MCP-Protocol-Version",
        ));
    }
    let body = match tokio::time::timeout(BODY_DEADLINE, to_bytes(req.into_body(), MAX_BODY_BYTES))
        .await
    {
        Ok(Ok(b)) => b,
        Ok(Err(_)) => {
            return Err(plain(
                StatusCode::PAYLOAD_TOO_LARGE,
                "The request is too large",
            ))
        }
        Err(_) => {
            return Err(plain(
                StatusCode::REQUEST_TIMEOUT,
                "The request took too long",
            ))
        }
    };
    match serde_json::from_slice(&body) {
        Ok(msg) => Ok((slot, headers, msg)),
        Err(_) => Err(json_response(
            StatusCode::BAD_REQUEST,
            &rpc_error(&Value::Null, -32700, "Parse error"),
            None,
        )),
    }
}

fn valid_id(id: &Value) -> bool {
    id.is_string() || id.as_i64().is_some() || id.as_u64().is_some()
}

async fn handle_message(s: &Arc<Session>, headers: &HeaderMap, msg: Value) -> Response {
    let invalid = |id: &Value, text: &str| {
        json_response(StatusCode::BAD_REQUEST, &rpc_error(id, -32600, text), None)
    };
    let Value::Object(obj) = msg else {
        return invalid(
            &Value::Null,
            "Batches and non-object messages are not supported",
        );
    };
    if obj.get("jsonrpc") != Some(&json!("2.0")) {
        return invalid(&Value::Null, "jsonrpc must be \"2.0\"");
    }
    let id = obj.get("id").cloned();
    if let Some(ref id) = id {
        if !valid_id(id) {
            return invalid(&Value::Null, "id must be a string or an integer");
        }
    }
    let method = obj.get("method").and_then(Value::as_str);
    let is_response = obj.contains_key("result") || obj.contains_key("error");

    if method == Some("initialize") {
        let Some(id) = id else {
            return invalid(&Value::Null, "initialize must be a request");
        };
        return initialize(s, &id, obj.get("params"));
    }

    // Everything after initialize must name the current MCP session.
    let current = s.mcp_session.lock().clone();
    match (header_str(headers, SESSION_HEADER), current) {
        (None, _) => {
            return plain(
                StatusCode::BAD_REQUEST,
                "Mcp-Session-Id is required; initialize first",
            )
        }
        (Some(given), Some(cur)) if given == cur => {}
        _ => return plain(StatusCode::NOT_FOUND, "Unknown or expired MCP session"),
    }

    match (method, id) {
        // Notifications (initialized, cancelled, ...) and responses need no answer.
        (Some(_), None) => Response::builder()
            .status(StatusCode::ACCEPTED)
            .body(Body::empty())
            .unwrap_or_default(),
        (None, Some(_)) if is_response => Response::builder()
            .status(StatusCode::ACCEPTED)
            .body(Body::empty())
            .unwrap_or_default(),
        (Some(m), Some(id)) => {
            let params = obj.get("params");
            let body = match m {
                "ping" => rpc_result(&id, json!({})),
                "tools/list" => match params {
                    None => rpc_result(&id, json!({ "tools": s.tools })),
                    Some(Value::Object(p)) if p.keys().all(|k| k == "cursor" || k == "_meta") => {
                        rpc_result(&id, json!({ "tools": s.tools }))
                    }
                    _ => rpc_error(&id, -32602, "Invalid params"),
                },
                // Over HTTP a client is its MCP session.
                "tools/call" => match call_tool(s, params, None, header_str(headers, SESSION_HEADER).unwrap_or_default().into()).await {
                    Ok(result) => rpc_result(&id, result),
                    Err((code, message)) => rpc_error(&id, code, &message),
                },
                _ => rpc_error(&id, -32601, "Method not found"),
            };
            json_response(StatusCode::OK, &body, None)
        }
        _ => invalid(
            &Value::Null,
            "Not a JSON-RPC request, notification or response",
        ),
    }
}

const PURPOSE: &str =
    "Aniframe is a desktop drawing and frame-by-frame animation app on this computer. These tools \
     work on the same canvas as the artist. Use them without being told whenever the user asks to \
     draw, sketch, paint, ink, colour, storyboard, make an animatic, design a character, \
     expression, prop or background sheet, pose or block out a 3D reference, make key poses, \
     in-betweens or an animation, or to look at, change or export what is open in Aniframe, even \
     if they do not name Aniframe.";
const WORKFLOW: &str =
    "Start with canvas_state, then read aniframe_guide, and call canvas_new if needsCanvas \
     (drawing for a still, animation for motion, loops or keyframes). Edit with the latest \
     expectedRevision. Every action answers with a picture of its result: look at it before the \
     next action, work in small passes and fix what is wrong first. canvas_preview is for another \
     place or a closer look. Never retry a write blindly: read canvas_state first. For the canvas \
     work itself use only these tools, not desktop automation or drawing scripts. Reading the \
     user's project notes and storyboard files with other tools is fine.";
/// How a one-time grant behaves. The permanent connection's helper says its own.
const GRANT: &str = "Access covers only the canvas the artist allowed; if it has ended, ask them \
    to allow access again.";

/// What a client's model reads when it connects: what Aniframe is and when to use it, how this
/// `connection` behaves, then how to work.
pub(crate) fn instructions(connection: &str) -> String {
    format!("{PURPOSE} {connection} {WORKFLOW}")
}

pub(crate) fn negotiate_version(requested: &str) -> &str {
    if SUPPORTED_PROTOCOL_VERSIONS.contains(&requested) {
        requested
    } else {
        LATEST_PROTOCOL_VERSION
    }
}

fn initialize(s: &Session, id: &Value, params: Option<&Value>) -> Response {
    let requested = params
        .and_then(|p| p.get("protocolVersion"))
        .and_then(Value::as_str);
    let Some(requested) = requested else {
        return json_response(
            StatusCode::OK,
            &rpc_error(id, -32602, "protocolVersion is required"),
            None,
        );
    };
    let version = negotiate_version(requested);
    let Ok(mcp_session) = random_hex(16) else {
        return json_response(
            StatusCode::OK,
            &rpc_error(id, -32603, "Internal error"),
            None,
        );
    };
    *s.mcp_session.lock() = Some(mcp_session.clone());
    let result = json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": { "name": "aniframe", "version": env!("CARGO_PKG_VERSION") },
        "instructions": instructions(GRANT),
    });
    json_response(StatusCode::OK, &rpc_result(id, result), Some(&mcp_session))
}

struct ForgetOnDrop {
    session: Arc<Session>,
    request_id: String,
}

impl Drop for ForgetOnDrop {
    fn drop(&mut self) {
        self.session.pending.lock().remove(&self.request_id);
    }
}

/// Runs one `{name, arguments}` call through the interface. `Err` is a JSON-RPC code and message
/// for a call that cannot be made; a tool that ran and failed is an `Ok` with `isError`. Calls
/// run one at a time: with `queue`, wait that long for the one before to finish.
async fn call_tool(
    s: &Arc<Session>,
    params: Option<&Value>,
    queue: Option<Duration>,
    client_id: String,
) -> Result<Value, (i64, String)> {
    let invalid = |message: String| Err((-32602, message));
    let Some(Value::Object(p)) = params else {
        return invalid("tools/call needs params".into());
    };
    if let Some(k) = p
        .keys()
        .find(|k| !matches!(k.as_str(), "name" | "arguments" | "_meta"))
    {
        return invalid(format!("Unknown field: {k}"));
    }
    let Some(name) = p.get("name").and_then(Value::as_str) else {
        return invalid("name is required".into());
    };
    if !s.tool_names.contains(name) {
        return invalid(format!("Unknown tool: {name}"));
    }
    let arguments = match p.get("arguments") {
        None => Value::Object(Map::new()),
        Some(v @ Value::Object(_)) => v.clone(),
        Some(_) => return invalid("arguments must be an object".into()),
    };
    let slot = Arc::clone(&s.call_slot);
    let acquired = match queue {
        None => slot.try_acquire_owned().ok(),
        Some(wait) => tokio::time::timeout(wait, slot.acquire_owned())
            .await
            .ok()
            .and_then(Result::ok),
    };
    let Some(_call) = acquired else {
        return Ok(tool_error(
            "Another Aniframe tool call is still running. Wait for it, then try again.",
        ));
    };
    let Ok(request_id) = random_hex(16) else {
        return Err((-32603, "Internal error".into()));
    };
    let (tx, rx) = oneshot::channel();
    s.pending.lock().insert(
        request_id.clone(),
        Pending {
            name: name.to_string(),
            deadline: Instant::now() + s.call_deadline,
            claimed: false,
            draws: 0,
            tx,
        },
    );
    // If the client disconnects, this handler is dropped: forget the call so it cannot be
    // claimed or draw afterwards.
    let _forget = ForgetOnDrop {
        session: Arc::clone(s),
        request_id: request_id.clone(),
    };
    let event = McpRequestEvent {
        session_id: s.id.clone(),
        request_id: request_id.clone(),
        doc_id: s.doc_id.clone().unwrap_or_default(),
        name: name.to_string(),
        arguments,
        client_id,
    };
    if s.revoked.load(Ordering::Acquire) || s.events.request(&event).is_err() {
        s.pending.lock().remove(&request_id);
        return Ok(tool_error("Aniframe is not available to handle this call."));
    }
    Ok(match tokio::time::timeout(s.call_deadline, rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => tool_error("Agent access was turned off in Aniframe."),
        Err(_) => {
            let was_claimed = s
                .pending
                .lock()
                .remove(&request_id)
                .is_some_and(|p| p.claimed);
            tool_error(if was_claimed {
                "The call timed out. It may or may not have changed the canvas; read the canvas \
                 state before trying again."
            } else {
                "The call timed out before Aniframe started it. Nothing was changed."
            })
        }
    })
}

// ---------------------------------------------------------------------------------------------
// Tauri commands (main window only)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WirePoint {
    pub x: f64,
    pub y: f64,
    pub pressure: f64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireStroke {
    pub color: String,
    pub size: f64,
    pub opacity: f64,
    pub points: Vec<WirePoint>,
    #[serde(default)]
    pub eraser: bool,
    #[serde(default)]
    pub hardness: Option<f64>,
    #[serde(default)]
    pub flow: Option<f64>,
    #[serde(default)]
    pub grain: Option<f64>,
    /// A brush preset, as the interface sends it for the artist's own strokes.
    #[serde(default)]
    pub brush: Option<Box<NativeBrushConfig>>,
}

/// The image of a brush tip that strokes refer to by `key`, as base64 PNG.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireTip {
    pub key: String,
    pub png: String,
}

pub fn decode_tips(tips: Vec<WireTip>) -> Result<CpuTipStore, String> {
    if tips.len() > MAX_WIRE_TIPS {
        return Err("The brush has too many tip images".into());
    }
    let mut store = CpuTipStore::new();
    for tip in tips {
        if tip.png.len() > MAX_WIRE_TIP_BYTES {
            return Err("A brush tip image is too large".into());
        }
        let png = base64::engine::general_purpose::STANDARD
            .decode(tip.png)
            .map_err(|_| "A brush tip image could not be read")?;
        store.upload(tip.key, BrushTextureKind::Tip, true, 0, 0, png)?;
    }
    Ok(store)
}

/// Converts wire strokes, refusing values that do not fit the engine's types. Ranges are
/// checked by the engine.
pub fn convert_strokes(strokes: Vec<WireStroke>) -> Result<Vec<AgentStroke>, String> {
    let f32_of = |v: f64, what: &str| -> Result<f32, String> {
        if v.is_finite() && v.abs() <= f64::from(f32::MAX) {
            Ok(v as f32)
        } else {
            Err(format!("{what} must be a finite number"))
        }
    };
    strokes
        .into_iter()
        .enumerate()
        .map(|(i, s)| {
            Ok(AgentStroke {
                color: parse_hex_color(&s.color)
                    .ok_or_else(|| format!("Stroke {i}: color must be #RRGGBB"))?,
                size: f32_of(s.size, "size")?,
                opacity: f32_of(s.opacity, "opacity")?,
                points: s
                    .points
                    .into_iter()
                    .map(|p| {
                        Ok(AgentPoint {
                            x: p.x,
                            y: p.y,
                            pressure: f32_of(p.pressure, "pressure")?,
                        })
                    })
                    .collect::<Result<_, String>>()?,
                eraser: s.eraser,
                hardness: f32_of(s.hardness.unwrap_or(1.0), "hardness")?,
                flow: f32_of(s.flow.unwrap_or(1.0), "flow")?,
                grain: f32_of(s.grain.unwrap_or(0.0), "grain")?,
                brush: s.brush,
            })
        })
        .collect()
}

pub(crate) fn require_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == crate::MAIN_WINDOW_LABEL {
        Ok(())
    } else {
        Err("Only the main window may control agent access".into())
    }
}

struct TauriEvents(tauri::AppHandle);

impl McpEvents for TauriEvents {
    fn request(&self, event: &McpRequestEvent) -> Result<(), String> {
        use tauri::Emitter;
        self.0
            .emit_to(crate::MAIN_WINDOW_LABEL, EVENT_MCP_REQUEST, event)
            .map_err(|e| e.to_string())
    }

    fn stopped(&self, event: &McpStoppedEvent) {
        use tauri::Emitter;
        let _ = self
            .0
            .emit_to(crate::MAIN_WINDOW_LABEL, EVENT_MCP_STOPPED, event);
    }
}

#[tauri::command]
pub async fn mcp_start(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    doc_id: Option<String>,
    tools: Vec<Value>,
) -> Result<McpStartResult, String> {
    require_main(&window)?;
    let doc_id = grant_target(doc_id, &tools)?;
    start_session(doc_id, tools, Arc::new(TauriEvents(app)), CALL_DEADLINE).await
}

/// Turns on the permanent connection. The published file, not this result, carries the token.
#[tauri::command]
pub async fn mcp_link_start(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    tools: Vec<Value>,
) -> Result<McpLinkResult, String> {
    require_main(&window)?;
    let identity = app.config().identifier.clone();
    let link_file =
        crate::mcp_link::link_file(&identity).ok_or("No private data folder was found")?;
    let (command, args) = crate::mcp_link::helper_command(&identity)?;
    let started =
        start_link_session(link_file, tools, Arc::new(TauriEvents(app)), CALL_DEADLINE).await?;
    Ok(McpLinkResult {
        session_id: started.session_id,
        command,
        args,
    })
}

// Bind the same immutable ID before and after creation. Neither the model nor a
// later tab switch can choose an existing document for a new-canvas grant.
fn grant_target(doc_id: Option<String>, tools: &[Value]) -> Result<String, String> {
    let creates = tools
        .iter()
        .any(|tool| tool.get("name").and_then(Value::as_str) == Some("canvas_new"));
    match (doc_id, creates) {
        (None, true) => Ok(format!("doc-agent-{}", random_hex(16)?)),
        (Some(id), false) => {
            crate::native_docs::require_active_document(&id)?;
            Ok(id)
        }
        _ => Err("Tool catalog does not match the document grant".into()),
    }
}

/// `turned_off` records that the artist switched access off, so that helpers neither open the app
/// nor tell the agent to. Turning it on publishes a fresh link, which clears it.
#[tauri::command]
pub fn mcp_stop(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    session_id: Option<String>,
    turned_off: Option<bool>,
) -> Result<bool, String> {
    require_main(&window)?;
    let stopped = stop_session(session_id.as_deref());
    if turned_off == Some(true) {
        let link_file = crate::mcp_link::link_file(&app.config().identifier)
            .ok_or("No private data folder was found")?;
        crate::mcp_link::turn_off(&link_file)?;
    }
    Ok(stopped)
}

#[tauri::command]
pub fn mcp_claim(
    window: tauri::WebviewWindow,
    session_id: String,
    request_id: String,
) -> Result<bool, String> {
    require_main(&window)?;
    Ok(claim(&session_id, &request_id))
}

#[tauri::command]
pub fn mcp_respond(
    window: tauri::WebviewWindow,
    session_id: String,
    request_id: String,
    result: Value,
) -> Result<(), String> {
    require_main(&window)?;
    respond(&session_id, &request_id, result)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mcp_draw_strokes(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    session_id: String,
    request_id: String,
    doc_id: String,
    layer_id: String,
    strokes: Vec<WireStroke>,
    tips: Option<Vec<WireTip>>,
) -> Result<McpDrawResult, String> {
    require_main(&window)?;
    let strokes = convert_strokes(strokes)?;
    let mut tips = decode_tips(tips.unwrap_or_default())?;
    let doc = doc_id.clone();
    let (modified, history) = tauri::async_runtime::spawn_blocking(move || {
        agent_batch::draw_strokes(
            &session_id,
            &request_id,
            &doc,
            &layer_id,
            strokes,
            &mut tips,
        )
    })
    .await
    .map_err(|e| format!("Agent draw worker failed: {e}"))??;
    if modified {
        crate::emit_doc_history(&app, &doc_id, &history);
    }
    Ok(McpDrawResult { modified })
}

/// Claimed paint requests, authorized again at the moment they are published.
#[path = "agent_batch.rs"]
pub(crate) mod agent_batch;

#[cfg(test)]
#[path = "mcp_server_tests.rs"]
pub(crate) mod tests;
