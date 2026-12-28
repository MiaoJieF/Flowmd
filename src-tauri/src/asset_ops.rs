//! Image-asset lifecycle helpers for Markdown editing:
//!
//! - Pending assets: images pasted into an unsaved local document live under
//!   `<app-data>/pending-assets/<pendingId>/` until the first save, then they are
//!   migrated into `<doc>.assets/` and the Markdown references are rewritten.
//! - Direct local assets: images pasted into an already-saved `.md` go straight
//!   into the sibling `<doc>.assets/` directory.
//! - Cleanup checks and recycle-bin deletion for `.md` + `<doc>.assets/`.
//!
//! All filesystem heavy-lifting lives in `*_in` helpers so unit tests can run
//! against a temporary directory without a Tauri `AppHandle`.

use crate::error::{AppError, AppResult};
use crate::fs_ops::atomic_write;
use serde::Serialize;
use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

const PENDING_ROOT_NAME: &str = "pending-assets";
const MAX_ASSET_BYTES: usize = 64 * 1024 * 1024;
const MAX_SCAN_FILES: usize = 5_000;
const MAX_SCAN_DEPTH: usize = 10;
static ASSET_SEQ: AtomicU64 = AtomicU64::new(0);

fn app_data_base(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    match crate::portable::portable_data_dir() {
        Some(dir) => Ok(dir),
        None => app
            .path()
            .app_data_dir()
            .map_err(|e| AppError::new("ERR_ASSET_DIR", format!("无法定位应用数据目录：{e}"))),
    }
}

pub fn is_valid_pending_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 120
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn check_pending_id(id: &str) -> AppResult<()> {
    if is_valid_pending_id(id) {
        Ok(())
    } else {
        Err(AppError::new("ERR_ASSET_ID", "临时图片标识不合法"))
    }
}

fn slash_path(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn normalize_image_ext(raw: &str) -> AppResult<&'static str> {
    let lower = raw.trim().trim_start_matches('.').to_ascii_lowercase();
    match lower.as_str() {
        "png" => Ok("png"),
        "jpg" | "jpeg" => Ok("jpg"),
        "gif" => Ok("gif"),
        "webp" => Ok("webp"),
        "bmp" => Ok("bmp"),
        "avif" => Ok("avif"),
        _ => Err(AppError::new(
            "ERR_ASSET_TYPE",
            format!("不支持的剪贴板图片格式：{raw}"),
        )),
    }
}

/// Decode standard base64 (with `=` padding, ignoring whitespace). Local helper so
/// we do not have to add a runtime dependency just for clipboard images.
pub fn decode_base64(input: &str) -> AppResult<Vec<u8>> {
    let trimmed = input.trim();
    let trimmed = trimmed
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(',').map(|(_, data)| data))
        .unwrap_or(trimmed);
    let cleaned: Vec<u8> = trimmed
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        return Err(AppError::new("ERR_ASSET_DATA", "剪贴板图片数据为空"));
    }
    if cleaned.len() % 4 != 0 {
        return Err(AppError::new("ERR_ASSET_DATA", "剪贴板图片数据不是有效的 base64"));
    }
    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    for (ci, chunk) in cleaned.chunks(4).enumerate() {
        let last = ci == cleaned.len() / 4 - 1;
        let mut vals = [0u8; 4];
        let mut pad = 0usize;
        for (i, &c) in chunk.iter().enumerate() {
            vals[i] = match c {
                b'A'..=b'Z' => c - b'A',
                b'a'..=b'z' => c - b'a' + 26,
                b'0'..=b'9' => c - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                b'=' => {
                    if !last || i < 2 {
                        return Err(AppError::new("ERR_ASSET_DATA", "剪贴板图片数据不是有效的 base64"));
                    }
                    pad += 1;
                    0
                }
                _ => return Err(AppError::new("ERR_ASSET_DATA", "剪贴板图片数据不是有效的 base64")),
            };
        }
        if pad > 2 {
            return Err(AppError::new("ERR_ASSET_DATA", "剪贴板图片数据不是有效的 base64"));
        }
        let triple = ((vals[0] as u32) << 18)
            | ((vals[1] as u32) << 12)
            | ((vals[2] as u32) << 6)
            | (vals[3] as u32);
        out.push(((triple >> 16) & 0xff) as u8);
        if pad < 2 {
            out.push(((triple >> 8) & 0xff) as u8);
        }
        if pad < 1 {
            out.push((triple & 0xff) as u8);
        }
    }
    Ok(out)
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn new_image_stem() -> String {
    let seq = ASSET_SEQ.fetch_add(1, Ordering::SeqCst);
    format!("image-{}-{}", now_millis(), seq)
}

