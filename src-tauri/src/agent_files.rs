//! The files AI agents may touch through MCP: new ones in `<Documents>/Aniframe/`, the project
//! files already there, and one picture at a time to read. The artist's files are never
//! overwritten or deleted: every write takes a name that is still free.

use crate::mcp_server::require_main;
use crate::animation_video::{self, PART_PREFIX};
use crate::{file_open, native_docs};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use tauri::ipc::Channel;
use tauri::Manager;

const WRITE_EXTS: &[&str] = &["ink", "psd", "png", "jpg", "webp", "gif", "mp4", "webm"];
const PROJECT_EXTS: &[&str] = &["ink", "sora", "psd", "psb", "clip"];
const MAX_NAME_CHARS: usize = 100;
const MAX_COPIES: u32 = 999;
const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_SVG_BYTES: u64 = 8 * 1024 * 1024;
/// The same for every refusal, so it says nothing about which files exist.
const UNREADABLE_IMAGE: &str = "Aniframe cannot read a picture there. Give the full path of a PNG, \
    JPEG, WebP, BMP or GIF file up to 32 MB or an SVG up to 8 MB on this computer.";
const NO_SUCH_PROJECT: &str = "There is no project with that name in the Aniframe folder.";

#[derive(serde::Serialize)]
pub(crate) struct Written {
    path: String,
    bytes: u64,
}

#[derive(serde::Serialize)]
pub(crate) struct Folder {
    name: String,
    path: String,
}

#[derive(serde::Serialize)]
pub(crate) struct Project {
    name: String,
    size: u64,
    /// Milliseconds since 1970.
    modified: u64,
}

/// `<Documents>/Aniframe`, which may not exist yet. Reading never creates it.
fn folder(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .document_dir()
        .map(|documents| documents.join("Aniframe"))
        .map_err(|_| "The Documents folder is not available".to_string())
}

/// The folder to write in, created on first use.
fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = folder(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Could not create the Aniframe folder: {e}"))?;
    fs::canonicalize(&dir).map_err(|e| format!("Could not open the Aniframe folder: {e}"))
}

/// Names Windows gives to devices, whatever extension or folder they come with.
fn is_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") {
        return true;
    }
    let port = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"));
    port.is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
}

/// One path segment that is an ordinary file name on every system.
fn check_name(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.chars().count() <= MAX_NAME_CHARS
        && !name.starts_with('.')
        && !name.ends_with(['.', ' '])
        && !name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && !is_device_name(name);
    if ok {
        Ok(())
    } else {
        Err("That is not a usable file name. Choose a short plain name.".to_string())
    }
}

/// `stem`, then `stem (2)`, `stem (3)`...
fn numbered(stem: &str, n: u32) -> String {
    if n == 1 {
        stem.to_string()
    } else {
        format!("{stem} ({n})")
    }
}

/// Creates a new empty file in `dir`, never opening one that exists.
fn create_new_file(dir: &Path, stem: &str, ext: &str) -> Result<(PathBuf, fs::File), String> {
    check_name(stem)?;
    if !WRITE_EXTS.contains(&ext) {
        return Err("Agents cannot write that kind of file".to_string());
    }
    for n in 1..=MAX_COPIES {
        let path = dir.join(format!("{}.{ext}", numbered(stem, n)));
        if path.symlink_metadata().is_ok() {
            continue;
        }
        match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("Could not create the file: {e}")),
        }
    }
    Err("There are too many files with that name. Choose another.".to_string())
}

fn create_new_folder(root: &Path, stem: &str) -> Result<(String, PathBuf), String> {
    check_name(stem)?;
    for n in 1..=MAX_COPIES {
        let name = numbered(stem, n);
        let path = root.join(&name);
        match fs::create_dir(&path) {
            Ok(()) => return Ok((name, path)),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
            Err(e) => return Err(format!("Could not create the folder: {e}")),
        }
    }
    Err("There are too many folders with that name. Choose another.".to_string())
}

/// A folder directly inside `root`, not a link that leads elsewhere.
fn subfolder(root: &Path, name: &str) -> Result<PathBuf, String> {
    check_name(name)?;
    let path = root.join(name);
    let plain = path.symlink_metadata().is_ok_and(|meta| meta.is_dir() && !meta.file_type().is_symlink());
    let inside = fs::canonicalize(&path).is_ok_and(|canon| canon.parent() == Some(root));
    if plain && inside {
        Ok(path)
    } else {
        Err("That folder is not in the Aniframe folder".to_string())
    }
}

