//! One-click setup of the permanent agent connection in the AI apps on this computer.
//!
//! Aniframe reads each app's user-level settings to say whether it is set up, and has the app's
//! own command line tool change them. It never writes those files itself, and nothing else in
//! them leaves this module.

use serde::Serialize;
use serde_json::Value;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// The name Aniframe is registered under.
const SERVER: &str = "aniframe";
const CLI_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_ERROR_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Client {
    Devin,
    Claude,
    Codex,
}

impl Client {
    const ALL: [Client; 3] = [Client::Devin, Client::Claude, Client::Codex];

    /// Also the name of the program.
    fn id(self) -> &'static str {
        match self {
            Client::Devin => "devin",
            Client::Claude => "claude",
            Client::Codex => "codex",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Client::Devin => "Devin",
            Client::Claude => "Claude Code",
            Client::Codex => "Codex",
        }
    }

    /// Codex has a single scope and no flag for it.
    fn scope(self) -> &'static [&'static str] {
        match self {
            Client::Codex => &[],
            _ => &["--scope", "user"],
        }
    }

    fn remove_args(self) -> Vec<String> {
        let mut args = vec!["mcp", "remove"];
        args.extend(self.scope());
        args.push(SERVER);
        args.into_iter().map(String::from).collect()
    }

    fn add_args(self, command: &str, command_args: &[String]) -> Vec<String> {
        let mut args = vec!["mcp", "add"];
        args.extend(self.scope());
        args.extend([SERVER, "--", command]);
        let mut args: Vec<String> = args.into_iter().map(String::from).collect();
        args.extend_from_slice(command_args);
        args
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum McpClientState {
    Connected,
    /// There is an `aniframe` entry, but it does not run this app's helper.
    Outdated,
    Missing,
}

#[derive(Debug, Clone, Serialize)]
pub struct McpClientStatus {
    id: &'static str,
    name: &'static str,
    installed: bool,
    state: McpClientState,
}

struct CliOutput {
    success: bool,
    stderr: String,
}

/// Runs a program with arguments in a folder.
type Run = Box<dyn Fn(&Path, &[String], &Path) -> Result<CliOutput, String> + Send>;

/// Where this computer keeps the AI apps and their settings.
struct Host {
    home: PathBuf,
    devin_config: PathBuf,
    claude_config: PathBuf,
    codex_config: PathBuf,
    /// Folders searched for the command line tools.
    search: Vec<PathBuf>,
    run: Run,
}

impl Host {
    fn new(home: PathBuf, var: impl Fn(&str) -> Option<OsString>, run: Run) -> Self {
        let folder = |name: &str| var(name).filter(|v| !v.is_empty()).map(PathBuf::from);
        let mut search: Vec<PathBuf> = var("PATH")
            .map(|path| std::env::split_paths(&path).collect())
            .unwrap_or_default();
        // A relative entry would depend on where Aniframe was started.
        search.retain(|dir| dir.is_absolute());
        search.push(home.join(".local").join("bin"));
        let devin_dir = if cfg!(windows) {
            let roaming = folder("APPDATA").unwrap_or_else(|| home.join("AppData").join("Roaming"));
            let local =
                folder("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData").join("Local"));
            search.push(local.join("devin").join("cli").join("bin"));
            search.push(
                local
                    .join("Programs")
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin"),
            );
            search.push(roaming.join("npm"));
            roaming.join("devin")
        } else {
            // Apps started from the desktop often have a short PATH.
            search.push("/opt/homebrew/bin".into());
            search.push("/usr/local/bin".into());
            home.join(".config").join("devin")
        };
        Self {
            devin_config: devin_dir.join("mcp_config.json"),
            claude_config: folder("CLAUDE_CONFIG_DIR")
                .unwrap_or_else(|| home.clone())
                .join(".claude.json"),
            codex_config: folder("CODEX_HOME")
                .unwrap_or_else(|| home.join(".codex"))
                .join("config.toml"),
            home,
            search,
            run,
        }
    }

    fn system() -> Result<Self, String> {
        let home = dirs::home_dir().ok_or("No home folder was found")?;
        Ok(Self::new(
            home,
            |name| std::env::var_os(name),
            Box::new(run_cli),
        ))
    }

    fn program(&self, client: Client) -> Option<PathBuf> {
        // npm installs command line tools as `.cmd` files on Windows.
        let extensions: &[&str] = if cfg!(windows) {
            &["exe", "cmd"]
        } else {
            &[""]
        };
        self.search
            .iter()
            .flat_map(|dir| {
                extensions
                    .iter()
                    .map(move |e| dir.join(client.id()).with_extension(e))
            })
            .find(|path| path.is_file())
    }

    /// Aniframe's entry in the app's settings. An unreadable or malformed file has none.
    fn entry(&self, client: Client) -> Option<Value> {
        let (path, table) = match client {
            Client::Devin => (&self.devin_config, "mcpServers"),
            Client::Claude => (&self.claude_config, "mcpServers"),
            Client::Codex => (&self.codex_config, "mcp_servers"),
        };
        let config: Option<Value> = std::fs::read_to_string(path).ok().and_then(|text| {
            let text = text.trim_start_matches('\u{feff}');
            match client {
                Client::Codex => toml::from_str(text).ok(),
                _ => serde_json::from_str(text).ok(),
            }
        });
        config?.get(table)?.get(SERVER).cloned()
    }

    fn state(&self, client: Client, command: &str, args: &[String]) -> McpClientState {
        let Some(entry) = self.entry(client) else {
            return McpClientState::Missing;
        };
        let disabled = entry.get("disabled") == Some(&Value::Bool(true))
            || entry.get("enabled") == Some(&Value::Bool(false));
        let same_command = entry
            .get("command")
            .and_then(Value::as_str)
            .is_some_and(|c| same_path(c, command));
        let same_args = entry
            .get("args")
            .and_then(Value::as_array)
            .is_some_and(|given| {
                given
                    .iter()
                    .map(Value::as_str)
                    .eq(args.iter().map(|a| Some(a.as_str())))
            });
        if !disabled && same_command && same_args && entry.get("url").is_none() {
            McpClientState::Connected
        } else {
            McpClientState::Outdated
        }
    }

    fn status(&self, client: Client, command: &str, args: &[String]) -> McpClientStatus {
        McpClientStatus {
            id: client.id(),
            name: client.name(),
            installed: self.program(client).is_some(),
            state: self.state(client, command, args),
        }
    }

    fn cli(&self, client: Client, program: &Path, args: &[String]) -> Result<(), String> {
        let name = client.name();
        let output = (self.run)(program, args, &self.home).map_err(|e| format!("{name}: {e}"))?;
        if output.success {
            return Ok(());
        }
        Err(error_line(&output.stderr).unwrap_or_else(|| format!("{name} could not be set up.")))
    }

    fn connect(
        &self,
        client: &str,
        command: &str,
        args: &[String],
    ) -> Result<McpClientStatus, String> {
        let client = Client::ALL
            .into_iter()
            .find(|c| c.id() == client)
            .ok_or("Unknown AI app")?;
        let name = client.name();
        let program = self
            .program(client)
            .ok_or_else(|| format!("{name} was not found on this computer."))?;
        let mut old = None;
        match self.state(client, command, args) {
            McpClientState::Connected => return Ok(self.status(client, command, args)),
            // Claude Code refuses to add a name that exists.
            McpClientState::Outdated => {
                old = self.entry(client).as_ref().and_then(program_of);
                self.cli(client, &program, &client.remove_args())?;
            }
            McpClientState::Missing => {}
        }
        if let Err(failed) = self.cli(client, &program, &client.add_args(command, args)) {
            if let Some((command, args)) = old {
                // The entry that was there is better than none; the first error is the one to show.
                let _ = self.cli(client, &program, &client.add_args(&command, &args));
            }
            return Err(failed);
        }
        let status = self.status(client, command, args);
        if status.state != McpClientState::Connected {
            return Err(format!(
                "{name} reported success, but Aniframe is still not in its settings."
            ));
        }
        Ok(status)
    }
}