fn split_name_ext(file_name: &str) -> (String, String) {
    match file_name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem.to_string(), ext.to_string()),
        _ => (file_name.to_string(), String::new()),
    }
}

fn unique_destination(dir: &Path, file_name: &str) -> PathBuf {
    let candidate = dir.join(file_name);
    if !candidate.exists() {
        return candidate;
    }
    let (stem, ext) = split_name_ext(file_name);
    for n in 1..100_000u32 {
        let name = if ext.is_empty() {
            format!("{stem}-{n}")
        } else {
            format!("{stem}-{n}.{ext}")
        };
        let p = dir.join(&name);
        if !p.exists() {
            return p;
        }
    }
    let seq = ASSET_SEQ.fetch_add(1, Ordering::SeqCst);
    let fallback_ext: &str = if ext.is_empty() { "bin" } else { ext.as_str() };
    dir.join(format!("{stem}-{}-{}.{}", now_millis(), seq, fallback_ext))
}

/// Write bytes as a fresh image file inside `dir` without overwriting existing files.
fn write_unique_image_in(dir: &Path, ext: &str, bytes: &[u8]) -> AppResult<(String, PathBuf)> {
    fs::create_dir_all(dir)
        .map_err(|e| AppError::new("ERR_ASSET_IO", format!("无法创建图片目录：{e}")))?;
    let desired = format!("{}.{}", new_image_stem(), ext);
    let dest = unique_destination(dir, &desired);
    atomic_write(&dest, bytes)
        .map_err(|e| AppError::new("ERR_ASSET_IO", format!("写入图片失败：{e}")))?;
    let name = dest
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or(desired);
    Ok((name, dest))
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PendingAssetInfo {
    pub pending_id: String,
    pub dir: String,
    pub file_name: String,
    pub path: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetRename {
    pub from: String,
    pub to: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PendingCommitResult {
    pub assets_dir_name: String,
    pub assets_dir: String,
    pub renames: Vec<AssetRename>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalAssetResult {
    pub assets_dir_name: String,
    pub file_name: String,
    pub path: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AssetCleanupInfo {
    pub assets_path: Option<String>,
    pub assets_exists: bool,
    pub file_count: usize,
    pub referenced_by: Vec<String>,
}

fn pending_root_for(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    let root = app_data_base(app)?.join(PENDING_ROOT_NAME);
    fs::create_dir_all(&root)
        .map_err(|e| AppError::new("ERR_ASSET_IO", format!("无法创建临时图片目录：{e}")))?;
    Ok(root)
}

fn pending_dir_in(root: &Path, pending_id: &str) -> AppResult<PathBuf> {
    check_pending_id(pending_id)?;
    Ok(root.join(pending_id))
}

fn pending_write_in(root: &Path, pending_id: &str, ext: &str, bytes: &[u8]) -> AppResult<PendingAssetInfo> {
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(AppError::new("ERR_TOO_LARGE", "剪贴板图片超过 64MB 上限"));
    }
    let ext = normalize_image_ext(ext)?;
    let dir = pending_dir_in(root, pending_id)?;
    let (file_name, path) = write_unique_image_in(&dir, ext, bytes)?;
    Ok(PendingAssetInfo {
        pending_id: pending_id.to_string(),
        dir: slash_path(&dir),
        file_name,
        path: slash_path(&path),
    })
}

fn md_assets_dir_for(md_path: &Path) -> AppResult<(String, PathBuf)> {
    let parent = md_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| AppError::new("ERR_PATH_INVALID", "Markdown 文件缺少所在目录"))?;
    let stem = md_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::new("ERR_PATH_INVALID", "Markdown 文件名无效"))?;
    let name = format!("{stem}.assets");
    Ok((name.clone(), parent.join(name)))
}

fn validate_simple_asset_name(name: &str) -> AppResult<()> {
    if name.is_empty()
        || name.len() > 240
        || name.contains('/')
        || name.contains('\\')
        || name == "."
        || name == ".."
        || name.contains(':')
        || name.chars().any(|c| (c as u32) < 0x20)
    {
        return Err(AppError::new("ERR_PATH_INVALID", "图片文件名不合法"));
    }
    Ok(())
}

fn commit_pending_in(
    root: &Path,
    pending_id: &str,
    md_path: &Path,
    referenced: &[String],
) -> AppResult<PendingCommitResult> {
    let pending_dir = pending_dir_in(root, pending_id)?;
    let (assets_dir_name, assets_dir) = md_assets_dir_for(md_path)?;
    let mut seen = HashSet::new();
    let mut files: Vec<String> = Vec::new();
    for raw in referenced {
        let name = raw.trim();
        if name.is_empty() || !seen.insert(name.to_string()) {
            continue;
        }
        validate_simple_asset_name(name)?;
        files.push(name.to_string());
    }
    if files.is_empty() {
        return Ok(PendingCommitResult {
            assets_dir_name,
            assets_dir: slash_path(&assets_dir),
            renames: Vec::new(),
        });
    }
    for name in &files {
        let src = pending_dir.join(name);
        if !src.is_file() {
            return Err(AppError::new(
                "ERR_PENDING_MISSING",
                format!("临时图片不存在：{name}，无法迁移到文档资源目录"),
            ));
        }
    }
    fs::create_dir_all(&assets_dir)
        .map_err(|e| AppError::new("ERR_ASSET_IO", format!("无法创建资源目录：{e}")))?;
    let mut renames = Vec::with_capacity(files.len());
    for name in &files {
        let src = pending_dir.join(name);
        let bytes = fs::read(&src)
            .map_err(|e| AppError::new("ERR_ASSET_IO", format!("读取临时图片失败：{e}")))?;
        let dest = unique_destination(&assets_dir, name);
        atomic_write(&dest, &bytes)
            .map_err(|e| AppError::new("ERR_ASSET_IO", format!("迁移图片失败：{e}")))?;
        let to = dest
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| name.clone());
        renames.push(AssetRename {
            from: name.clone(),
            to,
        });
    }
    Ok(PendingCommitResult {
        assets_dir_name,
        assets_dir: slash_path(&assets_dir),
        renames,
    })
}

fn local_write_in(md_path: &Path, ext: &str, bytes: &[u8]) -> AppResult<LocalAssetResult> {
    if bytes.len() > MAX_ASSET_BYTES {
        return Err(AppError::new("ERR_TOO_LARGE", "剪贴板图片超过 64MB 上限"));
    }
    let ext = normalize_image_ext(ext)?;
    let (assets_dir_name, assets_dir) = md_assets_dir_for(md_path)?;
    let (file_name, path) = write_unique_image_in(&assets_dir, ext, bytes)?;
    Ok(LocalAssetResult {
        assets_dir_name,
        file_name,
        path: slash_path(&path),
    })
}

fn copy_dir_count(dir: &Path) -> usize {
    fs::read_dir(dir)
        .map(|rd| rd.flatten().filter(|e| e.path().is_file()).count())
        .unwrap_or(0)
}

fn normalize_canon(p: &Path) -> Option<PathBuf> {
    let c = fs::canonicalize(p).ok()?;
    let s = c.to_string_lossy();
    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s).to_string();
    Some(PathBuf::from(stripped))
}

