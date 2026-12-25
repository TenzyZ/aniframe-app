//! The permanent agent connection.
//!
//! An AI client keeps its MCP server's settings and starts it before a chat begins, so a server
//! that lives only while Aniframe runs, on a new port and token each time, has to be set up again
//! and again. Instead the client runs a small helper, `aniframe --mcp`, that speaks MCP on
//! stdin/stdout and stays up whether or not the app is open.
//!
//! While the artist keeps agents connected, the app publishes a link file in the user's private
//! data folder: port, token and the tool list. The helper reads it for every call, so a restart
//! of Aniframe needs nothing from the client, and the client's settings hold no secret. When the
//! app closes, port and token are withdrawn and the tool list stays, so the client still sees the
//! tools and calls answer that Aniframe is closed. `aniframe_open` starts the app on request.

use crate::mcp_server::{instructions, negotiate_version, CLIENT_HEADER, MAX_BODY_BYTES};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::task::JoinSet;

/// Runs the app as the MCP helper instead of opening a window. Builds with an identity of their
/// own (previews installed beside the main app) add it as the next argument.
pub const HELPER_FLAG: &str = "--mcp";
/// `identifier` in `tauri.conf.json`: the app's identity and the name of its data folder.
const APP_IDENTIFIER: &str = "io.github.tenzyz.aniframe";
const OPEN_TOOL: &str = "aniframe_open";
/// An app that is already running publishes its link within this time, unless access is off.
const RUNNING_DEADLINE: Duration = Duration::from_secs(10);

/// How the permanent connection behaves, within the instructions.
const CONNECTION: &str = "Aniframe is always connected: never ask the user for a URL or token, or \
    to reconnect. If a tool says Aniframe is closed, ask the user whether to open it, then call \
    aniframe_open and continue.";
const CLOSED: &str = "Aniframe is closed. Nothing was changed. Ask the artist whether to open it; \
    if they agree, call aniframe_open, then canvas_state.";
const LOST: &str = "Aniframe closed during this call. It may or may not have changed the canvas. \
    Ask the artist before opening it again, then call canvas_state before trying again.";
const NOT_ANSWERING: &str = "Aniframe has not accepted the connection. It may still be starting: \
    call aniframe_open again in a moment. If that keeps happening, ask the artist to open the robot \
    button in Aniframe and turn on \"Keep agents connected\".";
const TURNED_OFF: &str = "The artist turned off agent access in Aniframe. Nothing was changed. Do \
    not open the app or try again; if they want you to go on, ask them to open the robot button in \
    Aniframe and turn on \"Keep agents connected\".";
const TOO_LARGE: &str = "This call is larger than the 12 MB Aniframe accepts. Nothing was \
    changed. Send a smaller picture or fewer edits.";

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct LinkFile {
    /// The app to start for `aniframe_open`.
    app: String,
    /// These three are present only while the app is listening.
    session_id: Option<String>,
    port: Option<u16>,
    token: Option<String>,
    tools: Vec<Value>,
    /// The artist switched access off: the app is not to be opened for an agent.
    off: bool,
}

impl LinkFile {
    fn read(path: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(path).ok()?).ok()
    }

    /// Replaces the file in one step, readable by this user only.
    fn write(&self, path: &Path) -> std::io::Result<()> {
        use std::io::Write;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let temp = path.with_extension(format!("{}.tmp", std::process::id()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let written = options
            .open(&temp)
            .and_then(|mut f| f.write_all(&serde_json::to_vec(self)?))
            .and_then(|()| std::fs::rename(&temp, path));
        if written.is_err() {
            let _ = std::fs::remove_file(&temp);
        }
        written
    }
}

/// `agent-link.json` in the local data folder of the app called `identity`, resolved the way
/// Tauri does.
pub fn link_file(identity: &str) -> Option<PathBuf> {
    let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_');
    if identity.is_empty() || identity.contains("..") || !identity.bytes().all(plain) {
        return None;
    }
    Some(
        dirs::data_local_dir()?
            .join(identity)
            .join("agent-link.json"),
    )
}

/// The command and arguments AI clients run to reach the app called `identity`.
pub fn helper_command(identity: &str) -> Result<(String, Vec<String>), String> {
    let mut args = vec![HELPER_FLAG.to_string()];
    if identity != APP_IDENTIFIER {
        args.push(identity.to_string());
    }
    Ok((helper_program(identity)?, args))
}

/// Makes a listening session reachable for the helper.
pub fn publish(
    path: &Path,
    session_id: &str,
    url: &str,
    token: &str,
    tools: Vec<Value>,
) -> Result<(), String> {
    let port = url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|rest| rest.split('/').next())
        .and_then(|port| port.parse().ok())
        .ok_or("unexpected address")?;
    LinkFile {
        app: app_path()?.to_string_lossy().into_owned(),
        session_id: Some(session_id.into()),
        port: Some(port),
        token: Some(token.into()),
        tools,
        off: false,
    }
    .write(path)
    .map_err(|e| e.to_string())
}

