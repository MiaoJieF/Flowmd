//! Portable mode support.
//!
//! When a `Flowmd.portable` marker file sits next to the executable, all
//! writable state (recovery drafts and the WebView2 profile that stores
//! localStorage preferences) is redirected into `<exe dir>/FlowmdData` so
//! nothing is written to `%APPDATA%` / `%LOCALAPPDATA%`.

use std::fs;
use std::path::{Path, PathBuf};

pub const PORTABLE_FLAG_FILE: &str = "Flowmd.portable";
pub const PORTABLE_DATA_DIR: &str = "FlowmdData";
const ENV_DATA: &str = "FLOWMD_PORTABLE_DATA";
const ENV_WEBVIEW2: &str = "WEBVIEW2_USER_DATA_FOLDER";

/// Returns the portable data directory when portable mode is active.
pub fn portable_data_dir() -> Option<PathBuf> {
    std::env::var_os(ENV_DATA)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Must run before the Tauri builder is created: WebView2 reads
/// `WEBVIEW2_USER_DATA_FOLDER` when its environment is first created.
pub fn init_portable() -> Option<PathBuf> {
    if let Some(existing) = portable_data_dir() {
        return Some(existing);
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let (data, webview) = portable_paths_for(dir)?;
    if fs::create_dir_all(&data).is_err() {
        return None;
    }
    let _ = fs::create_dir_all(&webview);
    std::env::set_var(ENV_DATA, &data);
    std::env::set_var(ENV_WEBVIEW2, &webview);
    Some(data)
}

/// Pure helper used by tests: computes the redirect paths for a given exe dir.
pub fn portable_paths_for(exe_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    if !exe_dir.join(PORTABLE_FLAG_FILE).is_file() {
        return None;
    }
    let data = exe_dir.join(PORTABLE_DATA_DIR);
    let webview = data.join("webview2");
    Some((data, webview))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_paths_require_flag() {
        let dir = std::env::temp_dir().join(format!("flowmd-portable-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(portable_paths_for(&dir).is_none());
        fs::write(dir.join(PORTABLE_FLAG_FILE), b"").unwrap();
        let (data, webview) = portable_paths_for(&dir).unwrap();
        assert_eq!(data, dir.join(PORTABLE_DATA_DIR));
        assert_eq!(webview, data.join("webview2"));
        let _ = fs::remove_dir_all(&dir);
    }
}