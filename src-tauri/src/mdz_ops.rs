use crate::error::{AppError, AppResult};
use crate::fs_ops::atomic_write;
use mdzip_core::{
    is_markdown, spec_version, Application, CreateOptions, Limits, Manifest, MdzArchive, Mode, Update,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const CORE_NAME: &str = "mdzip-core-rust";
const CORE_VERSION: &str = "0.1.0";
const CORE_URL: &str = "https://github.com/mdzip-project/mdzip-core-rust";

#[derive(Default)]
pub struct MdzState {
    next_id: AtomicU64,
    sessions: Mutex<HashMap<String, MdzSession>>,
}

pub struct MdzSession {
    pub host_path: PathBuf,
    pub archive: MdzArchive,
    pub archive_version: u64,
    pub entry_point: String,
    pub conformance: String,
    pub recovery_note: Option<String>,
    /// True for archives opened through an external/into-archive link (M4.3):
    /// they can be read, rendered and exported, but never modified on disk.
    pub read_only: bool,
}

// ---------- DTOs ----------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticDto {
    pub level: String,
    pub code: String,
    pub message: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EntryDto {
    pub path: String,
    pub size: u64,
    pub compressed_size: u64,
    pub method: u16,
    pub kind: String,
    pub is_markdown: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub archive_id: String,
    pub host_path: String,
    pub title: String,
    pub title_source: String,
    pub mode: String,
    pub entry_point: String,
    pub spec_version: Option<String>,
    pub entries: Vec<EntryDto>,
    pub documents: Vec<String>,
    pub diagnostics: Vec<DiagnosticDto>,
    pub conformance: String,
    pub recovery_note: Option<String>,
    pub archive_version: u64,
    pub read_only: bool,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum MdzOpenOutcome {
    Ok { workspace: Workspace },
    NeedChoice {
        path: String,
        code: String,
        message: String,
        candidates: Vec<String>,
    },
}

#[derive(Deserialize)]
pub struct DocChange {
    pub entry: String,
    pub text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MdzSaveResult {
    pub workspace: Workspace,
}

// ---------- Helpers ----------

fn kind_of(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if is_markdown(path) {
        return "markdown";
    }
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "bmp" | "ico" => "image",
        "css" => "style",
        "woff" | "woff2" | "ttf" | "otf" => "font",
        "json" | "yaml" | "yml" | "csv" | "txt" | "toml" | "xml" => "data",
        _ => "other",
    }
}

fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "css" => "text/css; charset=utf-8",
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Percent-decode exactly once, as UTF-8. Returns None on malformed escapes / invalid UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hi = hex_val(b[i + 1])?;
            let lo = hex_val(b[i + 2])?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn producer_value(existing: Option<&Manifest>) -> serde_json::Value {
    let mut obj = existing
        .and_then(|m| m.get("producer"))
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    // Merge instead of replacing: unknown sub-fields of `producer.application`
    // (e.g. `x-build`) must survive a round trip (MDZIP §6.3 / §14.1).
    let mut app = obj
        .get("application")
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    app.insert("name".into(), "Flowmd".into());
    app.insert("version".into(), env!("CARGO_PKG_VERSION").into());
    obj.insert("application".into(), serde_json::Value::Object(app));
    if !obj.contains_key("core") {
        let mut core = serde_json::Map::new();
        core.insert("name".into(), CORE_NAME.into());
        core.insert("version".into(), CORE_VERSION.into());
        core.insert("url".into(), CORE_URL.into());
        obj.insert("core".into(), serde_json::Value::Object(core));
    }
    serde_json::Value::Object(obj)
}

fn build_workspace(session: &MdzSession) -> Workspace {
    let archive = &session.archive;
    let entries: Vec<EntryDto> = archive
        .files()
        .map(|p| {
            let info = archive.entry_info(p);
            EntryDto {
                path: p.to_string(),
                size: info.as_ref().map(|i| i.size).unwrap_or(0),
                compressed_size: info.as_ref().map(|i| i.compressed_size).unwrap_or(0),
                method: info.as_ref().map(|i| i.compression_method).unwrap_or(0),
                kind: kind_of(p).to_string(),
                is_markdown: is_markdown(p),
            }
        })
        .collect();
    let documents: Vec<String> = archive.documents().into_iter().map(|s| s.to_string()).collect();
    let diagnostics: Vec<DiagnosticDto> = archive
        .validate()
        .into_iter()
        .map(|d| DiagnosticDto {
            level: d.level.to_string(),
            code: d.code.to_string(),
            message: d.message,
        })
        .collect();
    let (title, title_source) = match archive.title() {
        Some(t) if !t.is_empty() => (t.to_string(), "manifest".to_string()),
        _ => {
            let name = session
                .entry_point
                .rsplit('/')
                .next()
                .unwrap_or(&session.entry_point);
            let stem = name.rsplit_once('.').map(|(a, _)| a).unwrap_or(name);
            (stem.to_string(), "filename".to_string())
        }
    };
    Workspace {
        archive_id: String::new(),
        host_path: session.host_path.to_string_lossy().to_string(),
        title,
        title_source,
        mode: archive.mode().as_str().to_string(),
        entry_point: session.entry_point.clone(),
        spec_version: spec_version(archive.manifest()).map(|s| s.to_string()),
        entries,
        documents,
        diagnostics,
        conformance: session.conformance.clone(),
        recovery_note: session.recovery_note.clone(),
        archive_version: session.archive_version,
        read_only: session.read_only,
    }
}

#[allow(clippy::too_many_arguments)]
fn register_session(
    state: &MdzState,
    host_path: PathBuf,
    archive: MdzArchive,
    entry_point: String,
    conformance: String,
    recovery_note: Option<String>,
    read_only: bool,
) -> Workspace {
    let id = format!("a{}", state.next_id.fetch_add(1, Ordering::SeqCst) + 1);
    let session = MdzSession {
        host_path: host_path.clone(),
        archive,
        archive_version: 1,
        entry_point,
        conformance,
        recovery_note,
        read_only,
    };
    let mut ws = build_workspace(&session);
    ws.archive_id = id.clone();
    if let Ok(mut sessions) = state.sessions.lock() {
        // Keep existing sessions: a read-only linked session and a normal session may
        // legitimately coexist for the same archive path.
        sessions.insert(id, session);
    }
    ws
}

// ---------- Testable core operations (no Tauri state / disk side effects beyond the path argument) ----------

/// Outcome of opening an archive before a session is registered.
pub enum OpenArchive {
    Ready {
        archive: MdzArchive,
        entry_point: String,
        conformance: String,
        recovery_note: Option<String>,
    },
    NeedChoice {
        code: String,
        message: String,
        candidates: Vec<String>,
    },
}

/// Read + open + resolve the entry point of an archive on disk (pure with respect to app state).
pub fn open_archive_file(path: &Path, entry_override: Option<&str>) -> AppResult<OpenArchive> {
    let meta = fs::metadata(path).map_err(|e| AppError::new("ERR_READ", format!("无法读取归档：{e}")))?;
    if meta.len() > MAX_ARCHIVE_BYTES {
        return Err(AppError::new("ERR_ARCHIVE_TOO_LARGE", "归档超过 512MB 保护上限"));
    }
    let bytes = fs::read(path).map_err(|e| AppError::new("ERR_READ", format!("无法读取归档：{e}")))?;
    open_archive_bytes(bytes, entry_override)
}

/// Same as [`open_archive_file`], for archives already in memory (used by tests).
pub fn open_archive_bytes(bytes: Vec<u8>, entry_override: Option<&str>) -> AppResult<OpenArchive> {
    let archive = MdzArchive::open_with_limits(bytes, Limits::DEFAULT)?;
    let (entry_point, conformance, recovery_note) = match entry_override {
        Some(ep) => {
            let norm = mdzip_core::nfc(ep);
            let found = archive.documents().into_iter().find(|d| *d == norm.as_str()).map(|s| s.to_string());
            match found {
                Some(valid) => (
                    valid.clone(),
                    "recovered".to_string(),
                    Some(format!("入口点由用户显式选择为 {valid}（原归档无法自动确定入口点）。")),
                ),
                None => {
                    return Err(AppError::new(
                        "ERR_ENTRYPOINT_UNRESOLVED",
                        format!("归档中不存在该 Markdown 文档：{ep}"),
                    ))
                }
            }
        }
        None => match archive.entry_point() {
            Ok(ep) => (ep, "conforming".to_string(), None),
            Err(e) if e.code().as_str() == "ERR_ENTRYPOINT_UNRESOLVED" => {
                return Ok(OpenArchive::NeedChoice {
                    code: e.code().as_str().to_string(),
                    message: e.message().to_string(),
                    candidates: archive.documents().into_iter().map(|s| s.to_string()).collect(),
                });
            }
            Err(e) => return Err(AppError::from(e)),
        },
    };
    Ok(OpenArchive::Ready {
        archive,
        entry_point,
        conformance,
        recovery_note,
    })
}

/// Apply document changes + manifest maintenance to an archive and return the re-opened,
/// self-checked result. Does not write to disk.
pub fn apply_update(
    archive: &MdzArchive,
    docs: &[(String, String)],
    title: Option<&str>,
    entry_point: Option<&str>,
    conformance: &str,
    session_entry_point: &str,
) -> AppResult<MdzArchive> {
    let mut update = Update::new();
    for (entry, text) in docs {
        update = update.write(entry.clone(), text.as_bytes());
    }
    if let Some(t) = title.filter(|t| !t.trim().is_empty()) {
        update = update.set("title", t.trim().to_string());
    }
    // A recovered session persists the entry point the user explicitly chose,
    // which repairs the archive's manifest on save.
    let effective_entry_point = match (entry_point, conformance) {
        (Some(ep), _) => Some(ep.to_string()),
        (None, "recovered") => Some(session_entry_point.to_string()),
        _ => None,
    };
    if let Some(ep) = effective_entry_point.as_ref() {
        update = update.entry_point(ep.clone());
    }
    update = update.set("producer", producer_value(archive.manifest()));

    let new_bytes = archive.update(&update)?;

    // Self-check before touching the disk: reopen + entry point must resolve.
    let reopened = MdzArchive::open_with_limits(new_bytes, Limits::DEFAULT)
        .map_err(|e| AppError::new("ERR_SAVE_SELFCHECK", format!("保存前自检失败：{} ({})", e.message(), e.code().as_str())))?;
    if let Err(e) = reopened.entry_point() {
        return Err(AppError::new(
            "ERR_SAVE_SELFCHECK",
            format!("保存前自检失败：{} ({})", e.message(), e.code().as_str()),
        ));
    }
    Ok(reopened)
}

/// Package a Markdown file on disk (plus the local images it references) into a new
/// document-mode archive at `dest_path`. Writes the archive to disk and returns it re-opened.
pub fn pack_markdown_file(md_path: &Path, dest_path: &Path, title: Option<&str>) -> AppResult<MdzArchive> {
    let root = md_path.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let bytes = fs::read(md_path).map_err(|e| AppError::new("ERR_READ", format!("无法读取 Markdown：{e}")))?;
    let (md_text, _, _) = crate::fs_ops::decode_text(&bytes);
    let entry_name = md_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .ok_or_else(|| AppError::new("ERR_READ", "无效的文件名"))?;

    let mut files: Vec<(String, Vec<u8>)> = vec![(entry_name.clone(), md_text.clone().into_bytes())];
    let mut seen: Vec<String> = vec![mdzip_core::nfc(&entry_name)];
    for raw in collect_refs(&md_text) {
        let lower = raw.to_ascii_lowercase();
        if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("data:")
            || lower.starts_with('#')
            || lower.starts_with("mailto:")
        {
            continue;
        }
        let Some(rel) = clean_dest(&raw).and_then(|d| safe_relative(&d)) else {
            continue;
        };
        let rel_nfc = mdzip_core::nfc(&rel);
        if seen.iter().any(|s| s == &rel_nfc) {
            continue;
        }
        let abs = root.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
        match fs::metadata(&abs) {
            Ok(m) if m.is_file() && m.len() <= 64 * 1024 * 1024 => {
                if let Ok(content) = fs::read(&abs) {
                    seen.push(rel_nfc);
                    files.push((rel, content));
                }
            }
            _ => {}
        }
    }

    let mut opts = CreateOptions::new()
        .mode(Mode::Document)
        .entry_point(entry_name.clone())
        .application(Application::new("Flowmd", env!("CARGO_PKG_VERSION")));
    if let Some(t) = title.filter(|t| !t.trim().is_empty()) {
        opts = opts.title(t);
    }
    let data = mdzip_core::create(files, &opts)?;
    atomic_write(dest_path, &data).map_err(|e| AppError::new("ERR_SAVE_IO", format!("写入归档失败：{e}")))?;
    let archive = MdzArchive::open_with_limits(data, Limits::DEFAULT)?;
    Ok(archive)
}

// ---------- Archive editing (create / delete / rename / entry point / add files / new project) ----------
//
// The pure functions below take an opened archive and return a re-opened, self-checked
// archive; the commands wrap them with session bookkeeping and an atomic write to disk.

/// Upper bound for a single file added to an archive from disk.
pub const MAX_ADD_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// Reopen updated bytes and require the entry point to resolve (same self-check as saving).
fn reopen_checked(bytes: Vec<u8>, what: &str) -> AppResult<MdzArchive> {
    let reopened = MdzArchive::open_with_limits(bytes, Limits::DEFAULT)
        .map_err(|e| AppError::new("ERR_SAVE_SELFCHECK", format!("{what}失败：{} ({})", e.message(), e.code().as_str())))?;
    if let Err(e) = reopened.entry_point() {
        return Err(AppError::new(
            "ERR_SAVE_SELFCHECK",
            format!("{what}失败：{} ({})", e.message(), e.code().as_str()),
        ));
    }
    Ok(reopened)
}

/// Validate and NFC-normalize a user-supplied entry path for a new document / added file.
/// Rejects empty paths, OS separators, absolute paths, `..`, invalid segments and `manifest.json`.
pub fn normalize_new_entry(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::new("ERR_PATH_INVALID", "路径不能为空"));
    }
    if trimmed.contains('\\') {
        return Err(AppError::new("ERR_PATH_INVALID", "归档内的路径用 / 分隔，不能包含 \\"));
    }
    if trimmed.starts_with('/') {
        return Err(AppError::new("ERR_PATH_INVALID", "路径不能以 / 开头"));
    }
    if trimmed.ends_with('/') {
        return Err(AppError::new("ERR_PATH_INVALID", "路径不能以 / 结尾（最后一段应是文件名）"));
    }
    let norm = mdzip_core::nfc(trimmed);
    if norm.eq_ignore_ascii_case("manifest.json") {
        return Err(AppError::new(
            "ERR_PATH_INVALID",
            "manifest.json 是归档清单，由 MDZip 自动维护，不能手动新建或删除",
        ));
    }
    if let Err(e) = mdzip_core::validate_path(&norm) {
        return Err(AppError::new("ERR_PATH_INVALID", format!("路径不合法：{}", e.message())));
    }
    Ok(norm)
}