/// Removes the port and token of `session_id`. The tool list stays for clients that start while
/// the app is closed. A newer session's entry is left alone.
pub fn withdraw(path: &Path, session_id: &str) {
    let Some(link) = LinkFile::read(path) else {
        return;
    };
    if link.session_id.as_deref() != Some(session_id) {
        return;
    }
    let closed = LinkFile {
        app: link.app,
        tools: link.tools,
        ..LinkFile::default()
    };
    // A stale entry is harmless: nothing listens there any more and the token is dead.
    let _ = closed.write(path);
}

/// Records that the artist turned access off. The next published link clears it.
pub fn turn_off(path: &Path) -> Result<(), String> {
    let link = LinkFile::read(path).unwrap_or_default();
    LinkFile {
        app: link.app,
        tools: link.tools,
        off: true,
        ..LinkFile::default()
    }
    .write(path)
    .map_err(|e| format!("Could not record that agent access is off: {e}"))
}

/// The file the user starts Aniframe with. An AppImage runs from a temporary mount, so its own
/// path is the one that lasts.
fn app_path() -> Result<PathBuf, String> {
    if let Some(image) = std::env::var_os("APPIMAGE") {
        return Ok(image.into());
    }
    std::env::current_exe().map_err(|e| format!("Could not find the app: {e}"))
}

/// The program itself. Development builds hand out a copy, because a client that holds
/// `target/debug/aniframe.exe` open would make every rebuild fail on Windows.
fn helper_program(identity: &str) -> Result<String, String> {
    let app = app_path()?;
    if !cfg!(debug_assertions) {
        return Ok(app.to_string_lossy().into_owned());
    }
    let dir = link_file(identity)
        .and_then(|f| f.parent().map(Path::to_path_buf))
        .ok_or("No private data folder was found")?;
    let copy = dir.join(format!("aniframe-mcp-dev{}", std::env::consts::EXE_SUFFIX));
    let copied = std::fs::create_dir_all(&dir).and_then(|()| std::fs::copy(&app, &copy));
    match copied {
        Ok(_) => {}
        // A client is running the previous copy. It keeps working.
        Err(_) if copy.exists() => {}
        Err(e) => return Err(format!("Could not prepare the agent helper: {e}")),
    }
    Ok(copy.to_string_lossy().into_owned())
}

/// Whether the app is running, from the mutex its single-instance guard holds.
#[cfg(target_os = "windows")]
fn app_running(identity: &str) -> bool {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenMutexW, SYNCHRONIZATION_SYNCHRONIZE};
    // The name `tauri-plugin-single-instance` gives it.
    let name: Vec<u16> = format!("{identity}-sim\0").encode_utf16().collect();
    // SAFETY: `name` is NUL-terminated, and the handle is closed as soon as it is known to exist.
    unsafe {
        let handle = OpenMutexW(SYNCHRONIZATION_SYNCHRONIZE, 0, name.as_ptr());
        !handle.is_null() && CloseHandle(handle) != 0
    }
}

/// Unknown elsewhere, so `aniframe_open` waits as long as for a cold start.
#[cfg(not(target_os = "windows"))]
fn app_running(_identity: &str) -> bool {
    false
}

