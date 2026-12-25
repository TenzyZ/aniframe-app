//! MCP wire tests against the real listener over TCP, plus the native draw path.

use super::*;
use std::sync::mpsc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Sessions are process-wide; tests take turns.
pub(crate) static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct TestEvents {
    requests: Mutex<mpsc::Sender<McpRequestEvent>>,
    stopped: Mutex<Vec<McpStoppedEvent>>,
}

impl McpEvents for TestEvents {
    fn request(&self, event: &McpRequestEvent) -> Result<(), String> {
        self.requests
            .lock()
            .send(event.clone())
            .map_err(|e| e.to_string())
    }
    fn stopped(&self, event: &McpStoppedEvent) {
        self.stopped.lock().push(event.clone());
    }
}

fn tools() -> Vec<Value> {
    vec![
        json!({"name": "canvas_state", "description": "Read the canvas", "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}}),
        json!({"name": "draw_strokes", "description": "Paint strokes", "inputSchema": {"type": "object"}}),
    ]
}

#[test]
fn creation_grants_reserve_distinct_ids_and_cannot_target_an_existing_tab() {
    let mut catalog = tools();
    assert!(grant_target(None, &catalog).is_err());
    catalog.push(json!({"name":"canvas_new"}));
    assert!(grant_target(Some("doc-1".into()), &catalog).is_err());
    let first = grant_target(None, &catalog).unwrap();
    assert!(first.starts_with("doc-agent-"));
    assert_ne!(first, grant_target(None, &catalog).unwrap());
}

struct Harness {
    start: McpStartResult,
    port: u16,
    events: Arc<TestEvents>,
    rx: mpsc::Receiver<McpRequestEvent>,
}

async fn start(deadline: Duration) -> Harness {
    let (tx, rx) = mpsc::channel();
    let events = Arc::new(TestEvents {
        requests: Mutex::new(tx),
        stopped: Mutex::new(Vec::new()),
    });
    let start = start_session("doc-1".into(), tools(), events.clone(), deadline)
        .await
        .unwrap();
    let port = start
        .url
        .trim_start_matches("http://127.0.0.1:")
        .trim_end_matches("/mcp")
        .parse()
        .unwrap();
    assert_eq!(start.url, format!("http://127.0.0.1:{port}/mcp"));
    Harness {
        start,
        port,
        events,
        rx,
    }
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or_else(|e| panic!("{e}: {}", self.body))
    }
}

/// Sends one raw HTTP/1.1 request. `headers` are complete lines.
async fn raw(port: u16, method: &str, headers: &[String], body: &str) -> std::io::Result<Reply> {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port)).await?;
    let mut req = format!(
        "{method} /mcp HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for h in headers {
        req.push_str(h);
        req.push_str("\r\n");
    }
    req.push_str("\r\n");
    req.push_str(body);
    stream.write_all(req.as_bytes()).await?;
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await?;
    let text = String::from_utf8_lossy(&buf).to_string();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let mut lines = head.lines();
    let status = lines
        .next()
        .unwrap_or_default()
        .split(' ')
        .nth(1)
        .unwrap_or("0")
        .parse()
        .unwrap_or(0);
    let headers = lines
        .filter_map(|l| {
            l.split_once(':')
                .map(|(k, v)| (k.trim().to_string(), v.trim().to_string()))
        })
        .collect();
    Ok(Reply {
        status,
        headers,
        body: body.to_string(),
    })
}

impl Harness {
    fn base_headers(&self) -> Vec<String> {
        vec![
            format!("Host: 127.0.0.1:{}", self.port),
            format!("Authorization: Bearer {}", self.start.token),
            "Content-Type: application/json".into(),
            "Accept: application/json, text/event-stream".into(),
        ]
    }

    async fn post_with(&self, headers: Vec<String>, body: &str) -> Reply {
        raw(self.port, "POST", &headers, body).await.unwrap()
    }

    async fn post(&self, session: Option<&str>, body: Value) -> Reply {
        let mut h = self.base_headers();
        if let Some(sid) = session {
            h.push(format!("Mcp-Session-Id: {sid}"));
            h.push(format!("MCP-Protocol-Version: {LATEST_PROTOCOL_VERSION}"));
        }
        self.post_with(h, &body.to_string()).await
    }