/// Create a new Markdown document inside the archive (LF-normalized by the core).
pub fn create_document(archive: &MdzArchive, raw_entry: &str, text: &str) -> AppResult<MdzArchive> {
    let entry = normalize_new_entry(raw_entry)?;
    if !is_markdown(&entry) {
        return Err(AppError::new("ERR_PATH_INVALID", "只能新建 Markdown 文档（.md / .markdown）"));
    }
    if archive.find(&entry).is_some() || archive.find_directory(&entry).is_some() {
        return Err(AppError::new("ERR_PATH_EXISTS", format!("归档中已存在同名条目：{entry}")));
    }
    let update = Update::new()
        .write(entry.clone(), text.as_bytes())
        .set("producer", producer_value(archive.manifest()));
    let bytes = archive.update(&update)?;
    reopen_checked(bytes, "新建文档")
}

/// Delete a document or resource entry. The entry point document and the manifest are protected.
pub fn delete_entry(archive: &MdzArchive, raw_entry: &str, entry_point: &str) -> AppResult<MdzArchive> {
    let entry = normalize_new_entry(raw_entry)?;
    let stored = archive
        .find(&entry)
        .ok_or_else(|| AppError::new("ERR_NOT_FOUND", format!("归档中没有该条目：{entry}")))?
        .to_string();
    if entry.eq_ignore_ascii_case("manifest.json") {
        return Err(AppError::new(
            "ERR_PATH_INVALID",
            "manifest.json 是归档清单，由 MDZip 自动维护，不能手动新建或删除",
        ));
    }
    if mdzip_core::nfc(&stored) == mdzip_core::nfc(entry_point) {
        return Err(AppError::new(
            "ERR_ENTRYPOINT_REQUIRED",
            format!("「{stored}」是当前入口文档，不能删除；请先把其它文档设为入口文档"),
        ));
    }
    let update = Update::new()
        .remove(stored.clone())
        .set("producer", producer_value(archive.manifest()));
    let bytes = archive.update(&update)?;
    reopen_checked(bytes, "删除条目")
}