/// Opens Aniframe apart from this helper: when the client later ends its MCP servers, the app
/// and the artist's unsaved work must not go with them.
fn launch_app(app: &str) -> Result<(), String> {
    use std::process::{Command, Stdio};
    let app = if Path::new(app).exists() {
        PathBuf::from(app)
    } else {
        app_path()?
    };
    #[cfg(target_os = "windows")]
    let mut command = {
        use std::os::windows::process::CommandExt;
        // Explorer starts it as its own child, outside the client's process tree.
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let mut c = Command::new(Path::new(&root).join("explorer.exe"));
        c.raw_arg(format!("\"{}\"", app.display()));
        c
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let bundle = app
            .ancestors()
            .find(|p| p.extension().is_some_and(|e| e == "app"))
            .unwrap_or(&app);
        let mut c = Command::new("/usr/bin/open");
        c.arg("-a").arg(bundle);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        use std::os::unix::process::CommandExt;
        let mut c = Command::new(&app);
        c.process_group(0);
        c
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Aniframe could not be opened: {e}"))
}

// ---------------------------------------------------------------------------------------------
// The helper process
// ---------------------------------------------------------------------------------------------

type Launch = Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

struct Helper {
    file: PathBuf,
    launch: Launch,
    /// Whether the app is already running.
    running: Box<dyn Fn() -> bool + Send + Sync>,
    /// How long to wait for the app after starting it, and when it was already running.
    open_deadline: Duration,
    running_deadline: Duration,
    /// Digest of the tool list the client last read, to tell it when an update changes the tools.
    listed: Mutex<Option<[u8; 32]>>,
}

enum LinkError {
    /// Nothing was sent, or it was refused before any tool ran.
    Closed,
    /// The connection ended after the call was sent.
    Lost,
    /// More than the app reads, so it was not sent.
    TooLarge,
}

enum Incoming {
    Nothing,
    Reply(Value),
    Call { id: Value, params: Value },
}

fn result(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn tool_text(text: &str, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

impl Helper {
    fn tools(&self) -> Vec<Value> {
        let mut tools = vec![json!({
            "name": OPEN_TOOL,
            "title": "Open Aniframe",
            "description": "Open the Aniframe app on this computer and wait until its canvas tools \
                answer. Call it when the user asks or agrees, after a tool reports that Aniframe is \
                closed. Afterwards call canvas_state.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": {
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false,
            },
        })];
        tools.extend(LinkFile::read(&self.file).unwrap_or_default().tools);
        tools
    }

    /// Names this client to the app: stable while it runs, and unlike any other helper.
    fn client_id(&self) -> String {
        format!("{}-{:p}", std::process::id(), self)
    }

    fn turned_off(&self) -> bool {
        LinkFile::read(&self.file).is_some_and(|link| link.off)
    }

    fn tools_digest(tools: &[Value]) -> [u8; 32] {
        Sha256::digest(serde_json::to_vec(tools).unwrap_or_default()).into()
    }

    /// Whether the tool list differs from the one the client read. Reports each change once.
    fn tools_changed(&self) -> bool {
        let mut listed = self.listed.lock().unwrap_or_else(|e| e.into_inner());
        let now = Self::tools_digest(&self.tools());
        let changed = listed.is_some_and(|seen| seen != now);
        if changed {
            *listed = Some(now);
        }
        changed
    }

    fn receive(&self, line: &str) -> Incoming {
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return Incoming::Reply(error(&Value::Null, -32700, "Parse error"));
        };
        let Some(message) = message.as_object() else {
            return Incoming::Reply(error(&Value::Null, -32600, "Batches are not supported"));
        };
        // Notifications and responses need no answer.
        let (Some(id), Some(method)) = (
            message.get("id").filter(|id| !id.is_null()),
            message.get("method").and_then(Value::as_str),
        ) else {
            return Incoming::Nothing;
        };
        let params = message.get("params").cloned().unwrap_or_default();
        Incoming::Reply(match method {
            "initialize" => {
                let requested = params["protocolVersion"].as_str().unwrap_or_default();
                result(
                    id,
                    json!({
                        "protocolVersion": negotiate_version(requested),
                        "capabilities": { "tools": { "listChanged": true } },
                        "serverInfo": { "name": "aniframe", "version": env!("CARGO_PKG_VERSION") },
                        "instructions": instructions(CONNECTION),
                    }),
                )
            }
            "ping" => result(id, json!({})),
            "tools/list" => {
                let tools = self.tools();
                *self.listed.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(Self::tools_digest(&tools));
                result(id, json!({ "tools": tools }))
            }
            "tools/call" => {
                return Incoming::Call {
                    id: id.clone(),
                    params,
                }
            }
            _ => error(id, -32601, "Method not found"),
        })
    }

    async fn call(self: Arc<Self>, id: Value, params: Value) -> Value {
        if params["name"] == OPEN_TOOL {
            return result(&id, self.open().await);
        }
        match self.post(&params).await {
            Ok(reply) => match reply.get("error") {
                Some(e) => error(
                    &id,
                    e["code"].as_i64().unwrap_or(-32603),
                    e["message"].as_str().unwrap_or("Internal error"),
                ),
                None => result(&id, reply["result"].clone()),
            },
            Err(LinkError::Closed) => result(
                &id,
                tool_text(if self.turned_off() { TURNED_OFF } else { CLOSED }, true),
            ),
            Err(LinkError::Lost) => result(&id, tool_text(LOST, true)),
            Err(LinkError::TooLarge) => result(&id, tool_text(TOO_LARGE, true)),
        }
    }

    async fn is_open(&self) -> bool {
        self.post(&json!({})).await.is_ok()
    }

    async fn open(&self) -> Value {
        if self.is_open().await {
            return tool_text("Aniframe is already open. Call canvas_state.", false);
        }
        if self.turned_off() {
            return tool_text(TURNED_OFF, true);
        }
        let app = LinkFile::read(&self.file).unwrap_or_default().app;
        // Checked before the launch, which only brings a running app to the front.
        let wait = if (self.running)() {
            self.open_deadline.min(self.running_deadline)
        } else {
            self.open_deadline
        };
        if let Err(e) = (self.launch)(&app) {
            return tool_text(&e, true);
        }
        let ready = async {
            while !self.is_open().await {
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        };
        match tokio::time::timeout(wait, ready).await {
            Ok(()) => tool_text("Aniframe is open. Call canvas_state.", false),
            Err(_) => tool_text(NOT_ANSWERING, true),
        }
    }

    /// Sends one call to the running app. The file is read each time, so an app that was
    /// restarted is found at its new port with its new token.
    async fn post(&self, body: &Value) -> Result<Value, LinkError> {
        let link = LinkFile::read(&self.file).ok_or(LinkError::Closed)?;
        let (Some(port), Some(token)) = (link.port, link.token) else {
            return Err(LinkError::Closed);
        };
        let body = body.to_string();
        if body.len() > MAX_BODY_BYTES {
            return Err(LinkError::TooLarge);
        }
        let request = format!(
            "POST /link/call HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n\
             Content-Type: application/json\r\n{CLIENT_HEADER}: {}\r\nContent-Length: {}\r\n\
             Connection: close\r\n\r\n{body}",
            self.client_id(),
            body.len()
        );
        let connect = tokio::net::TcpStream::connect(("127.0.0.1", port));
        let mut stream = tokio::time::timeout(Duration::from_secs(5), connect)
            .await
            .ok()
            .and_then(Result::ok)
            .ok_or(LinkError::Closed)?;
        let mut reply = Vec::new();
        let sent = stream.write_all(request.as_bytes()).await;
        // The app answers every call within its own deadline, so this only ends if it hangs.
        let read = tokio::time::timeout(Duration::from_secs(90), stream.read_to_end(&mut reply));
        if sent.is_err() || !matches!(read.await, Ok(Ok(_))) {
            return Err(LinkError::Lost);
        }
        let split = reply
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .ok_or(LinkError::Lost)?;
        // Another program may have taken the port since; it cannot answer 200 with this shape.
        if !reply.starts_with(b"HTTP/1.1 200 ") {
            return Err(LinkError::Closed);
        }
        serde_json::from_slice(&reply[split + 4..]).map_err(|_| LinkError::Lost)
    }
}

/// Answers a client until it closes the input. Tool calls run beside each other so a ping is
/// answered during a long one; the app itself still takes them in turn.
async fn serve<R, W>(helper: Arc<Helper>, input: R, mut output: W, watch: Duration)
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut lines = input.lines();
    let mut calls: JoinSet<Value> = JoinSet::new();
    let mut watch = tokio::time::interval(watch);
    watch.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let message = tokio::select! {
            line = lines.next_line() => match line {
                Ok(Some(line)) if line.trim().is_empty() => None,
                Ok(Some(line)) => match helper.receive(&line) {
                    Incoming::Nothing => None,
                    Incoming::Reply(reply) => Some(reply),
                    Incoming::Call { id, params } => {
                        calls.spawn(Arc::clone(&helper).call(id, params));
                        None
                    }
                },
                _ => break,
            },
            Some(done) = calls.join_next() => done.ok(),
            _ = watch.tick() => helper.tools_changed().then(|| {
                json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" })
            }),
        };
        if let Some(message) = message {
            if send(&mut output, &message).await.is_err() {
                return;
            }
        }
    }
    // The client is leaving: let calls that are nearly done report, then stop.
    let finish = async {
        while let Some(done) = calls.join_next().await {
            if let Ok(reply) = done {
                let _ = send(&mut output, &reply).await;
            }
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(3), finish).await;
}

/// One message per line; JSON text has no raw line breaks.
async fn send<W: AsyncWrite + Unpin>(output: &mut W, message: &Value) -> std::io::Result<()> {
    output.write_all(format!("{message}\n").as_bytes()).await?;
    output.flush().await
}

/// Entry point of `aniframe --mcp`. Returns when the client closes the connection.
pub fn run_helper() {
    let identity = std::env::args()
        .nth(2)
        .unwrap_or_else(|| APP_IDENTIFIER.into());
    let Some(file) = link_file(&identity) else {
        eprintln!("Aniframe: no private data folder was found");
        return;
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("Aniframe: could not start the agent helper: {e}");
            return;
        }
    };
    let helper = Arc::new(Helper {
        file,
        launch: Box::new(launch_app),
        running: Box::new(move || app_running(&identity)),
        open_deadline: Duration::from_secs(45),
        running_deadline: RUNNING_DEADLINE,
        listed: Mutex::new(None),
    });
    runtime.block_on(serve(
        helper,
        tokio::io::BufReader::new(tokio::io::stdin()),
        tokio::io::stdout(),
        Duration::from_secs(3),
    ));
    // A blocked read of stdin must not keep the process alive.
    runtime.shutdown_background();
}

#[cfg(test)]
#[path = "mcp_link_tests.rs"]
mod tests;
