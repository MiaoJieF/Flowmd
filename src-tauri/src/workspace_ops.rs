use crate::error::{AppError, AppResult};
use mdzip_core::{
    resolve_link, FilesystemHost, HostOptions, LinkSource, LinkTarget, LinkUse, UnresolvedReason,
};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

// ---------------------------------------------------------------------------
// Folder workspace listing (M4.2)
// ---------------------------------------------------------------------------

const MAX_WORKSPACE_ENTRIES: usize = 20_000;
const MAX_WORKSPACE_DEPTH: usize = 14;
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    ".git",
    ".svn",
    ".hg",
    ".obsidian",
    ".trash",
    "$RECYCLE.BIN",
    "System Volume Information",
];

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntry {
    pub path: String,
    pub rel: String,
    pub name: String,
    /// `dir` | `markdown` | `mdz`
    pub kind: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInfo {
    pub path: String,
    pub name: String,
    pub markdown_count: usize,
    pub mdz_count: usize,
    pub entries: Vec<WorkspaceEntry>,
}

fn slash_path(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

fn abs_slash(raw: &str) -> String {
    let p = Path::new(raw);
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
    };
    normalize_abs(&slash_path(&abs))
}

fn normalize_abs(s: &str) -> String {
    let s = s.replace('\\', "/");
    let s = s.strip_prefix("//?/").map(|x| x.to_string()).unwrap_or(s);
    if s.len() > 1 && s.ends_with('/') && !(s.len() == 3 && s.as_bytes()[1] == b':') {
        s.trim_end_matches('/').to_string()
    } else {
        s
    }
}

fn should_skip_dir(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    SKIP_DIRS.iter().any(|s| s.eq_ignore_ascii_case(name))
}

fn file_kind(name: &str) -> Option<&'static str> {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".markdown") {
        Some("markdown")
    } else if lower.ends_with(".mdz") {
        Some("mdz")
    } else {
        None
    }
}

struct Counts {
    markdown: usize,
    mdz: usize,
    total: usize,
}

/// Recursively collect directories that contain Markdown / MDZ files, then those files.
/// Returns true when anything was collected (used to prune empty folders).
fn collect_dir(
    dir: &Path,
    rel_prefix: &str,
    depth: usize,
    counts: &mut Counts,
    out: &mut Vec<WorkspaceEntry>,
) -> bool {
    if depth > MAX_WORKSPACE_DEPTH || counts.total >= MAX_WORKSPACE_ENTRIES {
        return false;
    }
    let Ok(read) = fs::read_dir(dir) else {
        return false;
    };
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            if !should_skip_dir(&name) {
                dirs.push((name, entry.path()));
            }
        } else if ft.is_file() && file_kind(&name).is_some() {
            files.push((name, entry.path()));
        }
    }
    dirs.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()).then(a.0.cmp(&b.0)));
    files.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()).then(a.0.cmp(&b.0)));

    let mut any = false;
    for (name, path) in dirs {
        if counts.total >= MAX_WORKSPACE_ENTRIES {
            break;
        }
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        let mut child = Vec::new();
        if collect_dir(&path, &rel, depth + 1, counts, &mut child) {
            out.push(WorkspaceEntry {
                path: slash_path(&path),
                rel: rel.clone(),
                name: name.clone(),
                kind: "dir".to_string(),
            });
            out.extend(child);
            any = true;
        }
    }
    for (name, path) in files {
        if counts.total >= MAX_WORKSPACE_ENTRIES {
            break;
        }
        let Some(kind) = file_kind(&name) else { continue };
        if kind == "markdown" {
            counts.markdown += 1;
        } else {
            counts.mdz += 1;
        }
        counts.total += 1;
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        out.push(WorkspaceEntry {
            path: slash_path(&path),
            rel,
            name,
            kind: kind.to_string(),
        });
        any = true;
    }
    any
}

