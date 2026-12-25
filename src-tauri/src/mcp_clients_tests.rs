//! One-click setup against temporary settings folders and a fake command line tool.

use super::*;
use std::sync::{Arc, Mutex};

const COMMAND: &str = if cfg!(windows) {
    "C:\\Program Files\\Aniframe\\aniframe.exe"
} else {
    "/opt/Aniframe App/aniframe"
};

fn helper_args() -> Vec<String> {
    vec!["--mcp".into()]
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("aniframe-clients-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[derive(Clone, Copy, PartialEq)]
enum Tool {
    /// Edits the settings the way the real tool does.
    Works,
    /// Says all went well and changes nothing.
    Idle,
    Fails(&'static str),
    /// Removes as asked, then fails to add.
    RefusesToAdd,
    /// Adds anything but the entry for this build.
    RefusesNewEntry,
}

type Calls = Arc<Mutex<Vec<(PathBuf, Vec<String>, PathBuf)>>>;

/// A computer with all three tools installed in a temporary folder.
struct Computer {
    root: PathBuf,
    host: Host,
    calls: Calls,
}

impl Computer {
    fn new(name: &str, tool: Tool) -> Self {
        let root = temp_dir(name);
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        for client in Client::ALL {
            let file = if cfg!(windows) {
                format!("{}.cmd", client.id())
            } else {
                client.id().into()
            };
            std::fs::write(bin.join(file), "").unwrap();
        }
        let calls: Calls = Arc::default();
        let vars = [
            ("PATH", bin.clone()),
            ("APPDATA", root.join("roaming")),
            ("LOCALAPPDATA", root.join("local")),
            ("CLAUDE_CONFIG_DIR", root.join("claude")),
            ("CODEX_HOME", root.join("codex")),
        ];
        let var = move |name: &str| {
            vars.iter()
                .find(|(n, _)| *n == name)
                .map(|(_, value)| value.clone().into_os_string())
        };
        let home = root.join("home");
        let settings = Host::new(home.clone(), &var, Box::new(|_, _, _| unreachable!()));
        let paths = [
            settings.devin_config,
            settings.claude_config,
            settings.codex_config,
        ];
        let seen = Arc::clone(&calls);
        let run: Run = Box::new(move |program, args, cwd| {
            seen.lock()
                .unwrap()
                .push((program.into(), args.to_vec(), cwd.into()));
            if let Tool::Fails(stderr) = tool {
                return Ok(CliOutput {
                    success: false,
                    stderr: stderr.into(),
                });
            }
            if (tool == Tool::RefusesToAdd && args[1] == "add")
                || (tool == Tool::RefusesNewEntry && args.iter().any(|a| a == COMMAND))
            {
                return Ok(CliOutput {
                    success: false,
                    stderr: "Error: cannot add".into(),
                });
            }
            if matches!(
                tool,
                Tool::Works | Tool::RefusesToAdd | Tool::RefusesNewEntry
            ) {
                let stem = program.file_stem().unwrap().to_str().unwrap();
                let index = Client::ALL.iter().position(|c| c.id() == stem).unwrap();
                let added = args
                    .iter()
                    .position(|a| a == "--")
                    .map(|at| (args[at + 1].as_str(), &args[at + 2..]));
                write(&paths[index], Client::ALL[index], added);
            }
            Ok(CliOutput {
                success: true,
                stderr: String::new(),
            })
        });
        let host = Host::new(home, var, run);
        Self { root, host, calls }
    }

    fn config(&self, client: Client) -> &Path {
        match client {
            Client::Devin => &self.host.devin_config,
            Client::Claude => &self.host.claude_config,
            Client::Codex => &self.host.codex_config,
        }
    }

    fn put(&self, client: Client, text: &str) {
        let path = self.config(client);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn state(&self, client: Client) -> McpClientState {
        self.host.state(client, COMMAND, &helper_args())
    }

    fn connect(&self, client: &str) -> Result<McpClientStatus, String> {
        self.host.connect(client, COMMAND, &helper_args())
    }

    fn ran(&self) -> Vec<Vec<String>> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.1.clone())
            .collect()
    }
}

/// Settings with another server holding a secret, and Aniframe's entry if `added`.
fn settings(client: Client, entry: Option<Value>) -> String {
    let other = serde_json::json!({ "url": "http://127.0.0.1:1/mcp", "headers": { "Authorization": "Bearer hidden" } });
    let mut servers = serde_json::Map::from_iter([("other".to_string(), other)]);
    if let Some(entry) = entry {
        servers.insert(SERVER.into(), entry);
    }
    match client {
        Client::Codex => {
            toml::to_string(&serde_json::json!({ "model": "x", "mcp_servers": servers })).unwrap()
        }
        _ => serde_json::json!({ "theme": "dark", "mcpServers": servers }).to_string(),
    }
}

fn write(path: &Path, client: Client, added: Option<(&str, &[String])>) {
    let entry =
        added.map(|(command, args)| serde_json::json!({ "command": command, "args": args }));
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, settings(client, entry)).unwrap();
}

fn current() -> Value {
    serde_json::json!({ "command": COMMAND, "args": ["--mcp"] })
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|a| a.to_string()).collect()
}