/// Rename or move a document / resource inside the archive (new directory prefixes are implicit).
/// The entry point follows its document when moved; `manifest.json` cannot be renamed and a
/// Markdown document can only be renamed to another Markdown name (and a resource stays a resource).
pub fn rename_entry(archive: &MdzArchive, raw_from: &str, raw_to: &str) -> AppResult<MdzArchive> {
    let from = normalize_new_entry(raw_from)?;
    let to = normalize_new_entry(raw_to)?;
    let stored = archive
        .find(&from)
        .ok_or_else(|| AppError::new("ERR_NOT_FOUND", format!("归档中没有该条目：{from}")))?
        .to_string();
    if stored.eq_ignore_ascii_case("manifest.json") {
        return Err(AppError::new(
            "ERR_PATH_INVALID",
            "manifest.json 是归档清单，由 MDZip 自动维护，不能重命名",
        ));
    }
    if mdzip_core::nfc(&stored) == to {
        return Err(AppError::new("ERR_PATH_INVALID", format!("新路径与原路径相同：{to}")));
    }
    let was_md = is_markdown(&stored);
    let to_is_md = is_markdown(&to);
    if was_md && !to_is_md {
        return Err(AppError::new(
            "ERR_PATH_INVALID",
            "Markdown 文档重命名后仍需使用 .md / .markdown 扩展名",
        ));
    }
    if !was_md && to_is_md {
        return Err(AppError::new(
            "ERR_PATH_INVALID",
            "资源条目不能改成 Markdown 扩展名（.md / .markdown）",
        ));
    }
    if archive.find(&to).is_some() || archive.find_directory(&to).is_some() {
        return Err(AppError::new("ERR_PATH_EXISTS", format!("归档中已存在同名条目：{to}")));
    }
    // The target's parent directories must not collide with an existing file entry.
    let mut prefix = String::new();
    let segs: Vec<&str> = to.split('/').collect();
    for seg in &segs[..segs.len() - 1] {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(seg);
        if archive.find(&prefix).is_some() {
            return Err(AppError::new(
                "ERR_PATH_EXISTS",
                format!("归档中已有同名文件「{prefix}」，不能用作目录"),
            ));
        }
    }
    let data = archive
        .read_bytes(&stored)
        .map_err(|e| AppError::new("ERR_READ", format!("无法读取条目 {stored}：{}", e.message())))?;
    let mut update = Update::new()
        .write(to.clone(), data.as_slice())
        .remove(stored.clone())
        .set("producer", producer_value(archive.manifest()));
    if let Ok(ep) = archive.entry_point() {
        if mdzip_core::nfc(&ep) == mdzip_core::nfc(&stored) {
            update = update.entry_point(to.clone());
        }
    }
    let bytes = archive.update(&update)?;
    let reopened = reopen_checked(bytes, "重命名条目")?;
    if was_md && !reopened.documents().iter().any(|d| *d == to.as_str()) {
        return Err(AppError::new(
            "ERR_SAVE_SELFCHECK",
            format!("重命名条目失败：重开后找不到 Markdown 文档 {to}"),
        ));
    }
    Ok(reopened)
}

