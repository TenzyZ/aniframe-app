//! The `--mcp` helper against the real listener: it must outlive the app and find it again.

use super::*;
use crate::mcp_server::{self, tests::SERIAL, McpEvents, McpRequestEvent, McpStoppedEvent};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncBufReadExt, BufReader, DuplexStream, Lines, ReadHalf, WriteHalf};

/// Plays the interface: answers every call with its document and tool name.
struct Echo;

impl McpEvents for Echo {
    fn request(&self, event: &McpRequestEvent) -> Result<(), String> {
        let event = event.clone();
        std::thread::spawn(move || {
            assert!(mcp_server::claim(&event.session_id, &event.request_id));
            let mut text = format!("{}:{}", event.doc_id, event.name);
            if let Some(data) = event.arguments["data"].as_str() {
                text = format!("{text}:{}", data.len());
            }
            let reply = json!({ "content": [{ "type": "text", "text": text }] });
            mcp_server::respond(&event.session_id, &event.request_id, reply).unwrap();
        });
        Ok(())
    }
    fn stopped(&self, _: &McpStoppedEvent) {
        panic!("a link is only ended by the artist or the app closing");
    }
}

fn catalog(extra: &[&str]) -> Vec<Value> {
    ["canvas_state", "draw_strokes"]
        .iter()
        .chain(extra)
        .map(
            |name| json!({ "name": name, "description": "x", "inputSchema": { "type": "object" } }),
        )
        .collect()
}