pub fn list_workspace_impl(folder: &str) -> AppResult<WorkspaceInfo> {
    let raw = folder.trim();
    if raw.is_empty() {
        return Err(AppError::new("ERR_PATH_INVALID", "没有指定文件夹"));
    }
    let dir = PathBuf::from(raw);
    let meta = fs::metadata(&dir)
        .map_err(|_| AppError::new("ERR_WORKSPACE_NOT_FOUND", format!("文件夹不存在或无法访问：{raw}")))?;
    if !meta.is_dir() {
        return Err(AppError::new("ERR_PATH_INVALID", "所选路径不是文件夹"));
    }
    let path = abs_slash(raw);
    let name = Path::new(&path)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.clone());
    let mut counts = Counts {
        markdown: 0,
        mdz: 0,
        total: 0,
    };
    let mut entries = Vec::new();
    collect_dir(&dir, "", 0, &mut counts, &mut entries);
    Ok(WorkspaceInfo {
        path,
        name,
        markdown_count: counts.markdown,
        mdz_count: counts.mdz,
        entries,
    })
}

#[tauri::command]
pub fn fs_list_workspace(folder: String) -> AppResult<WorkspaceInfo> {
    list_workspace_impl(&folder)
}

// ---------------------------------------------------------------------------
// External change watcher: metadata polling -> `fs:changed` Tauri event
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct WatchState {
    stop: Mutex<Option<Arc<AtomicBool>>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FsChangedPayload {
    pub files: Vec<String>,
    pub workspace_changed: bool,
}

fn stat_signature(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some((meta.len(), modified))
}

fn collect_tree_signature(dir: &Path, rel: &str, depth: usize, out: &mut BTreeSet<String>) {
    if depth > MAX_WORKSPACE_DEPTH || out.len() >= MAX_WORKSPACE_ENTRIES {
        return;
    }
    let Ok(read) = fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() {
            continue;
        }
        let child_rel = if rel.is_empty() {
            name.clone()
        } else {
            format!("{rel}/{name}")
        };
        if ft.is_dir() {
            if !should_skip_dir(&name) {
                collect_tree_signature(&entry.path(), &child_rel, depth + 1, out);
            }
        } else if ft.is_file() && file_kind(&name).is_some() {
            out.insert(child_rel);
        }
    }
}

fn tree_signature(dir: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    collect_tree_signature(dir, "", 0, &mut out);
    out
}