/// Change the archive's entry point to another existing Markdown document.
pub fn set_entry_point(archive: &MdzArchive, raw_entry: &str) -> AppResult<MdzArchive> {
    let entry = normalize_new_entry(raw_entry)?;
    if !archive.documents().iter().any(|d| *d == entry.as_str()) {
        return Err(AppError::new("ERR_ENTRYPOINT_MISSING", format!("归档中没有该 Markdown 文档：{entry}")));
    }
    let update = Update::new()
        .entry_point(entry.clone())
        .set("producer", producer_value(archive.manifest()));
    let bytes = archive.update(&update)?;
    let reopened = reopen_checked(bytes, "设置入口文档")?;
    let actual = reopened.entry_point()?;
    if actual != entry {
        return Err(AppError::new(
            "ERR_SAVE_SELFCHECK",
            format!("设置入口文档失败：解析结果为 {actual}，预期 {entry}"),
        ));
    }
    Ok(reopened)
}

/// Add binary files (images, styles, data…) to the archive. Every entry must be new.
pub fn add_binary_files(archive: &MdzArchive, files: &[(String, Vec<u8>)]) -> AppResult<MdzArchive> {
    if files.is_empty() {
        return Err(AppError::new("ERR_PATH_INVALID", "没有要添加的文件"));
    }
    let mut update = Update::new();
    let mut seen: Vec<String> = Vec::new();
    for (raw_entry, data) in files {
        let entry = normalize_new_entry(raw_entry)?;
        if archive.find(&entry).is_some() || archive.find_directory(&entry).is_some() {
            return Err(AppError::new("ERR_PATH_EXISTS", format!("归档中已存在同名条目：{entry}")));
        }
        if seen.iter().any(|s| s == &entry) {
            return Err(AppError::new("ERR_PATH_EXISTS", format!("有两个待添加文件使用了同一个路径：{entry}")));
        }
        if data.len() as u64 > MAX_ADD_FILE_BYTES {
            return Err(AppError::new("ERR_TOO_LARGE", format!("文件超过 64MB 上限：{entry}")));
        }
        seen.push(entry.clone());
        update = update.write(entry, data.as_slice());
    }
    update = update.set("producer", producer_value(archive.manifest()));
    let bytes = archive.update(&update)?;
    reopen_checked(bytes, "添加文件")
}