/// The command an entry runs, if it runs one, so that it can be added again.
fn program_of(entry: &Value) -> Option<(String, Vec<String>)> {
    let command = entry.get("command")?.as_str()?.to_string();
    let args = entry
        .get("args")
        .and_then(Value::as_array)
        .map(|args| args.iter().filter_map(Value::as_str).map(String::from).collect())
        .unwrap_or_default();
    Some((command, args))
}

fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        let plain = |p: &str| p.replace('/', "\\").to_lowercase();
        plain(a) == plain(b)
    } else {
        a == b
    }
}

/// The first thing a command line tool said went wrong, short enough for the panel. Warnings that
/// come before it (Codex prints some) are passed over.
fn error_line(stderr: &str) -> Option<String> {
    let lines = || stderr.lines().map(str::trim).filter(|l| !l.is_empty());
    lines()
        .find(|l| !l.starts_with("WARNING"))
        .or_else(|| lines().next())
        .map(|l| l.chars().take(MAX_ERROR_CHARS).collect())
}

/// Runs a command line tool with no window and no input, and gives up after [`CLI_TIMEOUT`].
fn run_cli(program: &Path, args: &[String], cwd: &Path) -> Result<CliOutput, String> {
    use std::io::Read;
    let mut command = Command::new(program);
    command
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("could not start: {e}"))?;
    // Read apart from the wait: a background process the tool leaves running can hold the pipe
    // open long after the tool itself has finished.
    let (sender, receiver) = mpsc::channel();
    if let Some(mut pipe) = child.stderr.take() {
        std::thread::spawn(move || {
            let mut chunk = [0u8; 1024];
            while let Ok(read @ 1..) = pipe.read(&mut chunk) {
                if sender.send(chunk[..read].to_vec()).is_err() {
                    break;
                }
            }
        });
    }
    let deadline = Instant::now() + CLI_TIMEOUT;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("no answer within 30 seconds.".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut stderr = Vec::new();
    let drained = Instant::now() + Duration::from_millis(500);
    while let Ok(chunk) = receiver.recv_timeout(drained.saturating_duration_since(Instant::now())) {
        stderr.extend(chunk);
        if stderr.len() > 16 * 1024 {
            break;
        }
    }
    Ok(CliOutput {
        success: status.success(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

/// Reading settings and running another program both block, so neither runs on the UI thread.
async fn with_host<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&Host, &str, &[String]) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (command, args) = crate::mcp_link::helper_command(&app.config().identifier)?;
        work(&Host::system()?, &command, &args)
    })
    .await
    .map_err(|e| format!("Agent setup worker failed: {e}"))?
}

#[tauri::command]
pub async fn mcp_clients_status(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Vec<McpClientStatus>, String> {
    crate::mcp_server::require_main(&window)?;
    with_host(app, |host, command, args| {
        Ok(Client::ALL
            .iter()
            .map(|c| host.status(*c, command, args))
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn mcp_client_connect(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    client: String,
) -> Result<McpClientStatus, String> {
    crate::mcp_server::require_main(&window)?;
    with_host(app, move |host, command, args| {
        host.connect(&client, command, args)
    })
    .await
}

#[cfg(test)]
#[path = "mcp_clients_tests.rs"]
mod tests;