fn write_new(root: &Path, folder: Option<&str>, stem: &str, ext: &str, data: &[u8]) -> Result<PathBuf, String> {
    let dir = match folder {
        Some(name) => subfolder(root, name)?,
        None => root.to_path_buf(),
    };
    let (path, mut file) = create_new_file(&dir, stem, ext)?;
    if let Err(e) = file.write_all(data).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(format!("Could not write the file: {e}"));
    }
    Ok(path)
}

fn written(path: &Path) -> Result<Written, String> {
    let bytes = fs::metadata(path).map_err(|e| e.to_string())?.len();
    Ok(Written { path: file_open::normalize_display_path(path), bytes })
}

/// A project file directly inside `root`.
fn project_path(root: &Path, name: &str) -> Option<PathBuf> {
    check_name(name).ok()?;
    let path = root.join(name);
    let meta = path.symlink_metadata().ok()?;
    (meta.is_file() && !meta.file_type().is_symlink() && crate::has_allowed_extension(&path, PROJECT_EXTS))
        .then_some(path)
}

fn list_projects(root: &Path) -> Vec<Project> {
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut projects: Vec<Project> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let meta = fs::metadata(project_path(root, &name)?).ok()?;
            let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
            Some(Project { name, size: meta.len(), modified })
        })
        .collect();
    projects.sort_by_key(|p| std::cmp::Reverse(p.modified));
    projects
}

fn has_image_signature(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(&[0xFF, 0xD8, 0xFF])
        || bytes.starts_with(b"GIF87a")
        || bytes.starts_with(b"GIF89a")
        || bytes.starts_with(b"BM")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP".as_slice()))
}

/// A full path on a local drive that names no device or alternate data stream. Decided from the
/// text alone: asking the file system about a network path makes Windows sign in to that server.
fn is_local_path(raw: &str) -> bool {
    let mut start = raw.chars().take(2);
    let network = matches!((start.next(), start.next()), (Some('\\' | '/'), Some('\\' | '/')));
    let path = Path::new(raw);
    !network
        && !raw.contains('\0')
        && path.is_absolute()
        && path.components().all(|c| match c {
            std::path::Component::Normal(part) => part
                .to_str()
                .is_some_and(|p| !cfg!(windows) || !(is_device_name(p) || p.contains(':'))),
            _ => true,
        })
}

#[cfg(windows)]
fn is_on_local_drive(canonical: &Path) -> bool {
    use std::path::{Component, Prefix};
    // A mapped network drive or a junction to a share resolves to a UNC path.
    matches!(
        canonical.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
    )
}

#[cfg(not(windows))]
fn is_on_local_drive(_canonical: &Path) -> bool {
    true
}

/// Recognise the root tag, never a stray "<svg" in a renamed text file. The editor parses XML.
fn has_svg_signature(bytes: &[u8]) -> bool {
    let Ok(xml) = std::str::from_utf8(bytes) else { return false };
    let mut rest = xml.trim_start_matches('\u{feff}').trim_start();
    loop {
        let end = if rest.starts_with("<?") {
            "?>"
        } else if rest.starts_with("<!--") {
            "-->"
        } else if rest.starts_with("<!DOCTYPE svg") {
            ">"
        } else {
            return rest.strip_prefix("<svg").and_then(|s| s.as_bytes().first())
                .is_some_and(|b| b.is_ascii_whitespace() || matches!(b, b'/' | b'>'));
        };
        let Some((_, tail)) = rest.split_once(end) else { return false };
        rest = tail.trim_start();
    }
}

fn read_image(raw: &str) -> Option<Vec<u8>> {
    if !is_local_path(raw) {
        return None;
    }
    let path = Path::new(raw);
    let svg = crate::has_allowed_extension(path, &["svg"]);
    if !svg && !crate::has_allowed_extension(path, &["png", "jpg", "jpeg", "webp", "bmp", "gif"]) {
        return None;
    }
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return None;
    }
    let canonical = fs::canonicalize(path).ok()?;
    if !is_on_local_drive(&canonical) {
        return None;
    }
    let limit = if svg { MAX_SVG_BYTES } else { MAX_IMAGE_BYTES };
    if meta.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(&canonical)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    let recognised = if svg { has_svg_signature(&bytes) } else { has_image_signature(&bytes) };
    (bytes.len() as u64 <= limit && recognised).then_some(bytes)
}