fn project_welcome_text(title: &str) -> String {
    format!(
        "# {title}\n\n这是新建的 project 模式归档：左侧「文件」页签顶部可以**新建文档**，文档行悬停可**重命名 / 移动**、**设为入口**或**删除**；「资源」页签可以**添加图片等文件**并指定归档内的子目录。\n\n## 下一步\n\n- 点击「文件」页签顶部的「新建文档」添加更多 Markdown，再用相对路径互相链接\n- 悬停文档行，用铅笔按钮**重命名或移动到别的目录**；用星标按钮把另一篇文档设为入口\n- 入口文档（★）不能删除；要删除旧入口，先把另一篇文档设为入口\n"
    )
}

/// Build the bytes of a brand-new project-mode archive containing a single `index.md`.
pub fn create_project_bytes(title: &str, app_version: &str) -> AppResult<Vec<u8>> {
    let title = title.trim();
    let heading = if title.is_empty() { "未命名归档" } else { title };
    let files = vec![("index.md".to_string(), project_welcome_text(heading).into_bytes())];
    let mut opts = CreateOptions::new()
        .mode(Mode::Project)
        .entry_point("index.md")
        .application(Application::new("Flowmd", app_version));
    if !title.is_empty() {
        opts = opts.title(title);
    }
    let data = mdzip_core::create(files, &opts)?;
    reopen_checked(data.clone(), "新建归档")?;
    Ok(data)
}

/// Shared tail of every archive mutation command: atomic write, refresh session state, return workspace.
fn commit_mutation(session: &mut MdzSession, archive_id: &str, reopened: MdzArchive) -> AppResult<Workspace> {
    if session.read_only {
        return Err(AppError::new(
            "ERR_READONLY",
            "这是通过外链以只读方式打开的归档，不能修改",
        ));
    }
    atomic_write(&session.host_path, reopened.as_bytes())
        .map_err(|e| AppError::new("ERR_SAVE_IO", format!("写入归档失败：{e}")))?;
    session.archive = reopened;
    session.archive_version += 1;
    session.conformance = "conforming".to_string();
    session.recovery_note = None;
    if let Ok(ep) = session.archive.entry_point() {
        session.entry_point = ep;
    }
    let mut ws = build_workspace(session);
    ws.archive_id = archive_id.to_string();
    Ok(ws)
}

// ---------- Commands ----------

#[tauri::command]
pub fn mdz_open(
    path: String,
    entry_override: Option<String>,
    state: tauri::State<'_, MdzState>,
) -> AppResult<MdzOpenOutcome> {
    let p = PathBuf::from(&path);
    match open_archive_file(&p, entry_override.as_deref())? {
        OpenArchive::Ready {
            archive,
            entry_point,
            conformance,
            recovery_note,
        } => {
            let ws = register_session(&state, p, archive, entry_point, conformance, recovery_note, false);
            Ok(MdzOpenOutcome::Ok { workspace: ws })
        }
        OpenArchive::NeedChoice {
            code,
            message,
            candidates,
        } => Ok(MdzOpenOutcome::NeedChoice {
            path,
            code,
            message,
            candidates,
        }),
    }
}

