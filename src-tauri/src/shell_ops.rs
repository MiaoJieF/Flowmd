//! Single-instance forwarding, command-line file arguments and app info.

use crate::error::AppResult;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

/// Files forwarded by a second instance before the frontend started listening.
#[derive(Default)]
pub struct PendingOpenFiles(pub Mutex<Vec<String>>);

pub const OPEN_FILES_EVENT: &str = "flowmd://open-files";

fn is_supported_doc(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(),
        Some("md" | "markdown" | "mdz")
    )
}

/// Extract supported document paths from a full argv (argv[0] is the exe).
/// Relative paths are resolved against `cwd`; missing files and flags are skipped.
pub fn files_from_args(args: &[String], cwd: &Path) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut after_sep = false;
    for raw in args.iter().skip(1) {
        if !after_sep && raw == "--" {
            after_sep = true;
            continue;
        }
        if !after_sep && raw.starts_with('-') {
            continue;
        }
        if raw.is_empty() {
            continue;
        }
        let candidate = PathBuf::from(raw);
        let joined = if candidate.is_absolute() {
            candidate
        } else {
            cwd.join(candidate)
        };
        if !joined.is_file() || !is_supported_doc(&joined) {
            continue;
        }
        let Ok(abs) = std::path::absolute(&joined) else {
            continue;
        };
        let s = abs.to_string_lossy().to_string();
        if !out.iter().any(|x| x == &s) {
            out.push(s);
        }
    }
    out
}

pub fn detect_startup_files() -> Vec<String> {
    let args: Vec<String> = std::env::args().collect();
    let cwd = std::env::current_dir().unwrap_or_default();
    files_from_args(&args, &cwd)
}

pub fn take_pending_files(state: &PendingOpenFiles) -> Vec<String> {
    state
        .0
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default()
}

#[tauri::command]
pub fn take_pending_open_files(state: tauri::State<'_, PendingOpenFiles>) -> Vec<String> {
    take_pending_files(&state)
}

/// Callback for a second launch: focus the existing window and hand over files.
pub fn on_second_instance(app: &AppHandle, argv: Vec<String>, cwd: String) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    let cwd_path = PathBuf::from(&cwd);
    let files = files_from_args(&argv, &cwd_path);
    if files.is_empty() {
        return;
    }
    if let Some(state) = app.try_state::<PendingOpenFiles>() {
        if let Ok(mut g) = state.0.lock() {
            for f in &files {
                if !g.iter().any(|x| x == f) {
                    g.push(f.clone());
                }
            }
        }
    }
    let _ = app.emit(OPEN_FILES_EVENT, files);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub identifier: String,
    pub portable: bool,
    pub data_dir: Option<String>,
    pub update_endpoint: Option<String>,
    pub update_configured: bool,
}

pub fn resolve_endpoint(app: &AppHandle) -> Option<String> {
    // Explicit override for local testing / self-hosted mirrors.
    if let Ok(v) = std::env::var("FLOWMD_UPDATE_ENDPOINT") {
        let t = v.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("endpoints"))
        .and_then(|e| e.as_array())
        .and_then(|a| a.first())
        .and_then(|s| s.as_str())
        .map(|s| s.to_string())
}

#[tauri::command]
pub fn app_info(app: AppHandle) -> AppResult<AppInfo> {
    let pkg = app.package_info();
    let endpoint = resolve_endpoint(&app);
    Ok(AppInfo {
        name: "Flowmd".to_string(),
        version: pkg.version.to_string(),
        identifier: app.config().identifier.clone(),
        portable: crate::portable::portable_data_dir().is_some(),
        data_dir: crate::portable::portable_data_dir().or_else(|| app.path().app_data_dir().ok()).map(|p| p.to_string_lossy().to_string()),
        update_configured: endpoint.is_some(),
        update_endpoint: endpoint,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_from_args_filters_flags_and_extensions() {
        let dir = std::env::temp_dir().join(format!("flowmd-args-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let md = dir.join("a.md");
        let mdz = dir.join("b.MDZ");
        let txt = dir.join("c.txt");
        std::fs::write(&md, "x").unwrap();
        std::fs::write(&mdz, "x").unwrap();
        std::fs::write(&txt, "x").unwrap();

        let args = vec![
            "Flowmd.exe".to_string(),
            "--flag".to_string(),
            "a.md".to_string(),
            mdz.to_string_lossy().to_string(),
            txt.to_string_lossy().to_string(),
            "missing.md".to_string(),
            "a.md".to_string(),
        ];
        let files = files_from_args(&args, &dir);
        assert_eq!(files.len(), 2);
        assert!(files[0].ends_with("a.md"));
        assert!(files[1].to_lowercase().ends_with("b.mdz"));

        // After `--`, a dash-prefixed file is still treated as a path (and skipped if missing).
        let args2 = vec!["Flowmd.exe".to_string(), "--".to_string(), "-weird.md".to_string()];
        assert!(files_from_args(&args2, &dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}