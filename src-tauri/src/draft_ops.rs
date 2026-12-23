use crate::error::{AppError, AppResult};
use crate::fs_ops::atomic_write;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

/// Max accepted draft payload (bytes). Drafts are plain JSON with the full document text.
const DRAFT_MAX_BYTES: usize = 32 * 1024 * 1024;
const DRAFT_DIR_NAME: &str = "recovery";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    pub key: String,
    pub payload: String,
}

/// Draft keys become file names (`<key>.json`); only a conservative ASCII subset is accepted.
pub fn is_valid_draft_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 120
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn check_key(key: &str) -> AppResult<()> {
    if is_valid_draft_key(key) {
        Ok(())
    } else {
        Err(AppError::new("ERR_DRAFT_KEY", "恢复草稿标识不合法"))
    }
}

fn drafts_dir(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    let base = match crate::portable::portable_data_dir() {
        Some(dir) => dir,
        None => app
            .path()
            .app_data_dir()
            .map_err(|e| AppError::new("ERR_DRAFT_DIR", format!("无法定位应用数据目录：{e}")))?,
    };
    let dir = base.join(DRAFT_DIR_NAME);
    fs::create_dir_all(&dir)
        .map_err(|e| AppError::new("ERR_DRAFT_DIR", format!("无法创建恢复草稿目录：{e}")))?;
    Ok(dir)
}

fn draft_path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("{key}.json"))
}

fn write_draft_in(dir: &Path, key: &str, payload: &str) -> AppResult<()> {
    check_key(key)?;
    if payload.len() > DRAFT_MAX_BYTES {
        return Err(AppError::new("ERR_DRAFT_TOO_LARGE", "文档过大，无法写入恢复草稿"));
    }
    fs::create_dir_all(dir)
        .map_err(|e| AppError::new("ERR_DRAFT_DIR", format!("无法创建恢复草稿目录：{e}")))?;
    atomic_write(&draft_path(dir, key), payload.as_bytes())
        .map_err(|e| AppError::new("ERR_DRAFT_IO", format!("写入恢复草稿失败：{e}")))
}

fn list_drafts_in(dir: &Path) -> AppResult<Vec<DraftRecord>> {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(AppError::new("ERR_DRAFT_IO", format!("读取恢复草稿目录失败：{e}"))),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_valid_draft_key(stem) {
            continue;
        }
        if let Ok(payload) = fs::read_to_string(&path) {
            out.push(DraftRecord {
                key: stem.to_string(),
                payload,
            });
        }
    }
    out.sort_by(|a, b| a.key.cmp(&b.key));
    Ok(out)
}

fn remove_draft_in(dir: &Path, key: &str) -> AppResult<()> {
    check_key(key)?;
    match fs::remove_file(draft_path(dir, key)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AppError::new("ERR_DRAFT_IO", format!("删除恢复草稿失败：{e}"))),
    }
}

fn clear_drafts_in(dir: &Path) -> AppResult<()> {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(AppError::new("ERR_DRAFT_IO", format!("读取恢复草稿目录失败：{e}"))),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if is_valid_draft_key(stem) {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

/// Persist (or overwrite) a recovery draft. `payload` is opaque JSON produced by the frontend.
#[tauri::command]
pub fn draft_write(app: tauri::AppHandle, key: String, payload: String) -> AppResult<()> {
    let dir = drafts_dir(&app)?;
    write_draft_in(&dir, &key, &payload)
}

#[tauri::command]
pub fn draft_list(app: tauri::AppHandle) -> AppResult<Vec<DraftRecord>> {
    let dir = drafts_dir(&app)?;
    list_drafts_in(&dir)
}

#[tauri::command]
pub fn draft_remove(app: tauri::AppHandle, key: String) -> AppResult<()> {
    let dir = drafts_dir(&app)?;
    remove_draft_in(&dir, &key)
}

#[tauri::command]
pub fn draft_clear(app: tauri::AppHandle) -> AppResult<()> {
    let dir = drafts_dir(&app)?;
    clear_drafts_in(&dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static SEQ: AtomicUsize = AtomicUsize::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "flowmd-draft-test-{}-{}-{}",
            std::process::id(),
            tag,
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn draft_keys_are_restricted() {
        assert!(is_valid_draft_key("f-1a2b3c"));
        assert!(is_valid_draft_key("u_abc-123"));
        assert!(!is_valid_draft_key(""));
        assert!(!is_valid_draft_key("../evil"));
        assert!(!is_valid_draft_key("a/b"));
        assert!(!is_valid_draft_key("a.b"));
        assert!(!is_valid_draft_key("中文"));
        assert!(!is_valid_draft_key(&"x".repeat(121)));
    }

    #[test]
    fn draft_roundtrip_write_list_remove() {
        let dir = temp_dir("roundtrip");
        assert!(list_drafts_in(&dir).unwrap().is_empty());

        write_draft_in(&dir, "f-one", "{\"n\":1}").unwrap();
        write_draft_in(&dir, "m-two", "{\"n\":2}").unwrap();
        // Overwrite keeps a single record per key.
        write_draft_in(&dir, "f-one", "{\"n\":3}").unwrap();
        // Non-draft files in the directory are ignored.
        fs::write(dir.join("README.txt"), "ignore me").unwrap();
        fs::write(dir.join("bad name.json"), "{}").unwrap();

        let list = list_drafts_in(&dir).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].key, "f-one");
        assert_eq!(list[0].payload, "{\"n\":3}");
        assert_eq!(list[1].key, "m-two");

        remove_draft_in(&dir, "f-one").unwrap();
        // Removing a missing draft is not an error.
        remove_draft_in(&dir, "f-one").unwrap();
        let list = list_drafts_in(&dir).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].key, "m-two");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_rejects_bad_keys_and_oversized_payloads() {
        let dir = temp_dir("reject");
        assert!(write_draft_in(&dir, "../x", "{}").is_err());
        assert!(remove_draft_in(&dir, "a/b").is_err());
        let big = "x".repeat(DRAFT_MAX_BYTES + 1);
        let err = write_draft_in(&dir, "f-big", &big).unwrap_err();
        assert_eq!(err.code, "ERR_DRAFT_TOO_LARGE");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_clear_removes_only_json_drafts() {
        let dir = temp_dir("clear");
        write_draft_in(&dir, "f-a", "{}").unwrap();
        write_draft_in(&dir, "f-b", "{}").unwrap();
        fs::write(dir.join("keep.txt"), "keep").unwrap();
        clear_drafts_in(&dir).unwrap();
        assert!(list_drafts_in(&dir).unwrap().is_empty());
        assert!(dir.join("keep.txt").exists());
        // Clearing a missing directory is fine.
        let missing = temp_dir("missing");
        assert!(clear_drafts_in(&missing).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }
}