#[tauri::command]
pub fn mdz_read_text(archive_id: String, entry: String, state: tauri::State<'_, MdzState>) -> AppResult<String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    let stored = session
        .archive
        .find(&entry)
        .ok_or_else(|| AppError::new("ERR_NOT_FOUND", format!("归档中没有该条目：{entry}")))?;
    let bytes = session.archive.read_bytes(stored)?;
    let (text, _, _) = crate::fs_ops::decode_text(&bytes);
    Ok(crate::fs_ops::normalize_newlines(&text))
}

/// Read an archive entry (image / resource) as base64 for self-contained HTML export.
#[tauri::command]
pub fn mdz_read_base64(
    archive_id: String,
    entry: String,
    state: tauri::State<'_, MdzState>,
) -> AppResult<crate::export_ops::Base64Asset> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    let stored = session
        .archive
        .find(&entry)
        .ok_or_else(|| AppError::new("ERR_NOT_FOUND", format!("归档中没有该条目：{entry}")))?;
    let bytes = session.archive.read_bytes(stored)?;
    let size = bytes.len() as u64;
    Ok(crate::export_ops::Base64Asset {
        mime: crate::export_ops::mime_for_asset(&entry).to_string(),
        base64: crate::export_ops::encode_base64(&bytes),
        size,
    })
}

#[tauri::command]
pub fn mdz_save(
    archive_id: String,
    docs: Vec<DocChange>,
    title: Option<String>,
    entry_point: Option<String>,
    state: tauri::State<'_, MdzState>,
) -> AppResult<MdzSaveResult> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    if session.read_only {
        return Err(AppError::new(
            "ERR_READONLY",
            "这是通过外链以只读方式打开的归档，不能保存修改",
        ));
    }

    let pairs: Vec<(String, String)> = docs.into_iter().map(|d| (d.entry, d.text)).collect();
    let reopened = apply_update(
        &session.archive,
        &pairs,
        title.as_deref(),
        entry_point.as_deref(),
        &session.conformance,
        &session.entry_point,
    )?;

    atomic_write(&session.host_path, reopened.as_bytes())
        .map_err(|e| AppError::new("ERR_SAVE_IO", format!("写入归档失败：{e}")))?;

    session.archive = reopened;
    session.archive_version += 1;
    session.conformance = "conforming".to_string();
    session.recovery_note = None;
    if let Ok(ep) = session.archive.entry_point() {
        session.entry_point = ep;
    }
    let mut ws = build_workspace(session);
    ws.archive_id = archive_id.clone();
    Ok(MdzSaveResult { workspace: ws })
}

/// Save a copy of an open archive under a new host path and retarget the session to it.
#[tauri::command]
pub fn mdz_save_as(archive_id: String, dest_path: String, state: tauri::State<'_, MdzState>) -> AppResult<Workspace> {
    let dest = PathBuf::from(&dest_path);
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    if session.read_only {
        return Err(AppError::new(
            "ERR_READONLY",
            "这是通过外链以只读方式打开的归档，不能另存或修改",
        ));
    }
    if dest == session.host_path {
        return Err(AppError::new(
            "ERR_SAVE_AS_SAME",
            "另存为的路径与原归档相同，请换一个文件名或目录",
        ));
    }
    atomic_write(&dest, session.archive.as_bytes()).map_err(|e| AppError::new("ERR_SAVE_IO", format!("写入归档失败：{e}")))?;
    session.host_path = dest;
    session.archive_version += 1;
    let mut ws = build_workspace(session);
    ws.archive_id = archive_id;
    Ok(ws)
}

/// Copy one entry (resource or document) out of an open archive to a path on disk.
/// Returns the number of bytes written.
#[tauri::command]
pub fn mdz_export_entry(
    archive_id: String,
    entry: String,
    dest_path: String,
    state: tauri::State<'_, MdzState>,
) -> AppResult<u64> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    let stored = session
        .archive
        .find(&entry)
        .ok_or_else(|| AppError::new("ERR_NOT_FOUND", format!("归档中没有该条目：{entry}")))?;
    let bytes = session.archive.read_bytes(stored)?;
    let len = bytes.len() as u64;
    fs::write(&dest_path, &bytes).map_err(|e| AppError::new("ERR_WRITE", format!("写入文件失败：{e}")))?;
    Ok(len)
}