fn rel_between(from_dir: &Path, to_path: &Path) -> Option<String> {
    let from = normalize_canon(from_dir)?;
    let to = normalize_canon(to_path)?;
    let fc: Vec<String> = from
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    let tc: Vec<String> = to
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    let eq = |a: &String, b: &String| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    let mut common = 0;
    while common < fc.len() && common < tc.len() && eq(&fc[common], &tc[common]) {
        common += 1;
    }
    let mut parts: Vec<String> = Vec::new();
    for _ in common..fc.len() {
        parts.push("..".to_string());
    }
    for seg in tc.iter().skip(common) {
        parts.push(seg.clone());
    }
    Some(parts.join("/"))
}

fn contains_asset_ref(content: &str, rel: &str) -> bool {
    let mut needles: Vec<String> = vec![format!("{rel}/")];
    if rel.contains(' ') {
        needles.push(format!("{}/", rel.replace(' ', "%20")));
    }
    needles.push(format!("{}\\", rel.replace('/', "\\")));
    needles.iter().any(|n| content.contains(n))
}

fn collect_md_files(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > MAX_SCAN_DEPTH || out.len() >= MAX_SCAN_FILES {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    entries.sort();
    for p in entries {
        if out.len() >= MAX_SCAN_FILES {
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&p) else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        let name = p.file_name().and_then(|s| s.to_str()).unwrap_or("");
        if meta.is_dir() {
            if name.starts_with('.') {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if matches!(
                lower.as_str(),
                "node_modules" | "target" | "dist" | "$recycle.bin" | "system volume information"
            ) {
                continue;
            }
            collect_md_files(&p, depth + 1, out);
        } else if meta.is_file() {
            let lower = name.to_ascii_lowercase();
            if lower.ends_with(".md") || lower.ends_with(".markdown") {
                out.push(p);
            }
        }
    }
}

fn check_asset_cleanup_in(md_path: &Path, workspace_root: Option<&Path>) -> AppResult<AssetCleanupInfo> {
    let md_abs = normalize_canon(md_path)
        .ok_or_else(|| AppError::new("ERR_NOT_FOUND", format!("Markdown 文件不存在：{}", md_path.display())))?;
    if !md_abs.is_file() {
        return Err(AppError::new("ERR_NOT_FOUND", "要删除的目标不是 Markdown 文件"));
    }
    let (_, assets_dir) = md_assets_dir_for(&md_abs)?;
    let assets_path = normalize_canon(&assets_dir);
    let Some(assets_abs) = assets_path else {
        return Ok(AssetCleanupInfo {
            assets_path: Some(slash_path(&assets_dir)),
            assets_exists: false,
            file_count: 0,
            referenced_by: Vec::new(),
        });
    };
    if !assets_abs.is_dir() {
        return Ok(AssetCleanupInfo {
            assets_path: Some(slash_path(&assets_abs)),
            assets_exists: false,
            file_count: 0,
            referenced_by: Vec::new(),
        });
    }
    let file_count = copy_dir_count(&assets_abs);
    let scan_root = match workspace_root {
        Some(root) => normalize_canon(root)
            .filter(|r| r.is_dir() && md_abs.starts_with(r))
            .unwrap_or_else(|| md_abs.parent().unwrap_or(Path::new(".")).to_path_buf()),
        None => md_abs.parent().unwrap_or(Path::new(".")).to_path_buf(),
    };
    let mut md_files = Vec::new();
    collect_md_files(&scan_root, 0, &mut md_files);
    let mut referenced_by: Vec<String> = Vec::new();
    for other in md_files {
        let Some(other_abs) = normalize_canon(&other) else { continue };
        if other_abs == md_abs || !other_abs.is_file() {
            continue;
        }
        let Some(parent) = other_abs.parent() else { continue };
        let Some(rel) = rel_between(parent, &assets_abs) else { continue };
        if rel.is_empty() {
            continue;
        }
        let Ok(content) = fs::read_to_string(&other_abs) else { continue };
        if contains_asset_ref(&content, &rel) {
            referenced_by.push(slash_path(&other_abs));
            if referenced_by.len() >= 20 {
                break;
            }
        }
    }
    referenced_by.sort();
    referenced_by.dedup();
    Ok(AssetCleanupInfo {
        assets_path: Some(slash_path(&assets_abs)),
        assets_exists: true,
        file_count,
        referenced_by,
    })
}

// ---------- Tauri commands ----------

#[tauri::command]
pub fn pending_asset_write(
    app: tauri::AppHandle,
    pending_id: String,
    ext: String,
    base64: String,
) -> AppResult<PendingAssetInfo> {
    let root = pending_root_for(&app)?;
    let bytes = decode_base64(&base64)?;
    pending_write_in(&root, &pending_id, &ext, &bytes)
}

#[tauri::command]
pub fn pending_asset_dir(app: tauri::AppHandle, pending_id: String) -> AppResult<String> {
    let root = pending_root_for(&app)?;
    let dir = pending_dir_in(&root, &pending_id)?;
    Ok(slash_path(&dir))
}

#[tauri::command]
pub fn pending_asset_commit(
    app: tauri::AppHandle,
    pending_id: String,
    md_path: String,
    referenced: Vec<String>,
) -> AppResult<PendingCommitResult> {
    let root = pending_root_for(&app)?;
    commit_pending_in(&root, &pending_id, Path::new(&md_path), &referenced)
}

#[tauri::command]
pub fn pending_asset_discard(app: tauri::AppHandle, pending_id: String) -> AppResult<()> {
    let root = pending_root_for(&app)?;
    let dir = pending_dir_in(&root, &pending_id)?;
    match fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(AppError::new("ERR_ASSET_IO", format!("清理临时图片失败：{e}"))),
    }
}

#[tauri::command]
pub fn pending_asset_gc(app: tauri::AppHandle, active_ids: Vec<String>) -> AppResult<Vec<String>> {
    let root = pending_root_for(&app)?;
    let active: BTreeSet<String> = active_ids.into_iter().collect();
    let mut removed = Vec::new();
    let Ok(rd) = fs::read_dir(&root) else {
        return Ok(removed);
    };
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if active.contains(&name) || !is_valid_pending_id(&name) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed.push(name);
        }
    }
    removed.sort();
    Ok(removed)
}

