#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

//! Native macOS application menu bar (`NSApp.mainMenu`) integration via Tauri 2 `tauri::menu`.
//!
//! Only activated on macOS (`#[cfg(target_os = "macos")]`). Windows and Linux keep the
//! in-window React `MenuBar` untouched.
//!
//! The pure payload types, accelerator normalization, and menu tree construction are compiled
//! on all desktop targets so `cargo check` and `cargo test` verify every Tauri menu API call
//! even when developing on Windows or Linux.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::Runtime;

/// Event emitted to the `main` webview whenever a custom native macOS menu item is activated.
pub const EVENT_MACOS_MENU_ACTION: &str = "macos-menu://action";

pub const MAC_APP_ABOUT_ID: &str = "mac-app-about";
pub const MAC_APP_SETTINGS_ID: &str = "mac-app-settings";
pub const MAC_APP_QUIT_ID: &str = "mac-app-quit";
pub const HELP_CHECK_UPDATES_ID: &str = "help-check-updates";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacMenuItemPayload {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub shortcut: Option<String>,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub divider: bool,
    #[serde(default)]
    pub checked: Option<bool>,
    #[serde(default)]
    pub submenu: Option<Vec<MacMenuItemPayload>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacMenuSectionPayload {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub items: Vec<MacMenuItemPayload>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacAppMenuLabels {
    pub about: String,
    pub check_for_updates: Option<String>,
    pub settings: String,
    pub services: String,
    pub hide: String,
    pub hide_others: String,
    pub show_all: String,
    pub quit: String,
    pub minimize: String,
    pub zoom: String,
    pub fullscreen: String,
}

impl Default for MacAppMenuLabels {
    fn default() -> Self {
        Self {
            about: "About Aniframe".to_string(),
            check_for_updates: None,
            settings: "Preferences...".to_string(),
            services: "Services".to_string(),
            hide: "Hide Aniframe".to_string(),
            hide_others: "Hide Others".to_string(),
            show_all: "Show All".to_string(),
            quit: "Quit Aniframe".to_string(),
            minimize: "Minimize".to_string(),
            zoom: "Zoom".to_string(),
            fullscreen: "Toggle Full Screen".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacMenuSyncPayload {
    pub sections: Vec<MacMenuSectionPayload>,
    #[serde(default)]
    pub app_labels: MacAppMenuLabels,
    /// When `true`, an `<input>`, `<textarea>`, or `contentEditable` element currently has focus:
    /// standard clipboard / undo / select-all items switch to AppKit `PredefinedMenuItem` First
    /// Responder actions so native text editing (`Cmd+C/V/X/A/Z`) works seamlessly in WKWebView.
    #[serde(default)]
    pub text_input_focused: bool,
    /// When `true` (e.g. recording a custom shortcut in Settings), omit custom menu accelerators
    /// so `WKWebView` receives every `Cmd+...` keydown directly.
    #[serde(default)]
    pub suppress_custom_accelerators: bool,
}

/// Converts a frontend shortcut hint (e.g. `"Cmd+Shift+S"`, `"Ctrl+Alt+0"`, `"Cmd++"`) into a
/// validated Tauri/muda macOS accelerator string (e.g. `"Cmd+Shift+S"`, `"Cmd+Alt+0"`,
/// `"Cmd+Equal"`).
///
/// Only shortcuts that include `Cmd` (or `Ctrl` mapped to `Cmd`) are exposed as native macOS
/// menu accelerators. Bare keys (`Tab`, `Delete`, `B`) and `Shift+Key` combos (`Shift+H`) are
/// intentionally skipped so AppKit never hijacks typing inside text inputs.
pub fn normalize_macos_accelerator(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Handle trailing literal `+` (e.g. `"Cmd++"` or `"Ctrl++"`).
    let (prefix, trailing_plus) = if let Some(stripped) = trimmed.strip_suffix("++") {
        (stripped, true)
    } else {
        (trimmed, false)
    };

    let mut has_cmd = false;
    let mut has_shift = false;
    let mut has_alt = false;
    let mut key_token: Option<String> = if trailing_plus {
        Some("Equal".to_string())
    } else {
        None
    };

    for part in prefix.split('+') {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        match token.to_ascii_lowercase().as_str() {
            "cmd" | "command" | "super" | "meta" | "os" | "ctrl" | "control" => {
                has_cmd = true;
            }
            "shift" => {
                has_shift = true;
            }
            "alt" | "opt" | "option" => {
                has_alt = true;
            }
            _ => {
                if !trailing_plus {
                    key_token = normalize_accelerator_key(token);
                }
            }
        }
    }

    if !has_cmd {
        return None;
    }
    let key = key_token?;

    let mut parts = Vec::with_capacity(4);
    parts.push("Cmd".to_string());
    if has_shift {
        parts.push("Shift".to_string());
    }
    if has_alt {
        parts.push("Alt".to_string());
    }
    parts.push(key);
    Some(parts.join("+"))
}

fn normalize_accelerator_key(token: &str) -> Option<String> {
    if token.len() == 1 {
        let ch = token.chars().next()?;
        if ch.is_ascii_alphabetic() {
            return Some(ch.to_ascii_uppercase().to_string());
        }
        if ch.is_ascii_digit() {
            return Some(ch.to_string());
        }
    }
    let mapped = match token {
        "=" | "+" => "Equal",
        "-" => "Minus",
        "," => "Comma",
        "." => "Period",
        "/" => "Slash",
        "\\" => "Backslash",
        ";" => "Semicolon",
        "'" => "Quote",
        "[" => "BracketLeft",
        "]" => "BracketRight",
        "`" => "Backquote",
        "Space" | " " => "Space",
        "Enter" | "Return" => "Enter",
        "Tab" => "Tab",
        "Escape" | "Esc" => "Escape",
        "Backspace" | "Bksp" => "Backspace",
        "Delete" | "Del" => "Delete",
        "ArrowUp" | "Up" | "↑" => "ArrowUp",
        "ArrowDown" | "Down" | "↓" => "ArrowDown",
        "ArrowLeft" | "Left" | "←" => "ArrowLeft",
        "ArrowRight" | "Right" | "→" => "ArrowRight",
        "Home" => "Home",
        "End" => "End",
        "PageUp" => "PageUp",
        "PageDown" => "PageDown",
        _ => {
            // Allow F1..F24
            let upper = token.to_ascii_uppercase();
            if let Some(num) = upper.strip_prefix('F') {
                if let Ok(n) = num.parse::<u8>() {
                    if (1..=24).contains(&n) {
                        return Some(upper);
                    }
                }
            }
            return None;
        }
    };
    Some(mapped.to_string())
}

/// Removes leading, trailing, and consecutive divider items so native menus never render
/// awkward double separators.
fn clean_dividers(items: &[MacMenuItemPayload]) -> Vec<&MacMenuItemPayload> {
    let mut out: Vec<&MacMenuItemPayload> = Vec::with_capacity(items.len());
    for item in items {
        if item.divider {
            if out.is_empty() || out.last().map(|prev| prev.divider).unwrap_or(false) {
                continue;
            }
        }
        out.push(item);
    }
    while out.last().map(|last| last.divider).unwrap_or(false) {
        out.pop();
    }
    out
}

/// Builds a native Tauri `Menu` from the frontend's dynamic menu tree.
pub fn build_native_menu<R: Runtime>(
    app: &tauri::AppHandle<R>,
    payload: &MacMenuSyncPayload,
) -> tauri::Result<Menu<R>> {
    let menu = Menu::new(app)?;
    let mut used_accelerators: HashSet<String> = HashSet::new();

    // Reserve standard macOS system/app accelerators so custom items never collide with them.
    used_accelerators.insert("Cmd+Q".to_string());
    used_accelerators.insert("Cmd+H".to_string());
    used_accelerators.insert("Cmd+Alt+H".to_string());
    used_accelerators.insert("Cmd+M".to_string());
    if !payload.suppress_custom_accelerators {
        used_accelerators.insert("Cmd+Comma".to_string());
    }

    // 1. Standard macOS Application Menu (first submenu becomes the bold "Aniframe" menu).
    let app_submenu = Submenu::new(app, "Aniframe", true)?;
    let about_item = MenuItem::with_id(
        app,
        MAC_APP_ABOUT_ID,
        &payload.app_labels.about,
        true,
        None::<&str>,
    )?;
    app_submenu.append(&about_item)?;

    if let Some(check_updates_label) = payload.app_labels.check_for_updates.as_deref() {
        if !check_updates_label.is_empty() {
            let update_item = MenuItem::with_id(
                app,
                HELP_CHECK_UPDATES_ID,
                check_updates_label,
                true,
                None::<&str>,
            )?;
            app_submenu.append(&update_item)?;
        }
    }

    app_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    let settings_accel = if payload.suppress_custom_accelerators {
        None
    } else {
        Some("Cmd+Comma")
    };
    let settings_item = MenuItem::with_id(
        app,
        MAC_APP_SETTINGS_ID,
        &payload.app_labels.settings,
        true,
        settings_accel,
    )?;
    app_submenu.append(&settings_item)?;

    app_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    app_submenu.append(&PredefinedMenuItem::services(
        app,
        Some(&payload.app_labels.services),
    )?)?;
    app_submenu.append(&PredefinedMenuItem::separator(app)?)?;
    app_submenu.append(&PredefinedMenuItem::hide(
        app,
        Some(&payload.app_labels.hide),
    )?)?;
    app_submenu.append(&PredefinedMenuItem::hide_others(
        app,
        Some(&payload.app_labels.hide_others),
    )?)?;
    app_submenu.append(&PredefinedMenuItem::show_all(
        app,
        Some(&payload.app_labels.show_all),
    )?)?;
    app_submenu.append(&PredefinedMenuItem::separator(app)?)?;

    // Route Cmd+Q through the app's clean close flow so unsaved canvases prompt before quitting.
    let quit_item = MenuItem::with_id(
        app,
        MAC_APP_QUIT_ID,
        &payload.app_labels.quit,
        true,
        Some("Cmd+Q"),
    )?;
    app_submenu.append(&quit_item)?;
    menu.append(&app_submenu)?;

    // 2. Dynamic application sections (File, Edit, Animation, Layer, Select, Filter, View, Window, Help).
    for section in &payload.sections {
        let submenu = Submenu::new(app, &section.label, true)?;
        append_items(
            app,
            &submenu,
            &section.items,
            payload.text_input_focused,
            payload.suppress_custom_accelerators,
            &mut used_accelerators,
        )?;

        if section.id == "window" {
            if !section.items.is_empty() {
                submenu.append(&PredefinedMenuItem::separator(app)?)?;
            }
            submenu.append(&PredefinedMenuItem::minimize(
                app,
                Some(&payload.app_labels.minimize),
            )?)?;
            submenu.append(&PredefinedMenuItem::maximize(
                app,
                Some(&payload.app_labels.zoom),
            )?)?;
            submenu.append(&PredefinedMenuItem::fullscreen(
                app,
                Some(&payload.app_labels.fullscreen),
            )?)?;
        }

        menu.append(&submenu)?;
    }

    Ok(menu)
}

fn append_items<R: Runtime>(
    app: &tauri::AppHandle<R>,
    parent: &Submenu<R>,
    items: &[MacMenuItemPayload],
    text_input_focused: bool,
    suppress_custom_accelerators: bool,
    used_accelerators: &mut HashSet<String>,
) -> tauri::Result<()> {
    for item in clean_dividers(items) {
        if item.divider {
            parent.append(&PredefinedMenuItem::separator(app)?)?;
            continue;
        }

        // While a text field has focus, delegate standard clipboard/undo/select-all items to
        // AppKit's First Responder so native text editing works in every modal and input.
        if text_input_focused && !suppress_custom_accelerators {
            if let Some(predefined) = match item.id.as_str() {
                "edit-undo" => Some(PredefinedMenuItem::undo(app, Some(&item.label))?),
                "edit-redo" => Some(PredefinedMenuItem::redo(app, Some(&item.label))?),
                "edit-cut" => Some(PredefinedMenuItem::cut(app, Some(&item.label))?),
                "edit-copy" => Some(PredefinedMenuItem::copy(app, Some(&item.label))?),
                "edit-paste" => Some(PredefinedMenuItem::paste(app, Some(&item.label))?),
                "select-all" => Some(PredefinedMenuItem::select_all(app, Some(&item.label))?),
                _ => None,
            } {
                parent.append(&predefined)?;
                continue;
            }
        }

        if let Some(children) = item.submenu.as_ref() {
            if !children.is_empty() {
                let child_sub = Submenu::new(app, &item.label, !item.disabled)?;
                append_items(
                    app,
                    &child_sub,
                    children,
                    text_input_focused,
                    suppress_custom_accelerators,
                    used_accelerators,
                )?;
                parent.append(&child_sub)?;
                continue;
            }
        }

        let accel = if suppress_custom_accelerators {
            None
        } else {
            item.shortcut
                .as_deref()
                .and_then(normalize_macos_accelerator)
                .filter(|acc| used_accelerators.insert(acc.clone()))
        };

        if let Some(checked) = item.checked {
            let check_item = match CheckMenuItem::with_id(
                app,
                &item.id,
                &item.label,
                !item.disabled,
                checked,
                accel.as_deref(),
            ) {
                Ok(ci) => ci,
                Err(_) => CheckMenuItem::with_id(
                    app,
                    &item.id,
                    &item.label,
                    !item.disabled,
                    checked,
                    None::<&str>,
                )?,
            };
            parent.append(&check_item)?;
        } else {
            let menu_item = match MenuItem::with_id(
                app,
                &item.id,
                &item.label,
                !item.disabled,
                accel.as_deref(),
            ) {
                Ok(mi) => mi,
                Err(_) => MenuItem::with_id(
                    app,
                    &item.id,
                    &item.label,
                    !item.disabled,
                    None::<&str>,
                )?,
            };
            parent.append(&menu_item)?;
        }
    }
    Ok(())
}

/// Installs a minimal startup native menu on macOS before the React frontend finishes hydrating,
/// so the menu bar immediately shows `Aniframe` with working Hide / Quit actions.
#[cfg(target_os = "macos")]
pub fn install_initial_macos_menu<R: Runtime>(app: &tauri::AppHandle<R>) {
    let payload = MacMenuSyncPayload {
        sections: Vec::new(),
        app_labels: MacAppMenuLabels::default(),
        text_input_focused: false,
        suppress_custom_accelerators: false,
    };
    if let Ok(menu) = build_native_menu(app, &payload) {
        let _ = app.set_menu(menu);
    }
}

/// Replaces the native macOS application menu bar with the latest frontend menu state.
/// On Windows and Linux this is an intentional no-op.
#[tauri::command]
pub fn sync_macos_menu(app: tauri::AppHandle, payload: MacMenuSyncPayload) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let app_handle = app.clone();
        app.run_on_main_thread(move || match build_native_menu(&app_handle, &payload) {
            Ok(menu) => {
                if let Err(err) = app_handle.set_menu(menu) {
                    eprintln!("[macos_menu] set_menu failed: {err}");
                }
            }
            Err(err) => {
                eprintln!("[macos_menu] build_native_menu failed: {err}");
            }
        })
        .map_err(|e| format!("Failed to schedule macOS menu update: {e}"))?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, payload);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_cmd_and_ctrl_shortcuts_to_macos_accelerators() {
        assert_eq!(
            normalize_macos_accelerator("Cmd+Z"),
            Some("Cmd+Z".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Ctrl+Shift+S"),
            Some("Cmd+Shift+S".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd+Alt+0"),
            Some("Cmd+Alt+0".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd++"),
            Some("Cmd+Equal".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd+-"),
            Some("Cmd+Minus".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Cmd+,"),
            Some("Cmd+Comma".to_string())
        );
        assert_eq!(
            normalize_macos_accelerator("Ctrl+Opt+["),
            Some("Cmd+Alt+BracketLeft".to_string())
        );
    }

    #[test]
    fn rejects_non_cmd_shortcuts_to_avoid_hijacking_text_inputs() {
        assert_eq!(normalize_macos_accelerator("Tab"), None);
        assert_eq!(normalize_macos_accelerator("Delete"), None);
        assert_eq!(normalize_macos_accelerator("Shift+H"), None);
        assert_eq!(normalize_macos_accelerator("B"), None);
        assert_eq!(normalize_macos_accelerator(""), None);
    }

    #[test]
    fn cleans_leading_trailing_and_consecutive_dividers() {
        let div = || MacMenuItemPayload {
            id: "d".into(),
            label: String::new(),
            shortcut: None,
            disabled: false,
            divider: true,
            checked: None,
            submenu: None,
        };
        let item = |id: &str| MacMenuItemPayload {
            id: id.into(),
            label: id.into(),
            shortcut: None,
            disabled: false,
            divider: false,
            checked: None,
            submenu: None,
        };

        let raw = vec![div(), item("a"), div(), div(), item("b"), div()];
        let cleaned = clean_dividers(&raw);
        assert_eq!(cleaned.len(), 3);
        assert_eq!(cleaned[0].id, "a");
        assert!(cleaned[1].divider);
        assert_eq!(cleaned[2].id, "b");
    }
}