#[tauri::command]
pub fn mdz_close(archive_id: String, state: tauri::State<'_, MdzState>) -> AppResult<()> {
    if let Ok(mut sessions) = state.sessions.lock() {
        sessions.remove(&archive_id);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddFileSpec {
    /// Path of the source file on the host disk.
    pub source_path: String,
    /// Destination path inside the archive.
    pub entry: String,
}

#[tauri::command]
pub fn mdz_create_doc(
    archive_id: String,
    entry: String,
    text: String,
    state: tauri::State<'_, MdzState>,
) -> AppResult<Workspace> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    let reopened = create_document(&session.archive, &entry, &text)?;
    commit_mutation(session, &archive_id, reopened)
}

#[tauri::command]
pub fn mdz_delete_entry(archive_id: String, entry: String, state: tauri::State<'_, MdzState>) -> AppResult<Workspace> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    let entry_point = session.entry_point.clone();
    let reopened = delete_entry(&session.archive, &entry, &entry_point)?;
    commit_mutation(session, &archive_id, reopened)
}

/// Rename or move a document / resource inside the archive (the entry point follows its document).
#[tauri::command]
pub fn mdz_rename_entry(
    archive_id: String,
    from_entry: String,
    to_entry: String,
    state: tauri::State<'_, MdzState>,
) -> AppResult<Workspace> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    let reopened = rename_entry(&session.archive, &from_entry, &to_entry)?;
    commit_mutation(session, &archive_id, reopened)
}

#[tauri::command]
pub fn mdz_set_entry_point(archive_id: String, entry: String, state: tauri::State<'_, MdzState>) -> AppResult<Workspace> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    let reopened = set_entry_point(&session.archive, &entry)?;
    commit_mutation(session, &archive_id, reopened)
}

#[tauri::command]
pub fn mdz_add_files(archive_id: String, files: Vec<AddFileSpec>, state: tauri::State<'_, MdzState>) -> AppResult<Workspace> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    if files.is_empty() {
        return Err(AppError::new("ERR_PATH_INVALID", "没有要添加的文件"));
    }
    let mut loaded: Vec<(String, Vec<u8>)> = Vec::with_capacity(files.len());
    for f in &files {
        let meta = fs::metadata(&f.source_path)
            .map_err(|e| AppError::new("ERR_READ", format!("无法读取文件 {}：{e}", f.source_path)))?;
        if !meta.is_file() {
            return Err(AppError::new("ERR_READ", format!("不是文件：{}", f.source_path)));
        }
        if meta.len() > MAX_ADD_FILE_BYTES {
            return Err(AppError::new("ERR_TOO_LARGE", format!("文件超过 64MB 上限：{}", f.source_path)));
        }
        let data = fs::read(&f.source_path)
            .map_err(|e| AppError::new("ERR_READ", format!("无法读取文件 {}：{e}", f.source_path)))?;
        loaded.push((f.entry.clone(), data));
    }
    let reopened = add_binary_files(&session.archive, &loaded)?;
    commit_mutation(session, &archive_id, reopened)
}

/// Add one clipboard image (base64) to an open archive as a new resource entry.
#[tauri::command]
pub fn mdz_add_binary(
    archive_id: String,
    entry: String,
    base64: String,
    state: tauri::State<'_, MdzState>,
) -> AppResult<Workspace> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "归档会话锁不可用"))?;
    let session = sessions
        .get_mut(&archive_id)
        .ok_or_else(|| AppError::new("ERR_SESSION", "归档会话不存在，请重新打开文件"))?;
    if session.read_only {
        return Err(AppError::new(
            "ERR_READONLY",
            "这是通过外链以只读方式打开的归档，不能粘贴或添加图片",
        ));
    }
    let bytes = crate::asset_ops::decode_base64(&base64)?;
    let reopened = add_binary_files(&session.archive, &[(entry, bytes)])?;
    commit_mutation(session, &archive_id, reopened)
}

/// Create a brand-new project-mode `.mdz` archive at `dest_path` and open a session for it.
#[tauri::command]
pub fn mdz_new_project(dest_path: String, title: Option<String>, state: tauri::State<'_, MdzState>) -> AppResult<Workspace> {
    let dest = PathBuf::from(&dest_path);
    let data = create_project_bytes(title.as_deref().unwrap_or(""), env!("CARGO_PKG_VERSION"))?;
    atomic_write(&dest, &data).map_err(|e| AppError::new("ERR_SAVE_IO", format!("写入归档失败：{e}")))?;
    match open_archive_file(&dest, None)? {
        OpenArchive::Ready {
            archive,
            entry_point,
            conformance,
            recovery_note,
        } => Ok(register_session(&state, dest, archive, entry_point, conformance, recovery_note, false)),
        OpenArchive::NeedChoice { .. } => Err(AppError::new("ERR_SAVE_SELFCHECK", "新建归档后无法确定入口文档")),
    }
}

/// Open an archive referenced by an external link in a strictly read-only session (M4.3).
#[tauri::command]
pub fn mdz_open_linked(
    path: String,
    entry: Option<String>,
    state: tauri::State<'_, MdzState>,
) -> AppResult<Workspace> {
    let p = PathBuf::from(&path);
    match open_archive_file(&p, entry.as_deref())? {
        OpenArchive::Ready {
            archive,
            entry_point,
            conformance,
            recovery_note,
        } => Ok(register_session(
            &state,
            p,
            archive,
            entry_point,
            conformance,
            recovery_note,
            true,
        )),
        OpenArchive::NeedChoice { code, message, .. } => Err(AppError::new(&code, message)),
    }
}

// ---------- Pack a Markdown file into a new .mdz ----------

fn clean_dest(dest: &str) -> Option<String> {
    let without_frag = dest.split('#').next().unwrap_or(dest);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    percent_decode(without_query.trim())
}