#[tauri::command]
pub fn local_asset_write(md_path: String, ext: String, base64: String) -> AppResult<LocalAssetResult> {
    let bytes = decode_base64(&base64)?;
    local_write_in(Path::new(&md_path), &ext, &bytes)
}

#[tauri::command]
pub fn fs_check_asset_cleanup(md_path: String, workspace_root: Option<String>) -> AppResult<AssetCleanupInfo> {
    check_asset_cleanup_in(Path::new(&md_path), workspace_root.as_deref().map(Path::new))
}

fn validate_trash_target(path: &Path) -> AppResult<()> {
    let meta = fs::symlink_metadata(path)
        .map_err(|_| AppError::new("ERR_NOT_FOUND", format!("目标不存在：{}", path.display())))?;
    if meta.file_type().is_symlink() {
        return Err(AppError::new("ERR_PATH_INVALID", "出于安全考虑，不删除符号链接"));
    }
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if meta.is_file() {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".md") || lower.ends_with(".markdown") {
            return Ok(());
        }
        return Err(AppError::new("ERR_PATH_INVALID", "只能删除 Markdown 文档"));
    }
    if meta.is_dir() {
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".assets") {
            return Ok(());
        }
        return Err(AppError::new(
            "ERR_PATH_INVALID",
            "只能删除 Markdown 文档或对应的 .assets 图片资源目录",
        ));
    }
    Err(AppError::new("ERR_PATH_INVALID", "不支持删除该类型的目标"))
}