#[tauri::command]
pub(crate) async fn agent_write_file(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<Written, String> {
    require_main(&window)?;
    let name = crate::header_str(&request, "x-name")?;
    let ext = crate::header_str(&request, "x-ext")?;
    let folder = crate::header_str(&request, "x-folder").ok();
    let data = crate::raw_body(&request)?.to_vec();
    let root = root(&app)?;
    tokio::task::spawn_blocking(move || written(&write_new(&root, folder.as_deref(), &name, &ext, &data)?))
        .await
        .map_err(|e| e.to_string())?
}

/// Saves a copy of an open document as a new `.ink` file. The tab keeps its own file.
#[tauri::command]
pub(crate) async fn agent_save_ink(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    doc_id: String,
    name: String,
) -> Result<Written, String> {
    require_main(&window)?;
    let (path, file) = create_new_file(&root(&app)?, &name, "ink")?;
    drop(file);
    let target = path.clone();
    let saved = tokio::task::spawn_blocking(move || native_docs::save_document_ink_streaming(&doc_id, &target))
        .await
        .map_err(|e| e.to_string())
        .and_then(|res| res.map(|_| ()));
    if let Err(e) = saved {
        let _ = fs::remove_file(&path);
        return Err(e);
    }
    written(&path)
}

/// The folder of numbered frames each running export made, by export ID.
static EXPORT_FOLDERS: Mutex<Vec<(String, PathBuf)>> = Mutex::new(Vec::new());

fn remove_leftovers(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let ours = entry.file_name().to_str().is_some_and(|name| name.starts_with(PART_PREFIX));
        if ours && entry.file_type().is_ok_and(|kind| kind.is_file()) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Deletes the frames an export wrote, and its folder if nothing else is in it.
fn remove_export_folder(folder: &Path) {
    let Ok(entries) = fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let frame = name.to_str().and_then(|n| n.strip_prefix("frame_")?.strip_suffix(".png"));
        if frame.is_some_and(|n| n.chars().all(|c| c.is_ascii_digit())) {
            let _ = fs::remove_file(entry.path());
        }
    }
    let _ = fs::remove_dir(folder);
}

/// Freezes the document an export renders from and, for numbered frames, makes their folder.
#[tauri::command]
pub(crate) async fn agent_export_begin(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    doc_id: String,
    export_id: String,
    folder_name: Option<String>,
) -> Result<Option<Folder>, String> {
    require_main(&window)?;
    let root = root(&app)?;
    remove_leftovers(&root);
    let made = folder_name.map(|name| create_new_folder(&root, &name)).transpose()?;
    if let Err(e) = native_docs::open_export_snapshot(&doc_id, &export_id) {
        if let Some((_, path)) = &made {
            remove_export_folder(path);
        }
        return Err(e);
    }
    Ok(made.map(|(name, path)| {
        let shown = file_open::normalize_display_path(&path);
        EXPORT_FOLDERS.lock().unwrap_or_else(|e| e.into_inner()).push((export_id, path));
        Folder { name, path: shown }
    }))
}

/// Ends an export, or cancels a running one. Unless `keep`, what it wrote in its folder goes too.
#[tauri::command]
pub(crate) async fn agent_export_end(window: tauri::WebviewWindow, export_id: String, keep: bool) -> Result<(), String> {
    require_main(&window)?;
    native_docs::close_export_snapshot(&export_id);
    let mut folders = EXPORT_FOLDERS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(at) = folders.iter().position(|(id, _)| *id == export_id) {
        if keep {
            folders.swap_remove(at);
        } else {
            // Remembered, so a second call can remove a frame that was still being written.
            remove_export_folder(&folders[at].1);
        }
    }
    Ok(())
}

/// `doc_id` is the export's frozen copy from `agent_export_begin`.
#[tauri::command]
pub(crate) async fn agent_export_video(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    doc_id: String,
    video: animation_video::Video,
    name: String,
    progress: Channel<usize>,
) -> Result<Written, String> {
    require_main(&window)?;
    video.validate()?;
    check_name(&name)?;
    let dir = root(&app)?;
    let ext = video.extension();
    let mut nonce = [0; 8];
    getrandom::getrandom(&mut nonce).map_err(|e| e.to_string())?;
    let part = dir.join(format!("{PART_PREFIX}{}.{ext}", hex::encode(nonce)));
    let copy = doc_id.clone();
    animation_video::render_movie(doc_id, video, part.clone(), progress, move || {
        if native_docs::has_document(&copy) {
            Ok(())
        } else {
            Err("The export was cancelled".into())
        }
    })
    .await?;
    // The name is taken only now, so a cancelled export leaves no empty file under it.
    let moved = create_new_file(&dir, &name, ext).and_then(|(path, file)| {
        drop(file);
        fs::rename(&part, &path).map(|()| path.clone()).map_err(|e| {
            let _ = fs::remove_file(&path);
            format!("Could not name the movie: {e}")
        })
    });
    match moved {
        Ok(path) => written(&path),
        Err(e) => {
            let _ = fs::remove_file(&part);
            Err(e)
        }
    }
}

#[tauri::command]
pub(crate) async fn agent_list_projects(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<Vec<Project>, String> {
    require_main(&window)?;
    Ok(list_projects(&folder(&app)?))
}

#[tauri::command]
pub(crate) async fn agent_project_path(app: tauri::AppHandle, window: tauri::WebviewWindow, name: String) -> Result<String, String> {
    require_main(&window)?;
    project_path(&folder(&app)?, &name)
        .map(|path| file_open::normalize_display_path(&path))
        .ok_or_else(|| NO_SUCH_PROJECT.to_string())
}

#[tauri::command]
pub(crate) async fn agent_read_image(window: tauri::WebviewWindow, path: String) -> Result<tauri::ipc::Response, String> {
    require_main(&window)?;
    tokio::task::spawn_blocking(move || read_image(&path))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
        .ok_or_else(|| UNREADABLE_IMAGE.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

    /// An empty folder of its own, canonical like the real root.
    fn temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "aniframe-agent-files-{label}-{}-{}",
            std::process::id(),
            ink_engine::history::unix_now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::canonicalize(&dir).unwrap()
    }

    #[test]
    fn writes_only_new_files_and_numbers_taken_names() {
        let root = temp_root("write");
        fs::write(root.join("Art.png"), b"the artist's").unwrap();
        let first = write_new(&root, None, "Art", "png", PNG).unwrap();
        let second = write_new(&root, None, "Art", "png", PNG).unwrap();
        assert_eq!(first, root.join("Art (2).png"));
        assert_eq!(second, root.join("Art (3).png"));
        assert_eq!(fs::read(root.join("Art.png")).unwrap(), b"the artist's");
        fs::create_dir(root.join("Dir.png")).unwrap();
        assert_eq!(write_new(&root, None, "Dir", "png", PNG).unwrap(), root.join("Dir (2).png"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn refuses_names_that_leave_the_folder_or_name_devices() {
        let root = temp_root("names");
        let long = "x".repeat(MAX_NAME_CHARS + 1);
        for name in [
            "", ".", "..", "../up", r"..\up", "a/b", r"a\b", "C:", r"C:\x", "a:stream", ".hidden",
            "trail.", "trail ", "CON", "con", "nul.tar", "COM1", "LPT9", "a\nb", "a?b", long.as_str(),
        ] {
            assert!(write_new(&root, None, name, "png", PNG).is_err(), "{name:?}");
            assert!(create_new_folder(&root, name).is_err(), "{name:?}");
            assert!(write_new(&root, Some(name), "frame", "png", PNG).is_err(), "{name:?}");
        }
        for name in ["Console", "COM10", "Chapter 1.2", "絵コンテ"] {
            assert!(check_name(name).is_ok(), "{name}");
        }
        assert!(write_new(&root, None, "script", "exe", PNG).is_err());
        assert!(write_new(&root, Some("missing"), "frame", "png", PNG).is_err());
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_cancelled_export_removes_only_what_it_wrote() {
        let root = temp_root("cancel");
        let (_, frames) = create_new_folder(&root, "Walk").unwrap();
        fs::write(frames.join("frame_0001.png"), PNG).unwrap();
        remove_export_folder(&frames);
        assert!(!frames.exists());

        let (_, frames) = create_new_folder(&root, "Walk").unwrap();
        fs::write(frames.join("frame_0001.png"), PNG).unwrap();
        fs::write(frames.join("frame_notes.png"), b"the artist's").unwrap();
        remove_export_folder(&frames);
        assert_eq!(fs::read_dir(&frames).unwrap().count(), 1);

        fs::write(root.join(format!("{PART_PREFIX}0a.mp4")), b"half").unwrap();
        fs::write(root.join("Walk.mp4"), b"the artist's").unwrap();
        remove_leftovers(&root);
        assert!(root.join("Walk.mp4").exists());
        assert!(!root.join(format!("{PART_PREFIX}0a.mp4")).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn numbers_folders_and_writes_into_them() {
        let root = temp_root("folders");
        assert_eq!(create_new_folder(&root, "Walk").unwrap().0, "Walk");
        assert_eq!(create_new_folder(&root, "Walk").unwrap().0, "Walk (2)");
        let frame = write_new(&root, Some("Walk (2)"), "frame_0001", "png", PNG).unwrap();
        assert_eq!(frame, root.join("Walk (2)").join("frame_0001.png"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn lists_and_resolves_only_project_files_in_the_folder() {
        let root = temp_root("projects");
        fs::write(root.join("Hero.ink"), b"x").unwrap();
        fs::write(root.join("notes.txt"), b"x").unwrap();
        fs::create_dir(root.join("Folder.ink")).unwrap();
        let names: Vec<String> = list_projects(&root).into_iter().map(|p| p.name).collect();
        assert_eq!(names, ["Hero.ink"]);
        assert_eq!(project_path(&root, "Hero.ink"), Some(root.join("Hero.ink")));
        for name in ["notes.txt", "Folder.ink", "Gone.ink", "../Hero.ink"] {
            assert_eq!(project_path(&root, name), None, "{name}");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn looking_in_a_folder_that_is_not_there_finds_nothing_and_creates_nothing() {
        let root = temp_root("missing");
        let folder = root.join("Aniframe");
        assert!(list_projects(&folder).is_empty());
        assert_eq!(project_path(&folder, "Hero.ink"), None);
        assert!(!folder.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reads_only_local_pictures_recognised_by_their_content() {
        let root = temp_root("read");
        let at = |name: &str| file_open::normalize_display_path(&root.join(name));
        fs::write(root.join("ref.png"), PNG).unwrap();
        fs::write(root.join("secret.png"), b"a password").unwrap();
        fs::write(root.join("photo.txt"), PNG).unwrap();
        assert_eq!(read_image(&at("ref.png")).as_deref(), Some(PNG));
        let svg = b"\xef\xbb\xbf<?xml version=\"1.0\"?>\n<!--artist-->\n<svg xmlns=\"http://www.w3.org/2000/svg\"><path/></svg>";
        fs::write(root.join("art.SVG"), svg).unwrap();
        fs::write(root.join("secret.svg"), b"private notes <svg/>").unwrap();
        fs::write(root.join("wrong.svg"), b"<svgscript/>").unwrap();
        fs::write(root.join("fake.svg"), PNG).unwrap();
        fs::write(root.join("fake.png"), svg).unwrap();
        assert_eq!(read_image(&at("art.SVG")).as_deref(), Some(svg.as_slice()));
        fs::write(root.join("oversized.svg"), svg).unwrap();
        let oversized = fs::OpenOptions::new().write(true).open(root.join("oversized.svg")).unwrap();
        oversized.set_len(MAX_SVG_BYTES + 1).unwrap();
        drop(oversized);
        for path in ["secret.png", "photo.txt", "gone.png", "secret.svg", "wrong.svg", "fake.svg", "fake.png", "oversized.svg"] {
            assert_eq!(read_image(&at(path)), None, "{path}");
        }
        assert_eq!(read_image("ref.png"), None);
        for path in [r"\\server\share\a.png", "//server/share/a.png", r"\\.\C:\a.png", r"\\?\C:\a.png"] {
            assert!(!is_local_path(path), "{path}");
        }
        if cfg!(windows) {
            for path in [r"C:\pictures\CON.png", r"C:\pictures\a.png:stream", r"C:a.png"] {
                assert!(!is_local_path(path), "{path}");
            }
            assert!(is_local_path(r"C:\pictures\a.png"));
        }
        let big = fs::File::create(root.join("big.png")).unwrap();
        (&big).write_all(PNG).unwrap();
        big.set_len(MAX_IMAGE_BYTES + 1).unwrap();
        drop(big);
        assert_eq!(read_image(&at("big.png")), None);
        fs::remove_dir_all(root).unwrap();
    }
}
