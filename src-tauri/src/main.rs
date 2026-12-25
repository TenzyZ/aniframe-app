// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // An AI client starts the same program with this flag as its connection to the app.
    if std::env::args_os().nth(1).is_some_and(|arg| arg == tauri_app_lib::MCP_HELPER_FLAG) {
        return tauri_app_lib::run_mcp_helper();
    }
    tauri_app_lib::run()
}