fn collect_refs(md: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let bytes = md.as_bytes();
    let mut i = 0usize;
    while i + 1 < bytes.len() {
        if bytes[i] == b'!' && bytes[i + 1] == b'[' {
            if let Some(rel) = md[i + 2..].find("](") {
                let dest_start = i + 2 + rel + 2;
                if let Some(end) = md[dest_start..].find(')') {
                    let inner = md[dest_start..dest_start + end].trim();
                    let d = if let Some(stripped) = inner.strip_prefix('<') {
                        stripped.split('>').next().unwrap_or("").to_string()
                    } else {
                        inner.split_whitespace().next().unwrap_or("").to_string()
                    };
                    if !d.is_empty() {
                        out.push(d);
                    }
                    i = dest_start + end + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    let lower = md.to_ascii_lowercase();
    let mut idx = 0usize;
    while let Some(pos) = lower[idx..].find("<img") {
        let start = idx + pos;
        if let Some(end_rel) = md[start..].find('>') {
            let tag = &md[start..start + end_rel];
            let tag_lower = &lower[start..start + end_rel];
            if let Some(src_pos) = tag_lower.find("src=") {
                let after = &tag[src_pos + 4..];
                let quote = after.chars().next().unwrap_or('"');
                if quote == '"' || quote == '\'' {
                    if let Some(q_end) = after[1..].find(quote) {
                        out.push(after[1..1 + q_end].to_string());
                    }
                }
            }
            idx = start + end_rel + 1;
        } else {
            break;
        }
    }
    out
}

fn safe_relative(dest: &str) -> Option<String> {
    if dest.is_empty()
        || dest.starts_with('/')
        || dest.starts_with('\\')
        || dest.contains(':')
        || dest.contains('\\')
    {
        return None;
    }
    let mut stack: Vec<&str> = Vec::new();
    for seg in dest.split('/') {
        match seg {
            "" | "." => continue,
            ".." => return None,
            s => stack.push(s),
        }
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

#[tauri::command]
pub fn mdz_pack_markdown(
    md_path: String,
    dest_path: String,
    title: Option<String>,
    state: tauri::State<'_, MdzState>,
) -> AppResult<Workspace> {
    let src = PathBuf::from(&md_path);
    let dest = PathBuf::from(&dest_path);
    let archive = pack_markdown_file(&src, &dest, title.as_deref())?;
    let ep = archive.entry_point()?;
    Ok(register_session(&state, dest, archive, ep, "conforming".to_string(), None, false))
}

// ---------- flowmd-asset:// protocol ----------

pub fn protocol_handler<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use tauri::Manager;

    fn text_response(status: u16, body: &'static str) -> tauri::http::Response<Vec<u8>> {
        tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", "text/plain; charset=utf-8")
            .body(body.as_bytes().to_vec())
            .unwrap()
    }

    let uri = request.uri();
    let raw_path = uri.path().trim_start_matches('/');
    let Some((archive_id_raw, rest)) = raw_path.split_once('/') else {
        return text_response(404, "Not Found");
    };
    let archive_id = match percent_decode(archive_id_raw) {
        Some(s) => s,
        None => return text_response(400, "Bad Request"),
    };
    let mut segs: Vec<String> = Vec::new();
    for seg in rest.split('/') {
        if seg.is_empty() {
            continue;
        }
        match percent_decode(seg) {
            Some(s) if !s.contains('/') && !s.contains('\\') => segs.push(s),
            _ => return text_response(400, "Bad Request"),
        }
    }
    let entry = segs.join("/");
    if entry.is_empty() {
        return text_response(404, "Not Found");
    }

    let state = app.state::<MdzState>();
    let Ok(sessions) = state.sessions.lock() else {
        return text_response(500, "Internal Error");
    };
    let Some(session) = sessions.get(&archive_id) else {
        return text_response(404, "Not Found");
    };
    let Some(stored) = session.archive.find(&entry) else {
        return text_response(404, "Not Found");
    };
    match session.archive.read_bytes(stored) {
        Ok(bytes) => tauri::http::Response::builder()
            .status(200)
            .header("Content-Type", mime_for(stored))
            .header("X-Content-Type-Options", "nosniff")
            .header("Cache-Control", "no-store")
            .header("Content-Security-Policy", "default-src 'none'; sandbox")
            .body(bytes)
            .unwrap(),
        Err(_) => text_response(404, "Not Found"),
    }
}

// ---------- Startup file (file association / CLI argument) ----------

pub struct StartupFile(pub Mutex<Vec<String>>);

#[tauri::command]
pub fn startup_file(state: tauri::State<'_, StartupFile>) -> Option<String> {
    state.0.lock().ok().and_then(|g| g.first().cloned())
}

#[tauri::command]
pub fn startup_files(state: tauri::State<'_, StartupFile>) -> Vec<String> {
    state.0.lock().map(|g| g.clone()).unwrap_or_default()
}

pub fn detect_startup_files() -> Vec<String> {
    crate::shell_ops::detect_startup_files()
}

#[allow(dead_code)]
pub fn detect_startup_file() -> Option<String> {
    detect_startup_files().into_iter().next()
}