#[tauri::command]
pub fn fs_watch_set(
    app: AppHandle,
    files: Vec<String>,
    folder: Option<String>,
    state: tauri::State<'_, WatchState>,
) -> AppResult<()> {
    let mut guard = state
        .stop
        .lock()
        .map_err(|_| AppError::new("ERR_INTERNAL", "监听状态锁不可用"))?;
    if let Some(old) = guard.take() {
        old.store(true, Ordering::SeqCst);
    }
    let stop = Arc::new(AtomicBool::new(false));
    *guard = Some(stop.clone());
    drop(guard);

    let files: Vec<String> = {
        let mut seen = BTreeSet::new();
        files
            .into_iter()
            .filter(|f| !f.trim().is_empty() && seen.insert(f.clone()))
            .collect()
    };
    let folder_path = folder
        .filter(|f| !f.trim().is_empty())
        .map(PathBuf::from);

    let mut file_sigs: HashMap<String, Option<(u64, u64)>> = files
        .iter()
        .map(|f| (f.clone(), stat_signature(Path::new(f))))
        .collect();
    let mut tree_sig: Option<BTreeSet<String>> = folder_path.as_ref().map(|p| tree_signature(p));

    std::thread::spawn(move || loop {
        // ~700ms poll interval, waking up periodically so stop is responsive.
        for _ in 0..7 {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if stop.load(Ordering::SeqCst) {
            return;
        }
        let mut changed_files: Vec<String> = Vec::new();
        for f in &files {
            let sig = stat_signature(Path::new(f));
            let prev = file_sigs.get(f).cloned().flatten();
            if prev != sig {
                file_sigs.insert(f.clone(), sig);
                changed_files.push(f.clone());
            }
        }
        let mut workspace_changed = false;
        if let (Some(dir), Some(prev)) = (&folder_path, &mut tree_sig) {
            let cur = tree_signature(dir);
            if cur != *prev {
                *prev = cur;
                workspace_changed = true;
            }
        }
        if !changed_files.is_empty() || workspace_changed {
            let _ = app.emit(
                "fs:changed",
                FsChangedPayload {
                    files: changed_files,
                    workspace_changed,
                },
            );
        }
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// `.mdz` external / cross-archive link resolution (M4.3)
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedHostLink {
    /// `host` | `archive` | `confirm` | `url` | `internal` | `unresolved`
    pub kind: String,
    pub path: Option<String>,
    pub entry: Option<String>,
    pub fragment: Option<String>,
    pub trusted: bool,
    pub reason: Option<String>,
    pub message: Option<String>,
}

fn unresolved(reason: UnresolvedReason) -> ResolvedHostLink {
    let message = match reason {
        UnresolvedReason::NotFound => "目标文件或归档条目不存在",
        UnresolvedReason::Invalid => "链接不是合法的相对路径",
        UnresolvedReason::Unsupported => "当前不支持该类型的链接",
        UnresolvedReason::NoHostLocation => "归档没有本机位置，无法解析外链",
        UnresolvedReason::NestedArchive => "不支持链接到嵌套归档内部",
        UnresolvedReason::Denied => "目标在信任边界之外，需要确认后才能打开",
    };
    ResolvedHostLink {
        kind: "unresolved".to_string(),
        path: None,
        entry: None,
        fragment: None,
        trusted: false,
        reason: Some(reason.as_str().to_string()),
        message: Some(message.to_string()),
    }
}

fn split_root(abs: &str) -> (String, String) {
    let b = abs.as_bytes();
    if b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic() {
        let root = format!("{}/", &abs[..2]);
        let rel = abs.get(3..).unwrap_or("").trim_matches('/').to_string();
        return (root, rel);
    }
    if let Some(rest) = abs.strip_prefix("//") {
        let parts: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            let root = format!("//{}/{}/", parts[0], parts[1]);
            let rel = if parts.len() > 2 {
                parts[2..].join("/")
            } else {
                String::new()
            };
            return (root, rel);
        }
    }
    ("/".to_string(), abs.trim_start_matches('/').to_string())
}

fn join_root(root: &str, rel: &str) -> String {
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        root.to_string()
    } else {
        format!("{root}{rel}")
    }
}

fn parent_dir(abs: &str) -> String {
    let (root, rel) = split_root(abs);
    if rel.is_empty() {
        return root;
    }
    let mut parts: Vec<&str> = rel.split('/').collect();
    parts.pop();
    if parts.is_empty() {
        root
    } else {
        join_root(&root, &parts.join("/"))
    }
}

fn path_eq(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn is_within(target: &str, boundary: &str) -> bool {
    let t = normalize_abs(target).trim_end_matches('/').to_string();
    let b_raw = normalize_abs(boundary);
    let b = b_raw.trim_end_matches('/').to_string();
    if path_eq(&t, &b) {
        return true;
    }
    let prefix = if b.is_empty() {
        "/".to_string()
    } else {
        format!("{b}/")
    };
    if cfg!(windows) {
        t.to_lowercase().starts_with(&prefix.to_lowercase())
    } else {
        t.starts_with(&prefix)
    }
}

fn relative_to_root(abs: &str, host_root: &str) -> String {
    let abs_norm = normalize_abs(abs);
    let abs_slash = if abs_norm.ends_with('/') {
        abs_norm.clone()
    } else {
        format!("{abs_norm}/")
    };
    let root_slash = if host_root.ends_with('/') {
        host_root.to_string()
    } else {
        format!("{host_root}/")
    };
    if abs_slash.len() >= root_slash.len() {
        let prefix = &abs_slash[..root_slash.len()];
        if path_eq(prefix, &root_slash) {
            return abs_slash[root_slash.len()..].trim_matches('/').to_string();
        }
    }
    String::new()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn pct_decode(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = hex_val(bytes[i + 1])?;
            let lo = hex_val(bytes[i + 2])?;
            out.push(hi * 16 + lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Lexically compute the absolute host target of a link that leaves the archive.
/// No filesystem probe is performed, so it is safe to show in a confirmation dialog.
fn lexical_outside_target(archive_abs: &str, source_entry: &str, dest: &str, root: &str, archive_rel: &str) -> Option<String> {
    let raw = dest.trim();
    if raw.is_empty() {
        return None;
    }
    let dest_part = raw.split_once('#').map_or(raw, |(d, _)| d);
    let dest_part = dest_part.split_once('?').map_or(dest_part, |(d, _)| d);
    if dest_part.is_empty() || dest_part.starts_with('/') || dest_part.contains('\\') {
        return None;
    }
    let mut segs: Vec<String> = Vec::new();
    for seg in dest_part.split('/') {
        let dec = pct_decode(seg)?;
        if dec.chars().any(|c| c == '/' || c == '\\' || (c as u32) < 0x20 || c as u32 == 0x7f) {
            return None;
        }
        segs.push(dec);
    }
    let mut stack: Vec<String> = source_entry
        .split('/')
        .map(|s| s.to_string())
        .collect();
    stack.pop();
    let mut i = 0;
    let mut left = false;
    while i < segs.len() {
        let s = &segs[i];
        i += 1;
        match s.as_str() {
            "" | "." => {}
            ".." => {
                if stack.pop().is_none() {
                    left = true;
                    break;
                }
            }
            _ => stack.push(s.clone()),
        }
    }
    if !left {
        return None;
    }
    let _ = archive_abs;
    let mut host_stack: Vec<String> = archive_rel.split('/').map(|s| s.to_string()).collect();
    host_stack.pop();
    while i < segs.len() {
        let s = &segs[i];
        i += 1;
        match s.as_str() {
            "" | "." => {}
            ".." => {
                if host_stack.pop().is_none() {
                    return None;
                }
            }
            _ => host_stack.push(s.clone()),
        }
    }
    Some(join_root(root, &host_stack.join("/")))
}

fn resolve_host_link_inner(
    archive_path: &str,
    source_entry: &str,
    dest: &str,
    workspace_root: Option<&str>,
    confirmed_outside: bool,
) -> ResolvedHostLink {
    let archive_abs = abs_slash(archive_path);
    let (root, archive_rel) = split_root(&archive_abs);
    if archive_rel.is_empty() {
        return unresolved(UnresolvedReason::NoHostLocation);
    }
    let archive_dir = parent_dir(&archive_abs);
    let trust_abs = match workspace_root.filter(|w| !w.trim().is_empty()) {
        Some(ws) => {
            let ws_abs = abs_slash(ws);
            let (ws_root, _) = split_root(&ws_abs);
            if path_eq(&ws_root, &root) && is_within(&archive_abs, &ws_abs) {
                ws_abs
            } else {
                archive_dir.clone()
            }
        }
        None => archive_dir.clone(),
    };
    let trust_rel = relative_to_root(&trust_abs, &root);
    let trust_option = if confirmed_outside {
        Some(String::new()) // whole host root, only after explicit confirmation
    } else {
        Some(trust_rel)
    };
    let options = HostOptions {
        outside_links: true,
        links_into_archives: true,
        trust_root: trust_option,
        allowed_paths: Vec::new(),
        load_outside_resources: false,
    };
    let host = FilesystemHost::with_options(PathBuf::from(&root), options);
    let target = resolve_link(
        LinkSource::Archive {
            archive: &archive_rel,
            path: source_entry,
        },
        dest,
        &host,
        LinkUse::Navigate,
    );

    match target {
        LinkTarget::Host { path, fragment } => {
            let abs = normalize_abs(&join_root(&root, &path));
            let trusted = is_within(&abs, &trust_abs);
            ResolvedHostLink {
                kind: "host".to_string(),
                path: Some(abs),
                entry: None,
                fragment,
                trusted,
                reason: None,
                message: None,
            }
        }
        LinkTarget::Archive {
            archive,
            entry,
            fragment,
        } => {
            let abs = normalize_abs(&join_root(&root, &archive));
            let trusted = is_within(&abs, &trust_abs);
            ResolvedHostLink {
                kind: "archive".to_string(),
                path: Some(abs),
                entry: Some(entry),
                fragment,
                trusted,
                reason: None,
                message: None,
            }
        }
        LinkTarget::Internal { entry, fragment } => ResolvedHostLink {
            kind: "internal".to_string(),
            path: None,
            entry: Some(entry),
            fragment,
            trusted: true,
            reason: None,
            message: None,
        },
        LinkTarget::Url => ResolvedHostLink {
            kind: "url".to_string(),
            path: Some(dest.to_string()),
            entry: None,
            fragment: None,
            trusted: false,
            reason: None,
            message: None,
        },
        LinkTarget::Unresolved(UnresolvedReason::Denied) if !confirmed_outside => {
            let path = lexical_outside_target(&archive_abs, source_entry, dest, &root, &archive_rel);
            ResolvedHostLink {
                kind: "confirm".to_string(),
                path,
                entry: None,
                fragment: None,
                trusted: false,
                reason: Some(UnresolvedReason::Denied.as_str().to_string()),
                message: Some("目标位于信任边界之外，需要确认后才能只读打开".to_string()),
            }
        }
        LinkTarget::Unresolved(reason) => unresolved(reason),
    }
}

#[tauri::command]
pub fn mdz_resolve_host_link(
    archive_path: String,
    source_entry: String,
    dest: String,
    workspace_root: Option<String>,
    confirmed_outside: Option<bool>,
) -> ResolvedHostLink {
    resolve_host_link_inner(
        &archive_path,
        &source_entry,
        &dest,
        workspace_root.as_deref(),
        confirmed_outside.unwrap_or(false),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root(tag: &str) -> PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("flowmd-ws-{tag}-{}-{n}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn workspace_listing_contains_dirs_with_markdown_and_mdz() {
        let root = temp_root("list");
        fs::create_dir_all(root.join("docs/img")).unwrap();
        fs::create_dir_all(root.join("empty")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("docs/a.md"), "# a").unwrap();
        fs::write(root.join("docs/img/b.png"), [1u8, 2, 3]).unwrap();
        fs::write(root.join("notes.markdown"), "# n").unwrap();
        fs::write(root.join("proj.mdz"), [0u8; 4]).unwrap();
        fs::write(root.join("readme.txt"), "x").unwrap();
        fs::write(root.join("empty/x.txt"), "x").unwrap();
        fs::write(root.join(".git/x.md"), "# hidden").unwrap();

        let info = list_workspace_impl(&slash_path(&root)).unwrap();
        assert_eq!(info.markdown_count, 2);
        assert_eq!(info.mdz_count, 1);
        let rels: Vec<&str> = info.entries.iter().map(|e| e.rel.as_str()).collect();
        assert!(rels.contains(&"docs"));
        assert!(rels.contains(&"docs/a.md"));
        assert!(rels.contains(&"notes.markdown"));
        assert!(rels.contains(&"proj.mdz"));
        assert!(!rels.contains(&"docs/img"));
        assert!(!rels.contains(&"empty"));
        assert!(!rels.contains(&"readme.txt"));
        assert!(!rels.iter().any(|r| r.starts_with(".git")));
        assert_eq!(info.entries.iter().find(|e| e.rel == "docs").unwrap().kind, "dir");
        assert_eq!(
            info.entries.iter().find(|e| e.rel == "proj.mdz").unwrap().kind,
            "mdz"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tree_signature_tracks_markdown_structure_only() {
        let root = temp_root("tree");
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join("a.md"), "a").unwrap();
        fs::write(root.join("img.png"), [0u8]).unwrap();
        let mut set = tree_signature(&root);
        assert!(set.contains("a.md"));
        assert!(!set.contains("img.png"));
        fs::write(root.join("sub/b.mdz"), [0u8; 2]).unwrap();
        set = tree_signature(&root);
        assert!(set.contains("sub/b.mdz"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn host_link_inside_archive_directory_is_trusted() {
        let root = temp_root("links");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        fs::write(docs.join("neighbor.md"), "# n").unwrap();
        let archive = slash_path(&docs.join("proj.mdz"));
        let r = resolve_host_link_inner(&archive, "index.md", "../neighbor.md", None, false);
        assert_eq!(r.kind, "host");
        assert!(r.trusted);
        let p = r.path.unwrap().replace('\\', "/");
        assert!(p.ends_with("/docs/neighbor.md"), "{p}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn link_outside_trust_boundary_requires_confirmation_then_resolves() {
        let root = temp_root("trust");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        fs::write(root.join("shared.md"), "# shared").unwrap();
        let archive = slash_path(&docs.join("proj.mdz"));
        let root_str = slash_path(&root);
        let docs_str = slash_path(&docs);

        // Without a folder workspace, trust boundary is the archive's directory.
        let r = resolve_host_link_inner(&archive, "index.md", "../../shared.md", None, false);
        assert_eq!(r.kind, "confirm", "{r:?}");
        assert!(!r.trusted);
        let preview_path = r.path.clone().unwrap().replace('\\', "/");
        assert!(preview_path.ends_with("/shared.md"), "{preview_path}");
        assert_eq!(r.fragment, None);

        // After confirmation the real target resolves, and it is flagged as outside the boundary.
        let r2 = resolve_host_link_inner(&archive, "index.md", "../../shared.md", None, true);
        assert_eq!(r2.kind, "host");
        assert!(!r2.trusted);
        assert_eq!(r2.path.as_deref().map(|s| s.replace('\\', "/")), Some(preview_path.clone()));

        // With the folder workspace open, the same target is inside the trust boundary.
        let r3 = resolve_host_link_inner(&archive, "index.md", "../../shared.md", Some(&root_str), false);
        assert_eq!(r3.kind, "host", "{r3:?}");
        assert!(r3.trusted);

        // A folder workspace elsewhere on disk does not widen the boundary.
        let r4 = resolve_host_link_inner(&archive, "index.md", "../../shared.md", Some(&docs_str), false);
        assert_eq!(r4.kind, "confirm");

        // Missing target inside the boundary is unresolved/not-found.
        let r5 = resolve_host_link_inner(&archive, "index.md", "../missing.md", None, false);
        assert_eq!(r5.kind, "unresolved");
        assert_eq!(r5.reason.as_deref(), Some("not-found"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn percent_encoded_and_invalid_paths_are_handled() {
        let root = temp_root("pct");
        let docs = root.join("docs");
        fs::create_dir_all(&docs).unwrap();
        fs::write(docs.join("a b.md"), "#").unwrap();
        let archive = slash_path(&docs.join("proj.mdz"));
        let r = resolve_host_link_inner(&archive, "index.md", "../a%20b.md", None, false);
        assert_eq!(r.kind, "host", "{r:?}");
        assert!(r.trusted);
        let bad = resolve_host_link_inner(&archive, "index.md", "../%ZZ.md", None, false);
        assert_eq!(bad.kind, "unresolved");
        assert_eq!(bad.reason.as_deref(), Some("invalid"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn lexical_target_does_not_touch_filesystem() {
        let target = lexical_outside_target(
            "C:/docs/proj.mdz",
            "index.md",
            "../../shared.md#sec",
            "C:/",
            "docs/proj.mdz",
        );
        assert_eq!(target.as_deref(), Some("C:/shared.md"));
        let none = lexical_outside_target("C:/docs/proj.mdz", "index.md", "inside.md", "C:/", "docs/proj.mdz");
        assert_eq!(none, None);
    }
}