    /// Sends a request from another task, so this one can play the interface meanwhile.
    fn post_bg(&self, session: &str, body: Value) -> tokio::task::JoinHandle<Reply> {
        let mut headers = self.base_headers();
        headers.push(format!("Mcp-Session-Id: {session}"));
        let port = self.port;
        tokio::spawn(async move {
            raw(port, "POST", &headers, &body.to_string())
                .await
                .unwrap()
        })
    }

    fn next_event(&self) -> McpRequestEvent {
        tokio::task::block_in_place(|| {
            self.rx
                .recv_timeout(Duration::from_secs(5))
                .expect("tool call event")
        })
    }

    async fn initialize(&self) -> String {
        let r = self
            .post(None, json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
                "protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}}))
            .await;
        assert_eq!(r.status, 200, "{}", r.body);
        let v = r.json();
        assert_eq!(v["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(v["result"]["capabilities"]["tools"]["listChanged"], false);
        assert_eq!(v["result"]["serverInfo"]["name"], "aniframe");
        assert!(v["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("use only these tools"));
        assert!(v["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("keyframes"));
        // A one-time grant neither stays connected nor has the tool that opens the app.
        let text = v["result"]["instructions"].as_str().unwrap();
        assert!(text.contains("ask them to allow access again"), "{text}");
        assert!(
            !text.contains("aniframe_open") && !text.contains("always connected"),
            "{text}"
        );
        r.header("mcp-session-id")
            .expect("session header")
            .to_string()
    }

    /// Plays the interface for the next call: claims it and answers with `result`.
    fn answer_next(&self, result: Value) -> std::thread::JoinHandle<McpRequestEvent> {
        let ev = self
            .rx
            .recv_timeout(Duration::from_secs(5))
            .expect("tool call event");
        let sid = self.start.session_id.clone();
        std::thread::spawn(move || {
            assert!(claim(&sid, &ev.request_id));
            assert!(!claim(&sid, &ev.request_id), "a call is claimed once");
            respond(&sid, &ev.request_id, result).unwrap();
            ev
        })
    }
}

fn call(id: i64, name: &str, arguments: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_refuses_unauthenticated_and_browser_requests() {
    let _g = SERIAL.lock().await;
    let h = start(CALL_DEADLINE).await;
    let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}}).to_string();
    let host = format!("Host: 127.0.0.1:{}", h.port);
    let ct = "Content-Type: application/json".to_string();
    let auth = format!("Authorization: Bearer {}", h.start.token);

    let r = h.post_with(vec![host.clone(), ct.clone()], &init).await;
    assert_eq!(r.status, 401);
    assert_eq!(r.header("www-authenticate"), Some("Bearer"));
    let wrong = format!("Authorization: Bearer {}0", &h.start.token[1..]);
    assert_eq!(
        h.post_with(vec![host.clone(), ct.clone(), wrong], &init)
            .await
            .status,
        401
    );
    let basic = format!("Authorization: Basic {}", h.start.token);
    assert_eq!(
        h.post_with(vec![host.clone(), ct.clone(), basic], &init)
            .await
            .status,
        401
    );

    for bad_host in [
        "Host: evil.example",
        "Host: 127.0.0.1",
        "Host: 127.0.0.1:1",
        "Host: 0.0.0.0:80",
    ] {
        let bad_host = bad_host.replace(":80", &format!(":{}", h.port));
        let r = h
            .post_with(vec![bad_host.clone(), ct.clone(), auth.clone()], &init)
            .await;
        assert_eq!(r.status, 403, "{bad_host}");
    }
    let localhost = format!("Host: localhost:{}", h.port);
    assert_eq!(
        h.post_with(vec![localhost, ct.clone(), auth.clone()], &init)
            .await
            .status,
        200
    );

    let origin = "Origin: http://127.0.0.1".to_string();
    let r = h
        .post_with(vec![host.clone(), ct.clone(), auth.clone(), origin], &init)
        .await;
    assert_eq!(r.status, 403);
    assert!(r.header("access-control-allow-origin").is_none(), "no CORS");

    let r = raw(h.port, "GET", &[host.clone(), auth.clone()], "")
        .await
        .unwrap();
    assert_eq!(r.status, 405);
    let r = raw(h.port, "GET", &[host.clone()], "").await.unwrap();
    assert_eq!(r.status, 401, "probing without a token learns nothing");
    let r = raw(h.port, "DELETE", &[host.clone(), auth.clone()], "")
        .await
        .unwrap();
    assert_eq!(r.status, 405);

    assert_eq!(
        h.post_with(
            vec![
                host.clone(),
                auth.clone(),
                "Content-Type: text/plain".into()
            ],
            &init
        )
        .await
        .status,
        415
    );
    assert_eq!(
        h.post_with(
            vec![
                host.clone(),
                auth.clone(),
                ct.clone(),
                "Accept: text/html".into()
            ],
            &init
        )
        .await
        .status,
        406
    );
    let big = format!("{{\"x\":\"{}\"}}", "a".repeat(MAX_BODY_BYTES + 10));
    assert_eq!(
        h.post_with(vec![host.clone(), auth.clone(), ct.clone()], &big)
            .await
            .status,
        413
    );
    assert!(stop_session(Some(&h.start.session_id)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_protocol_round_trip_and_errors() {
    let _g = SERIAL.lock().await;
    let h = start(CALL_DEADLINE).await;

    // Nothing but initialize works without an MCP session.
    let r = h
        .post(
            None,
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        )
        .await;
    assert_eq!(r.status, 400);
    let sid = h.initialize().await;
    let r = h
        .post(
            Some("not-the-session"),
            json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
        )
        .await;
    assert_eq!(r.status, 404);

    let r = h
        .post(
            Some(&sid),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        )
        .await;
    assert_eq!(r.status, 202);
    assert!(r.body.is_empty());

    let r = h
        .post(
            Some(&sid),
            json!({"jsonrpc": "2.0", "id": "p", "method": "ping"}),
        )
        .await;
    assert_eq!(r.json(), json!({"jsonrpc": "2.0", "id": "p", "result": {}}));

    let r = h
        .post(
            Some(&sid),
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}),
        )
        .await;
    assert_eq!(r.json()["result"]["tools"], json!(tools()));

    let mut hdr = h.base_headers();
    hdr.push(format!("Mcp-Session-Id: {sid}"));
    hdr.push("MCP-Protocol-Version: 1999-01-01".into());
    assert_eq!(
        h.post_with(
            hdr,
            &json!({"jsonrpc": "2.0", "id": 4, "method": "ping"}).to_string()
        )
        .await
        .status,
        400
    );

    // Protocol failures are JSON-RPC errors.
    let mut hdr = h.base_headers();
    hdr.push(format!("Mcp-Session-Id: {sid}"));
    let r = h.post_with(hdr.clone(), "{not json").await;
    assert_eq!(
        (r.status, r.json()["error"]["code"].clone()),
        (400, json!(-32700))
    );
    let r = h
        .post_with(
            hdr.clone(),
            &json!([{"jsonrpc": "2.0", "id": 1, "method": "ping"}]).to_string(),
        )
        .await;
    assert_eq!(r.json()["error"]["code"], -32600);
    let r = h
        .post_with(
            hdr.clone(),
            &json!({"jsonrpc": "1.0", "id": 1, "method": "ping"}).to_string(),
        )
        .await;
    assert_eq!(r.json()["error"]["code"], -32600);
    let r = h
        .post_with(
            hdr.clone(),
            &json!({"jsonrpc": "2.0", "id": null, "method": "ping"}).to_string(),
        )
        .await;
    assert_eq!(r.json()["error"]["code"], -32600);
    let r = h
        .post(
            Some(&sid),
            json!({"jsonrpc": "2.0", "id": 5, "method": "resources/list"}),
        )
        .await;
    assert_eq!(r.json()["error"]["code"], -32601);
    let r = h.post(Some(&sid), call(6, "run_code", json!({}))).await;
    assert_eq!(
        r.json()["error"]["code"],
        -32602,
        "unknown tools are refused"
    );
    let r = h
        .post(Some(&sid), json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "canvas_state", "arguments": {}, "extra": 1}}))
        .await;
    assert_eq!(
        r.json()["error"]["code"],
        -32602,
        "unknown fields are refused"
    );
    let r = h
        .post(Some(&sid), call(8, "canvas_state", json!([1])))
        .await;
    assert_eq!(r.json()["error"]["code"], -32602);
    assert!(
        h.rx.try_recv().is_err(),
        "refused calls never reach the interface"
    );

    // A real call goes to the interface and its result comes back.
    let answer = json!({"content": [{"type": "text", "text": "64x64"}], "structuredContent": {"width": 64}, "isError": false});
    let client = {
        let body = call(9, "canvas_state", json!({"detail": true}));
        let sid = sid.clone();
        let port = h.port;
        let headers = h.base_headers();
        tokio::spawn(async move {
            let mut hdr = headers;
            hdr.push(format!("Mcp-Session-Id: {sid}"));
            raw(port, "POST", &hdr, &body.to_string()).await.unwrap()
        })
    };
    let ev = h.answer_next(answer.clone()).join().unwrap();
    assert_eq!(ev.session_id, h.start.session_id);
    assert_eq!(ev.doc_id, "doc-1");
    assert_eq!(ev.name, "canvas_state");
    assert_eq!(ev.arguments, json!({"detail": true}));
    let r = client.await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(
        r.json(),
        json!({"jsonrpc": "2.0", "id": 9, "result": answer})
    );
    assert!(
        !claim(&h.start.session_id, &ev.request_id),
        "answered calls are gone"
    );
    assert!(respond(&h.start.session_id, &ev.request_id, answer).is_err());

    // The event uses the agreed camelCase names.
    let wire = serde_json::to_value(&ev).unwrap();
    for key in ["sessionId", "requestId", "docId", "name", "arguments"] {
        assert!(wire.get(key).is_some(), "{key}");
    }
    let started = serde_json::to_value(&h.start).unwrap();
    for key in ["url", "token", "sessionId"] {
        assert!(started.get(key).is_some(), "{key}");
    }
    assert!(stop_session(None));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_invalid_interface_results_become_tool_errors() {
    let _g = SERIAL.lock().await;
    let h = start(CALL_DEADLINE).await;
    let sid = h.initialize().await;
    for bad in [
        json!({"content": "text"}),
        json!({"content": [{"type": "resource", "uri": "file:///etc/passwd"}]}),
        json!({"content": [{"type": "image", "data": "AAAA", "mimeType": "image/svg+xml"}]}),
        json!({"content": [], "extra": true}),
        json!([]),
    ] {
        let fut = h.post_bg(&sid, call(1, "canvas_state", json!({})));
        let ev = h.next_event();
        assert!(claim(&h.start.session_id, &ev.request_id));
        assert!(
            respond(&h.start.session_id, &ev.request_id, bad.clone()).is_err(),
            "{bad}"
        );
        let r = fut.await.unwrap();
        assert_eq!(r.json()["result"]["isError"], true, "{bad}");
    }
    stop_session(None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_calls_expire_run_one_at_a_time_and_cannot_draw_late() {
    let _g = SERIAL.lock().await;
    let h = start(Duration::from_millis(400)).await;
    let sid = h.initialize().await;

    // Unclaimed call: times out, reports that nothing changed.
    let first = h.post_bg(&sid, call(1, "draw_strokes", json!({})));
    let ev = h.next_event();
    // A second call while the first is waiting is refused, not queued.
    let busy = h.post(Some(&sid), call(2, "canvas_state", json!({}))).await;
    assert_eq!(busy.json()["result"]["isError"], true);
    assert!(busy.json()["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("still running"));
    let r = first.await.unwrap();
    let text = r.json()["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(r.json()["result"]["isError"], true);
    assert!(text.contains("Nothing was changed"), "{text}");
    assert!(
        !claim(&h.start.session_id, &ev.request_id),
        "expired calls cannot be claimed"
    );
    assert!(respond(&h.start.session_id, &ev.request_id, json!({"content": []})).is_err());
    assert!(
        authorize_draw(&h.start.session_id, &ev.request_id, "doc-1").is_err(),
        "no late draw"
    );

    // Claimed, then the interface is too slow: the client is told the outcome is uncertain.
    let slow = h.post_bg(&sid, call(3, "draw_strokes", json!({})));
    let ev = h.next_event();
    assert!(claim(&h.start.session_id, &ev.request_id));
    // Draw rules: right document, once.
    assert!(authorize_draw(&h.start.session_id, &ev.request_id, "doc-2").is_err());
    authorize_draw(&h.start.session_id, &ev.request_id, "doc-1").unwrap();
    assert!(
        authorize_draw(&h.start.session_id, &ev.request_id, "doc-1").is_err(),
        "one batch per call"
    );
    let r = slow.await.unwrap();
    let text = r.json()["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(text.contains("may or may not"), "{text}");
    assert!(respond(&h.start.session_id, &ev.request_id, json!({"content": []})).is_err());

    // Only draw tools may draw, and only when claimed.
    let other = h.post_bg(&sid, call(4, "canvas_state", json!({})));
    let ev = h.next_event();
    assert!(authorize_draw(&h.start.session_id, &ev.request_id, "doc-1")
        .unwrap_err()
        .contains("claimed"));
    assert!(claim(&h.start.session_id, &ev.request_id));
    assert!(authorize_draw(&h.start.session_id, &ev.request_id, "doc-1")
        .unwrap_err()
        .contains("cannot draw"));
    respond(
        &h.start.session_id,
        &ev.request_id,
        json!({"content": [{"type": "text", "text": "ok"}]}),
    )
    .unwrap();
    let r = other.await.unwrap();
    assert_eq!(r.json()["result"]["content"][0]["text"], "ok");
    stop_session(None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_stop_revokes_waiting_calls_and_the_endpoint() {
    let _g = SERIAL.lock().await;
    let h = start(CALL_DEADLINE).await;
    let sid = h.initialize().await;
    let waiting = h.post_bg(&sid, call(1, "draw_strokes", json!({})));
    let ev = h.next_event();
    assert!(claim(&h.start.session_id, &ev.request_id));
    assert!(
        !stop_session(Some("another-session")),
        "only the named session stops"
    );
    assert!(stop_session(Some(&h.start.session_id)));
    let r = waiting.await.unwrap();
    assert_eq!(r.json()["result"]["isError"], true);
    assert!(r.json()["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("turned off"));
    assert!(authorize_draw(&h.start.session_id, &ev.request_id, "doc-1").is_err());
    assert!(respond(&h.start.session_id, &ev.request_id, json!({"content": []})).is_err());
    assert!(session_document(&h.start.session_id).is_none());

    // The listener closes; any reply that still arrives refuses access.
    tokio::time::sleep(Duration::from_millis(100)).await;
    match raw(h.port, "POST", &h.base_headers(), "{}").await {
        Err(_) => {}
        Ok(r) => assert!(r.status == 404 || r.status == 0, "status {}", r.status),
    }
    assert!(!stop_session(None));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mcp_new_session_and_document_changes_revoke_the_old_one() {
    let _g = SERIAL.lock().await;
    let a = start(CALL_DEADLINE).await;
    let b = start(CALL_DEADLINE).await;
    assert_ne!(a.start.token, b.start.token);
    assert_ne!(a.start.session_id, b.start.session_id);
    assert!(session_document(&a.start.session_id).is_none());
    assert_eq!(
        session_document(&b.start.session_id).as_deref(),
        Some("doc-1")
    );
    // The old token no longer works anywhere.
    let mut hdr = b.base_headers();
    hdr[1] = format!("Authorization: Bearer {}", a.start.token);
    let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}});
    assert_eq!(b.post_with(hdr, &init.to_string()).await.status, 401);

    notify_document_switched("doc-1");
    assert!(
        session_document(&b.start.session_id).is_some(),
        "re-activating the same document keeps access"
    );
    notify_document_switched("doc-2");
    assert!(session_document(&b.start.session_id).is_none());
    assert_eq!(b.events.stopped.lock()[0].reason, "documentSwitched");

    let c = start(CALL_DEADLINE).await;
    notify_document_closed("doc-9");
    assert!(session_document(&c.start.session_id).is_some());
    notify_document_closed("doc-1");
    assert!(session_document(&c.start.session_id).is_none());
    assert_eq!(c.events.stopped.lock()[0].reason, "documentClosed");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mcp_start_validates_the_tool_catalog() {
    let _g = SERIAL.lock().await;
    let (tx, _rx) = mpsc::channel();
    let events: Arc<dyn McpEvents> = Arc::new(TestEvents {
        requests: Mutex::new(tx),
        stopped: Mutex::new(Vec::new()),
    });
    let schema = json!({"type": "object"});
    let bad = [
        vec![json!({"name": "a b", "description": "x", "inputSchema": schema})],
        vec![json!({"name": "", "description": "x", "inputSchema": schema})],
        vec![json!({"name": "x".repeat(65), "description": "x", "inputSchema": schema})],
        vec![json!({"name": "a", "inputSchema": schema})],
        vec![json!({"name": "a", "description": "x"})],
        vec![json!({"name": "a", "description": "x", "inputSchema": {"type": "string"}})],
        vec![json!({"name": "a", "description": "x", "inputSchema": schema, "handler": "eval"})],
        vec![
            json!({"name": "a", "description": "x", "inputSchema": schema}),
            json!({"name": "a", "description": "y", "inputSchema": schema}),
        ],
        vec![json!("tool")],
        (0..=MAX_TOOLS)
            .map(|i| json!({"name": format!("t{i}"), "description": "x", "inputSchema": schema}))
            .collect(),
    ];
    for tools in bad {
        assert!(
            start_session("doc".into(), tools.clone(), events.clone(), CALL_DEADLINE)
                .await
                .is_err(),
            "{tools:?}"
        );
    }
    assert!(
        start_session(String::new(), vec![], events.clone(), CALL_DEADLINE)
            .await
            .is_err()
    );
    assert!(
        ACTIVE.lock().is_none(),
        "refused starts leave nothing running"
    );
}

#[test]
fn draw_wire_format_is_strict() {
    let ok: Vec<WireStroke> = serde_json::from_value(json!([
        {"color": "#102030", "size": 4, "opacity": 0.5, "points": [{"x": 1, "y": 2, "pressure": 0.5}]}
    ]))
    .unwrap();
    let s = convert_strokes(ok).unwrap();
    assert_eq!(s[0].color, [0x10, 0x20, 0x30]);
    assert_eq!(
        s[0].points[0],
        AgentPoint {
            x: 1.0,
            y: 2.0,
            pressure: 0.5
        }
    );
    assert!(serde_json::from_value::<Vec<WireStroke>>(json!([
        {"color": "#102030", "size": 4, "opacity": 0.5, "points": [], "brush": "eraser"}
    ]))
    .is_err());
    assert!(serde_json::from_value::<Vec<WireStroke>>(json!([
        {"color": "#102030", "size": 4, "opacity": 0.5, "points": [{"x": 1, "y": 2, "pressure": 0.5, "tilt": 1}]}
    ]))
    .is_err());
    let bad_color: Vec<WireStroke> = serde_json::from_value(json!([
        {"color": "red", "size": 4, "opacity": 1, "points": []}
    ]))
    .unwrap();
    assert!(convert_strokes(bad_color).is_err());
    let huge: Vec<WireStroke> = serde_json::from_value(json!([
        {"color": "#000000", "size": 1e300, "opacity": 1, "points": []}
    ]))
    .unwrap();
    assert!(convert_strokes(huge).is_err());
    let result = serde_json::to_value(McpDrawResult { modified: true }).unwrap();
    assert_eq!(result, json!({"modified": true}));
}

#[test]
fn native_draw_paints_the_active_document_with_one_undo() {
    use ink_engine::document::{CanvasColorMode, CanvasDimensions};
    use ink_engine::memory::MemoryBudgetConfig;
    let docs = parking_lot::RwLock::new(ink_engine::document::DocumentManager::new(
        MemoryBudgetConfig::default(),
        Arc::new(crate::native_docs::TauriScratchDiskBackend),
    ));
    let dims = CanvasDimensions {
        width: 128,
        height: 96,
        dpi: 72,
    };
    docs.write().create_document(
        "other",
        "Other",
        dims.clone(),
        CanvasColorMode::Color,
        "#ffffff",
        60.0,
    );
    docs.write()
        .create_document("art", "Art", dims, CanvasColorMode::Color, "#ffffff", 60.0);
    let layer = docs
        .read()
        .get_document("art")
        .unwrap()
        .active_layer_id
        .clone()
        .unwrap();
    let wire: Vec<WireStroke> = serde_json::from_value(json!([
        {"color": "#2050C0", "size": 10, "opacity": 1, "points": [
            {"x": 10, "y": 48, "pressure": 1}, {"x": 64, "y": 40, "pressure": 0.8}, {"x": 118, "y": 48, "pressure": 1}]}
    ]))
    .unwrap();
    let strokes = convert_strokes(wire).unwrap();
    let px = |x, y| {
        docs.read()
            .get_document("art")
            .unwrap()
            .layer(&layer)
            .unwrap()
            .grid
            .get_pixel_rgba8(x, y, None)
    };

    let pen_down = || true;
    assert!(crate::native_docs::agent_draw_strokes_in(
        &docs,
        "art",
        &layer,
        &strokes,
        &mut CpuTipStore::new(),
        &pen_down
    )
    .unwrap_err()
    .contains("artist is drawing"));
    let pen_up = || false;
    assert!(crate::native_docs::agent_draw_strokes_in(
        &docs,
        "missing",
        &layer,
        &strokes,
        &mut CpuTipStore::new(),
        &pen_up
    )
    .is_err());
    let other_layer = docs
        .read()
        .get_document("other")
        .unwrap()
        .active_layer_id
        .clone()
        .unwrap();
    assert!(
        crate::native_docs::agent_draw_strokes_in(
            &docs,
            "other",
            &other_layer,
            &strokes,
            &mut CpuTipStore::new(),
            &pen_up
        )
        .unwrap_err()
        .contains("not the active document"),
        "inactive documents are refused"
    );
    assert_eq!(px(10, 48)[3], 0);

    let before = docs.read().get_document("art").unwrap().history.index();
    let (modified, history) = crate::native_docs::agent_draw_strokes_in(
        &docs,
        "art",
        &layer,
        &strokes,
        &mut CpuTipStore::new(),
        &pen_up,
    )
    .unwrap();
    assert!(modified);
    assert!(history.can_undo);
    assert_eq!(
        docs.read().get_document("art").unwrap().history.index(),
        before + 1
    );
    let painted = px(12, 48);
    assert!(
        painted[3] == 255 && painted[2].abs_diff(0xC0) <= 2 && painted[0].abs_diff(0x20) <= 2,
        "{painted:?}"
    );
    assert!(docs.read().get_document("art").unwrap().dirty_for_render);

    docs.write().get_document_mut("art").unwrap().undo();
    assert_eq!(px(12, 48)[3], 0, "undo restores the pixels");
    docs.write().get_document_mut("art").unwrap().redo();
    assert_eq!(px(12, 48), painted, "redo paints them again");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_call_names_the_client_that_made_it() {
    let _g = SERIAL.lock().await;
    let h = start(CALL_DEADLINE).await;
    let client = h.initialize().await;
    let name = tools()[0]["name"].as_str().unwrap().to_string();
    let reply = h.post_bg(&client, call(2, &name, json!({})));
    let event = h
        .answer_next(json!({ "content": [{ "type": "text", "text": "ok" }] }))
        .join()
        .unwrap();
    reply.await.unwrap();
    assert_eq!(
        serde_json::to_value(&event).unwrap()["clientId"],
        json!(client)
    );
    stop_session(Some(&h.start.session_id));
}