#[test]
fn each_app_is_missing_outdated_or_connected() {
    let pc = Computer::new("states", Tool::Idle);
    for client in Client::ALL {
        let state = |entry: Option<Value>| {
            pc.put(client, &settings(client, entry));
            pc.state(client)
        };
        assert_eq!(pc.state(client), McpClientState::Missing, "no file");
        assert_eq!(state(None), McpClientState::Missing);
        assert_eq!(state(Some(current())), McpClientState::Connected);
        for other in [
            serde_json::json!({ "type": "http", "url": "http://127.0.0.1:5/mcp" }),
            serde_json::json!({ "command": "elsewhere/aniframe", "args": ["--mcp"] }),
            serde_json::json!({ "command": COMMAND, "args": [] }),
            serde_json::json!({ "command": COMMAND, "args": ["--mcp", "io.other"] }),
            serde_json::json!({ "command": COMMAND }),
            serde_json::json!({ "command": COMMAND, "args": ["--mcp"], "disabled": true }),
            serde_json::json!({ "command": COMMAND, "args": ["--mcp"], "enabled": false }),
        ] {
            assert_eq!(
                state(Some(other.clone())),
                McpClientState::Outdated,
                "{other}"
            );
        }
        pc.put(client, "{ this is [ not settings");
        assert_eq!(pc.state(client), McpClientState::Missing, "malformed");
        std::fs::write(pc.config(client), [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(pc.state(client), McpClientState::Missing, "not text");
    }
}

#[test]
fn settings_are_read_as_the_tools_write_them() {
    let pc = Computer::new("formats", Tool::Idle);
    if cfg!(windows) {
        pc.put(
            Client::Codex,
            "[mcp_servers.aniframe]\ncommand = 'c:/program files/aniframe/ANIFRAME.EXE'\nargs = [\"--mcp\"]\n",
        );
        assert_eq!(pc.state(Client::Codex), McpClientState::Connected);
    }
    let claude =
        serde_json::json!({ "type": "stdio", "command": COMMAND, "args": ["--mcp"], "env": {} });
    pc.put(
        Client::Claude,
        &format!("\u{feff}{}", settings(Client::Claude, Some(claude))),
    );
    assert_eq!(pc.state(Client::Claude), McpClientState::Connected);
}

#[test]
fn settings_folders_and_programs_follow_the_environment() {
    let pc = Computer::new("folders", Tool::Idle);
    assert!(pc
        .config(Client::Claude)
        .starts_with(pc.root.join("claude")));
    assert!(pc.config(Client::Codex).starts_with(pc.root.join("codex")));
    let devin = if cfg!(windows) {
        pc.root.join("roaming")
    } else {
        pc.root.join("home").join(".config")
    };
    assert_eq!(
        pc.config(Client::Devin),
        devin.join("devin").join("mcp_config.json")
    );
    let plain = Host::new(
        pc.root.clone(),
        |_| None,
        Box::new(|_, _, _| unreachable!()),
    );
    assert_eq!(plain.claude_config, pc.root.join(".claude.json"));
    assert_eq!(
        plain.codex_config,
        pc.root.join(".codex").join("config.toml")
    );
    assert!(pc.host.program(Client::Codex).is_some());
    for client in Client::ALL {
        assert!(pc.host.status(client, COMMAND, &helper_args()).installed);
    }
}

#[test]
fn a_missing_app_is_added_at_user_level() {
    let pc = Computer::new("add", Tool::Works);
    for client in Client::ALL {
        let status = pc.connect(client.id()).unwrap();
        assert_eq!(status.state, McpClientState::Connected);
    }
    assert_eq!(
        pc.ran(),
        [
            strings(&["mcp", "add", "--scope", "user", "aniframe", "--", COMMAND, "--mcp"]),
            strings(&["mcp", "add", "--scope", "user", "aniframe", "--", COMMAND, "--mcp"]),
            strings(&["mcp", "add", "aniframe", "--", COMMAND, "--mcp"]),
        ]
    );
    let calls = pc.calls.lock().unwrap();
    assert!(calls.iter().all(|c| c.2 == pc.root.join("home")));
    assert!(calls.iter().all(|c| c.0.starts_with(pc.root.join("bin"))));
}

#[test]
fn an_outdated_entry_is_removed_and_then_added() {
    let pc = Computer::new("update", Tool::Works);
    for client in Client::ALL {
        let old = serde_json::json!({ "url": "http://127.0.0.1:5/mcp" });
        pc.put(client, &settings(client, Some(old)));
        pc.connect(client.id()).unwrap();
    }
    let ran = pc.ran();
    assert_eq!(ran.len(), 6);
    assert_eq!(
        ran[0],
        strings(&["mcp", "remove", "--scope", "user", "aniframe"])
    );
    assert_eq!(
        ran[2],
        strings(&["mcp", "remove", "--scope", "user", "aniframe"])
    );
    assert_eq!(ran[4], strings(&["mcp", "remove", "aniframe"]));
    assert!([1, 3, 5].iter().all(|i| ran[*i][1] == "add"));
}

#[test]
fn a_connected_app_is_left_alone() {
    let pc = Computer::new("done", Tool::Works);
    pc.put(Client::Devin, &settings(Client::Devin, Some(current())));
    pc.connect("devin").unwrap();
    assert!(pc.ran().is_empty());
}

#[test]
fn a_failing_tool_gives_its_first_error_line() {
    let stderr = "\nWARNING: no PATH aliases\nError: access denied\n  secret = \"hidden\"\n";
    let pc = Computer::new("fail", Tool::Fails(stderr));
    assert_eq!(pc.connect("codex").unwrap_err(), "Error: access denied");

    let pc = Computer::new("silent", Tool::Fails(""));
    assert_eq!(
        pc.connect("claude").unwrap_err(),
        "Claude Code could not be set up."
    );
    assert_eq!(
        error_line(&"é".repeat(500)).unwrap().chars().count(),
        MAX_ERROR_CHARS
    );
}

#[test]
fn an_add_that_fails_after_the_remove_leaves_the_app_missing() {
    let pc = Computer::new("half", Tool::RefusesToAdd);
    for client in Client::ALL {
        let old = serde_json::json!({ "url": "http://127.0.0.1:5/mcp" });
        pc.put(client, &settings(client, Some(old)));
        assert_eq!(pc.connect(client.id()).unwrap_err(), "Error: cannot add");
        assert_eq!(pc.state(client), McpClientState::Missing);
    }
}

#[test]
fn success_without_a_change_is_an_error() {
    let pc = Computer::new("idle", Tool::Idle);
    for client in Client::ALL {
        let error = pc.connect(client.id()).unwrap_err();
        assert!(error.contains("still not in its settings"), "{error}");
    }
}

#[test]
fn only_known_and_installed_apps_are_run() {
    let pc = Computer::new("unknown", Tool::Works);
    for bad in ["", "Devin", "cursor", "devin & calc", "../claude"] {
        assert_eq!(pc.connect(bad).unwrap_err(), "Unknown AI app");
    }
    std::fs::remove_dir_all(pc.root.join("bin")).unwrap();
    assert!(pc.connect("devin").unwrap_err().contains("not found"));
    assert!(pc.ran().is_empty());
}

#[test]
fn a_real_program_is_waited_for_and_its_errors_read() {
    let dir = temp_dir("run");
    let script = if cfg!(windows) {
        let path = dir.join("tool with space.cmd");
        std::fs::write(&path, "@echo off\r\necho broke: %~1 1>&2\r\nexit /b 3\r\n").unwrap();
        path
    } else {
        let path = dir.join("tool with space");
        std::fs::write(&path, "#!/bin/sh\necho \"broke: $1\" >&2\nexit 3\n").unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .unwrap();
        path
    };
    let output = run_cli(&script, &strings(&["mcp"]), &dir).unwrap();
    assert!(!output.success);
    assert_eq!(error_line(&output.stderr).unwrap(), "broke: mcp");
}

#[test]
fn an_update_that_cannot_add_puts_the_old_entry_back() {
    let pc = Computer::new("restore", Tool::RefusesNewEntry);
    for client in Client::ALL {
        let old = serde_json::json!({ "command": "C:/Old/aniframe.exe", "args": ["--mcp"] });
        pc.put(client, &settings(client, Some(old)));
        assert_eq!(pc.connect(client.id()).unwrap_err(), "Error: cannot add");
        assert_eq!(pc.state(client), McpClientState::Outdated);
    }
}