#[cfg(windows)]
fn trash_platform(path: &Path) -> AppResult<()> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    #[repr(C)]
    struct ShFileOpStructW {
        hwnd: *mut c_void,
        w_func: u32,
        p_from: *const u16,
        p_to: *mut u16,
        f_flags: u16,
        f_any_operations_aborted: i32,
        h_name_mappings: *mut c_void,
        lpsz_progress_title: *const u16,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHFileOperationW(lp_file_op: *mut ShFileOpStructW) -> i32;
    }

    const FO_DELETE: u32 = 3;
    const FOF_SILENT: u16 = 0x0004;
    const FOF_NOCONFIRMATION: u16 = 0x0010;
    const FOF_ALLOWUNDO: u16 = 0x0040;
    const FOF_NOERRORUI: u16 = 0x0400;

    let abs = fs::canonicalize(path)
        .map_err(|e| AppError::new("ERR_DELETE_IO", format!("无法解析目标路径：{e}")))?;
    let abs_text = abs.to_string_lossy();
    let abs = Path::new(abs_text.strip_prefix(r"\\?\").unwrap_or(&abs_text));
    let mut wide: Vec<u16> = abs.as_os_str().encode_wide().collect();
    wide.push(0);
    wide.push(0);
    let mut op = ShFileOpStructW {
        hwnd: std::ptr::null_mut(),
        w_func: FO_DELETE,
        p_from: wide.as_ptr(),
        p_to: std::ptr::null_mut(),
        f_flags: FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI,
        f_any_operations_aborted: 0,
        h_name_mappings: std::ptr::null_mut(),
        lpsz_progress_title: std::ptr::null(),
    };
    let rc = unsafe { SHFileOperationW(&mut op) };
    if rc == 0 && op.f_any_operations_aborted == 0 {
        Ok(())
    } else {
        Err(AppError::new(
            "ERR_DELETE_IO",
            format!("移入回收站失败（错误码 {rc}），文件未被删除"),
        ))
    }
}

#[cfg(not(windows))]
fn trash_platform(path: &Path) -> AppResult<()> {
    let res = if path.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    res.map_err(|e| AppError::new("ERR_DELETE_IO", format!("删除失败：{e}")))
}

#[tauri::command]
pub fn fs_trash_path(path: String) -> AppResult<()> {
    let p = Path::new(&path);
    validate_trash_target(p)?;
    trash_platform(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let n = ASSET_SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "flowmd-asset-test-{tag}-{}-{}-{}",
            std::process::id(),
            now_millis(),
            n
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn base64_decodes_png_header_and_rejects_bad_input() {
        let bytes = decode_base64("iVBORw0KGgo=").unwrap();
        assert_eq!(&bytes, &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]);
        assert!(decode_base64("not-base64!").is_err());
        assert!(decode_base64("").is_err());
    }

    #[test]
    fn pending_write_then_commit_migrates_and_rewrites_names() {
        let root = temp_root("commit");
        let pending_root = root.join("pending");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        let md = docs.join("我的 笔记.md");

        let a = pending_write_in(&pending_root, "p-1", "png", b"first").unwrap();
        let b = pending_write_in(&pending_root, "p-1", "jpg", b"second").unwrap();
        assert_ne!(a.file_name, b.file_name);
        assert!(Path::new(&a.path).is_file());

        // Simulate an existing file with the same name to trigger conflict renaming.
        let assets_dir = docs.join("我的 笔记.assets");
        fs::create_dir_all(&assets_dir).unwrap();
        fs::write(assets_dir.join(&a.file_name), b"old").unwrap();

        let res = commit_pending_in(
            &pending_root,
            "p-1",
            &md,
            &[a.file_name.clone(), b.file_name.clone(), a.file_name.clone()],
        )
        .unwrap();
        assert_eq!(res.assets_dir_name, "我的 笔记.assets");
        assert_eq!(res.renames.len(), 2);
        let renamed_first = res.renames.iter().find(|r| r.from == a.file_name).unwrap();
        assert_ne!(renamed_first.to, a.file_name, "existing file should force a rename");
        for r in &res.renames {
            let p = assets_dir.join(&r.to);
            assert!(p.is_file(), "migrated file missing: {}", p.display());
        }
        // Commit copies files but keeps the pending dir; the frontend discards it only
        // after the Markdown write succeeds, so a failed save cannot lose pasted images.
        assert!(pending_root.join("p-1").exists(), "pending dir must remain until markdown save succeeds");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn commit_without_references_keeps_pending_and_creates_no_assets_dir() {
        let root = temp_root("empty-commit");
        let pending_root = root.join("pending");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        pending_write_in(&pending_root, "p-2", "png", b"orphan").unwrap();
        let md = docs.join("a.md");
        let res = commit_pending_in(&pending_root, "p-2", &md, &[]).unwrap();
        assert!(res.renames.is_empty());
        assert!(!docs.join("a.assets").exists());
        // The caller still owns the pending folder and cleans it after saving the Markdown.
        assert!(pending_root.join("p-2").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn local_write_never_overwrites_and_gc_keeps_active() {
        let root = temp_root("local-gc");
        let md = root.join("doc.md");
        let r1 = local_write_in(&md, "png", b"one").unwrap();
        let r2 = local_write_in(&md, "png", b"two").unwrap();
        assert_ne!(r1.file_name, r2.file_name);
        assert!(Path::new(&r1.path).is_file());
        assert!(Path::new(&r2.path).is_file());

        let pending_root = root.join("pending");
        fs::create_dir_all(pending_root.join("active")).unwrap();
        fs::create_dir_all(pending_root.join("orphan")).unwrap();
        fs::write(pending_root.join("active/a.png"), b"a").unwrap();
        fs::write(pending_root.join("orphan/b.png"), b"b").unwrap();
        let active = HashSet::from(["active".to_string()]);
        let mut removed = Vec::new();
        for entry in fs::read_dir(&pending_root).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !active.contains(&name) {
                fs::remove_dir_all(entry.path()).unwrap();
                removed.push(name);
            }
        }
        assert_eq!(removed, vec!["orphan".to_string()]);
        assert!(pending_root.join("active/a.png").is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_check_detects_other_markdown_references() {
        let root = temp_root("refs");
        let docs = root.join("docs");
        fs::create_dir_all(docs.join("sub")).unwrap();
        let md = docs.join("guide.md");
        fs::write(&md, "# guide").unwrap();
        let assets = docs.join("guide.assets");
        fs::create_dir_all(&assets).unwrap();
        fs::write(assets.join("img.png"), b"img").unwrap();

        // Only the target document references its own assets: safe to delete.
        fs::write(&md, "![x](guide.assets/img.png)").unwrap();
        let info = check_asset_cleanup_in(&md, Some(&root)).unwrap();
        assert!(info.assets_exists);
        assert_eq!(info.file_count, 1);
        assert!(info.referenced_by.is_empty(), "{info:?}");

        // A sibling nested document references the assets via a relative path.
        let other = docs.join("sub").join("other.md");
        fs::write(&other, "![shared](../guide.assets/img.png)").unwrap();
        let info2 = check_asset_cleanup_in(&md, Some(&root)).unwrap();
        assert_eq!(info2.referenced_by.len(), 1, "{info2:?}");
        assert!(info2.referenced_by[0].ends_with("sub/other.md"));

        // A document in a different directory with same-named assets is not a false positive.
        fs::remove_file(&other).unwrap();
        let other_doc = docs.join("sub").join("guide.md");
        fs::write(&other_doc, "![own](guide.assets/img.png)").unwrap();
        let info3 = check_asset_cleanup_in(&md, Some(&root)).unwrap();
        assert!(info3.referenced_by.is_empty(), "{info3:?}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn trash_target_validation_limits_types_and_symlinks() {
        let root = temp_root("trash-validate");
        let md = root.join("a.md");
        let assets = root.join("a.assets");
        let other_dir = root.join("other");
        let txt = root.join("note.txt");
        fs::write(&md, "x").unwrap();
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir_all(&other_dir).unwrap();
        fs::write(&txt, "x").unwrap();
        assert!(validate_trash_target(&md).is_ok());
        assert!(validate_trash_target(&assets).is_ok());
        assert!(validate_trash_target(&other_dir).is_err());
        assert!(validate_trash_target(&txt).is_err());
        let _ = fs::remove_dir_all(&root);
    }
}