fn temp_file(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("aniframe-link-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir.join("agent-link.json")
}

async fn open_app(file: &Path, tools: Vec<Value>) -> String {
    mcp_server::start_link_session(file.into(), tools, Arc::new(Echo), Duration::from_secs(5))
        .await
        .unwrap()
        .session_id
}

struct Client {
    lines: Lines<BufReader<ReadHalf<DuplexStream>>>,
    write: WriteHalf<DuplexStream>,
    next_id: i64,
}

impl Client {
    fn connect(file: &Path, launch: Launch, open_deadline: Duration) -> Self {
        let helper = Arc::new(Helper {
            file: file.into(),
            launch,
            running: Box::new(|| false),
            open_deadline,
            running_deadline: Duration::ZERO,
            listed: Mutex::new(None),
        });
        Self::serving(helper)
    }

    fn serving(helper: Arc<Helper>) -> Self {
        let (ours, theirs) = tokio::io::duplex(1 << 20);
        let (input, output) = tokio::io::split(theirs);
        tokio::spawn(async move {
            serve(
                helper,
                BufReader::new(input),
                output,
                Duration::from_millis(40),
            )
            .await;
        });
        let (read, write) = tokio::io::split(ours);
        Self {
            lines: BufReader::new(read).lines(),
            write,
            next_id: 0,
        }
    }

    fn without_launch(file: &Path) -> Self {
        Self::connect(
            file,
            Box::new(|_| panic!("must not open the app")),
            Duration::ZERO,
        )
    }

    async fn send(&mut self, message: Value) {
        send(&mut self.write, &message).await.unwrap();
    }

    async fn read(&mut self) -> Value {
        let line = tokio::time::timeout(Duration::from_secs(8), self.lines.next_line())
            .await
            .expect("an answer")
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await;
        loop {
            let reply = self.read().await;
            if reply["id"] == id {
                return reply;
            }
        }
    }

    /// The text of a tool result, and whether it is an error.
    async fn call(&mut self, name: &str) -> (String, bool) {
        let r = self
            .request("tools/call", json!({ "name": name, "arguments": {} }))
            .await;
        let r = &r["result"];
        (
            r["content"][0]["text"].as_str().unwrap().to_string(),
            r["isError"] == true,
        )
    }

    async fn tool_names(&mut self) -> Vec<String> {
        self.request("tools/list", json!({})).await["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect()
    }
}

#[test]
fn the_link_is_in_the_folder_tauri_uses() {
    let conf: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(conf["identifier"], APP_IDENTIFIER);
}

#[test]
fn builds_with_their_own_identity_keep_their_own_link() {
    let preview = "io.github.tenzyz.aniframe.preview";
    assert_ne!(link_file(preview), link_file(APP_IDENTIFIER));
    for bad in ["", "..", "a/../b", "a\\b", "C:"] {
        assert!(link_file(bad).is_none(), "{bad}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_client_connection_survives_the_app_closing_and_reopening() {
    let _g = SERIAL.lock().await;
    let file = temp_file("reopen");
    let mut client = Client::without_launch(&file);

    let init = client
        .request("initialize", json!({ "protocolVersion": "2025-06-18" }))
        .await;
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(init["result"]["capabilities"]["tools"]["listChanged"], true);
    client
        .send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
        .await;
    assert_eq!(
        client.tool_names().await,
        [OPEN_TOOL],
        "before the first launch"
    );
    let (text, is_error) = client.call("canvas_state").await;
    assert!(is_error && text.contains(OPEN_TOOL), "{text}");

    let first = open_app(&file, catalog(&[])).await;
    assert_eq!(
        client.call("canvas_state").await,
        (":canvas_state".into(), false)
    );
    let first_port = LinkFile::read(&file).unwrap().port;

    assert!(mcp_server::stop_session(Some(&first)));
    let closed = LinkFile::read(&file).unwrap();
    assert!(closed.port.is_none() && closed.token.is_none() && closed.session_id.is_none());
    assert_eq!(
        client.tool_names().await.len(),
        3,
        "the tools stay listed while closed"
    );
    assert!(client.call("canvas_state").await.1);

    let second = open_app(&file, catalog(&[])).await;
    assert_ne!(LinkFile::read(&file).unwrap().port, first_port);
    assert_eq!(
        client.call("canvas_state").await,
        (":canvas_state".into(), false)
    );
    withdraw(&file, &first);
    assert!(
        LinkFile::read(&file).unwrap().port.is_some(),
        "an old session cannot unpublish"
    );
    assert!(mcp_server::stop_session(Some(&second)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_link_follows_tabs_and_serves_several_clients() {
    let _g = SERIAL.lock().await;
    let file = temp_file("follow");
    let session = open_app(&file, catalog(&[])).await;
    mcp_server::notify_document_switched("doc-2");
    mcp_server::notify_document_closed("doc-2");

    let mut clients: Vec<Client> = (0..3).map(|_| Client::without_launch(&file)).collect();
    let all = clients.iter_mut().map(|c| c.call("draw_strokes"));
    for reply in futures_util::future::join_all(all).await {
        assert_eq!(
            reply,
            (":draw_strokes".into(), false),
            "calls queue, none is refused"
        );
    }
    let unknown = clients[0]
        .request("tools/call", json!({ "name": "run_shell" }))
        .await;
    assert_eq!(unknown["error"]["code"], -32602);
    assert!(mcp_server::stop_session(Some(&session)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn aniframe_open_starts_the_app_once_and_reports_when_access_is_off() {
    let _g = SERIAL.lock().await;
    let file = temp_file("open");
    let launches = Arc::new(AtomicUsize::new(0));
    let (runtime, target, count) = (
        tokio::runtime::Handle::current(),
        file.clone(),
        Arc::clone(&launches),
    );
    let launch: Launch = Box::new(move |_| {
        count.fetch_add(1, Ordering::SeqCst);
        let target = target.clone();
        runtime.spawn(async move { open_app(&target, catalog(&[])).await });
        Ok(())
    });
    let mut client = Client::connect(&file, launch, Duration::from_secs(5));
    let (text, is_error) = client.call(OPEN_TOOL).await;
    assert!(!is_error, "{text}");
    assert!(client.call(OPEN_TOOL).await.0.contains("already open"));
    assert_eq!(launches.load(Ordering::SeqCst), 1);
    assert!(mcp_server::stop_session(None));

    let mut denied = Client::connect(&file, Box::new(|_| Ok(())), Duration::from_millis(400));
    let (text, is_error) = denied.call(OPEN_TOOL).await;
    assert!(is_error && text.contains("Keep agents connected"), "{text}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_app_that_is_already_running_without_access_is_reported_soon() {
    let _g = SERIAL.lock().await;
    let helper = Arc::new(Helper {
        file: temp_file("running"),
        launch: Box::new(|_| Ok(())),
        running: Box::new(|| true),
        open_deadline: Duration::from_secs(60),
        running_deadline: Duration::from_millis(200),
        listed: Mutex::new(None),
    });
    let mut client = Client::serving(helper);
    // `read` gives up after 8 seconds, well short of the cold-start wait.
    let (text, is_error) = client.call(OPEN_TOOL).await;
    assert!(is_error && text.contains("Keep agents connected"), "{text}");
}

#[tokio::test]
async fn the_helper_tells_clients_when_to_use_aniframe() {
    let file = temp_file("instructions");
    let mut client = Client::without_launch(&file);
    let init = client
        .request("initialize", json!({ "protocolVersion": "2025-06-18" }))
        .await;
    let text = init["result"]["instructions"].as_str().unwrap();
    // Some clients cut instructions at 2 KB.
    assert!(text.len() < 1900, "{} bytes", text.len());
    for sentence in [
        "Aniframe is always connected",
        "never ask the user for a URL or token, or to reconnect",
        "ask the user whether to open it",
    ] {
        // Early in the text, so a client that cuts it still has them.
        let at = text.find(sentence).expect(sentence);
        assert!(
            at < text.find("Start with canvas_state").unwrap(),
            "{sentence}"
        );
    }
    assert!(text.contains("storyboard") && !text.contains("allow access again"));
    let tools = client.request("tools/list", json!({})).await;
    let open = &tools["result"]["tools"][0];
    assert_eq!(open["title"], "Open Aniframe");
    assert_eq!(
        open["annotations"],
        json!({ "readOnlyHint": false, "destructiveHint": false,
            "idempotentHint": true, "openWorldHint": false })
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reference_picture_of_several_megabytes_arrives_whole() {
    let _g = SERIAL.lock().await;
    let file = temp_file("large");
    let session = open_app(&file, catalog(&[])).await;
    let mut client = Client::without_launch(&file);
    let size = 8 * 1024 * 1024;
    for (length, expected) in [
        (size, format!(":draw_strokes:{size}")),
        (MAX_BODY_BYTES, TOO_LARGE.to_string()),
    ] {
        let arguments = json!({ "data": "a".repeat(length) });
        let r = client
            .request(
                "tools/call",
                json!({ "name": "draw_strokes", "arguments": arguments }),
            )
            .await;
        assert_eq!(r["result"]["content"][0]["text"], expected);
    }
    assert!(mcp_server::stop_session(Some(&session)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn clients_hear_about_new_tools_after_an_update() {
    let _g = SERIAL.lock().await;
    let file = temp_file("update");
    let first = open_app(&file, catalog(&[])).await;
    let mut client = Client::without_launch(&file);
    assert_eq!(client.tool_names().await.len(), 3);
    assert!(mcp_server::stop_session(Some(&first)));
    let second = open_app(&file, catalog(&["color_set"])).await;
    assert_eq!(
        client.read().await["method"],
        "notifications/tools/list_changed"
    );
    assert!(client.tool_names().await.contains(&"color_set".to_string()));
    assert!(mcp_server::stop_session(Some(&second)));
}

#[tokio::test]
async fn malformed_input_is_answered_and_the_helper_goes_on() {
    let file = temp_file("malformed");
    let mut client = Client::without_launch(&file);
    client.write.write_all(b"not json\n\n[]\n").await.unwrap();
    assert_eq!(client.read().await["error"]["code"], -32700);
    assert_eq!(client.read().await["error"]["code"], -32600);
    assert_eq!(client.request("ping", json!({})).await["result"], json!({}));
    let missing = client.request("resources/list", json!({})).await;
    assert_eq!(missing["error"]["code"], -32601);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_time_grants_are_not_reachable_through_the_link() {
    let _g = SERIAL.lock().await;
    let file = temp_file("grant");
    let grant = mcp_server::start_session(
        "doc-1".into(),
        catalog(&[]),
        Arc::new(Echo),
        Duration::from_secs(5),
    )
    .await
    .unwrap();
    publish(
        &file,
        &grant.session_id,
        &grant.url,
        &grant.token,
        catalog(&[]),
    )
    .unwrap();
    assert!(Client::without_launch(&file).call("canvas_state").await.1);
    assert!(mcp_server::stop_session(Some(&grant.session_id)));
}

/// Records which client each call came from, and answers it.
#[derive(Default)]
struct Callers(Arc<std::sync::Mutex<Vec<String>>>);

impl McpEvents for Callers {
    fn request(&self, event: &McpRequestEvent) -> Result<(), String> {
        let id = serde_json::to_value(event).unwrap()["clientId"].clone();
        self.0
            .lock()
            .unwrap()
            .push(id.as_str().unwrap_or_default().into());
        Echo.request(event)
    }
    fn stopped(&self, _: &McpStoppedEvent) {}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_client_of_the_link_is_told_apart() {
    let _g = SERIAL.lock().await;
    let file = temp_file("callers");
    let callers = Callers::default();
    let seen = Arc::clone(&callers.0);
    let session = mcp_server::start_link_session(
        file.clone(),
        catalog(&[]),
        Arc::new(callers),
        Duration::from_secs(5),
    )
    .await
    .unwrap()
    .session_id;
    let mut first = Client::without_launch(&file);
    let mut second = Client::without_launch(&file);
    first.call("draw_strokes").await;
    second.call("draw_strokes").await;
    first.call("draw_strokes").await;
    let seen = seen.lock().unwrap().clone();
    assert!(!seen[0].is_empty(), "{seen:?}");
    assert_eq!(seen[0], seen[2]);
    assert_ne!(seen[0], seen[1]);
    assert!(mcp_server::stop_session(Some(&session)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_client_does_not_reopen_the_app_after_the_artist_turned_access_off() {
    let file = temp_file("turned-off");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let link = json!({ "app": "aniframe", "off": true, "tools": catalog(&[]) });
    std::fs::write(&file, link.to_string()).unwrap();
    let launches = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&launches);
    let launch: Launch = Box::new(move |_| {
        count.fetch_add(1, Ordering::SeqCst);
        Ok(())
    });
    let mut client = Client::connect(&file, launch, Duration::ZERO);
    let (text, error) = client.call("draw_strokes").await;
    assert!(error && text.contains("turned off agent access"), "{text}");
    assert!(!text.contains("call aniframe_open"), "{text}");
    let (text, error) = client.call("aniframe_open").await;
    assert!(error && text.contains("turned off agent access"), "{text}");
    assert_eq!(launches.load(Ordering::SeqCst), 0);
}
