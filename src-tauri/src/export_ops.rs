//! Export helpers: read local images as base64 data URIs and optional Pandoc export.
//!
//! Flowmd is a desktop app; the WebView cannot reliably `fetch()` arbitrary local
//! files (asset protocol/CORS), so exports ask the Rust side for base64 payloads.
//! Base64 encoding is implemented locally to avoid adding a runtime dependency.

use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Upper bound for a single inlined asset (matches the text-file limit).
const MAX_ASSET_BYTES: u64 = 64 * 1024 * 1024;
const BASE64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Base64Asset {
    pub mime: String,
    pub base64: String,
    pub size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PandocStatus {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PandocExportResult {
    pub dest_path: String,
    pub format: String,
    pub bytes: u64,
    pub pandoc_version: Option<String>,
}

/// MIME type for an asset path (images first; other common asset kinds for completeness).
pub fn mime_for_asset(path: &str) -> &'static str {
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
        _ => "application/octet-stream",
    }
}

/// Standard base64 (RFC 4648, with `=` padding).
pub fn encode_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(BASE64_ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(BASE64_ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Read a local file (e.g. an image referenced by Markdown) and return it as base64.
#[tauri::command]
pub fn fs_read_base64(path: String) -> AppResult<Base64Asset> {
    let p = Path::new(&path);
    let meta = fs::metadata(p).map_err(|e| AppError::new("ERR_READ", format!("无法读取文件：{e}")))?;
    if !meta.is_file() {
        return Err(AppError::new("ERR_READ", "目标不是普通文件"));
    }
    if meta.len() > MAX_ASSET_BYTES {
        return Err(AppError::new(
            "ERR_TOO_LARGE",
            format!("资源超过 {}MB，无法内联到导出文件", MAX_ASSET_BYTES / 1024 / 1024),
        ));
    }
    let bytes = fs::read(p).map_err(|e| AppError::new("ERR_READ", format!("无法读取文件：{e}")))?;
    let size = bytes.len() as u64;
    Ok(Base64Asset {
        mime: mime_for_asset(&path).to_string(),
        base64: encode_base64(&bytes),
        size,
    })
}

// ---------------------------------------------------------------------------
// Optional Pandoc export (Word / LaTeX)
// ---------------------------------------------------------------------------

/// Normalise the public export format name into a Pandoc writer name.
pub fn normalize_pandoc_format(format: &str) -> AppResult<&'static str> {
    match format.trim().to_ascii_lowercase().as_str() {
        "docx" => Ok("docx"),
        "tex" | "latex" => Ok("latex"),
        other => Err(AppError::new(
            "ERR_EXPORT_FORMAT",
            format!("不支持的 Pandoc 导出格式：{other}（仅支持 docx / tex）"),
        )),
    }
}

/// Extract a concise version string from the first line of `pandoc --version`.
pub fn parse_pandoc_version(first_line: &str) -> Option<String> {
    let line = first_line.trim();
    if line.is_empty() {
        return None;
    }
    let rest = line
        .strip_prefix("pandoc.exe")
        .or_else(|| line.strip_prefix("pandoc"))
        .unwrap_or(line)
        .trim();
    let token = rest.split_whitespace().next().unwrap_or("");
    if token.is_empty() {
        if line.is_empty() {
            None
        } else {
            Some(line.to_string())
        }
    } else {
        Some(token.to_string())
    }
}

fn probe_pandoc(program: &Path) -> Option<(String, String)> {
    let mut cmd = Command::new(program);
    cmd.arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let first_line = stdout.lines().next().unwrap_or("");
    let version = parse_pandoc_version(first_line);
    Some((program.to_string_lossy().to_string(), version.unwrap_or_default()))
}

fn pandoc_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    // `pandoc` resolved through PATH (bare program name).
    out.push(PathBuf::from("pandoc"));
    if cfg!(target_os = "windows") {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            out.push(PathBuf::from(local).join("Pandoc").join("pandoc.exe"));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            out.push(PathBuf::from(pf).join("Pandoc").join("pandoc.exe"));
        }
        if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
            out.push(PathBuf::from(pf86).join("Pandoc").join("pandoc.exe"));
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            out.push(PathBuf::from(profile).join("AppData").join("Local").join("Pandoc").join("pandoc.exe"));
        }
    }
    out
}

fn find_pandoc() -> Option<(String, Option<String>)> {
    for candidate in pandoc_candidates() {
        // For explicit paths, skip probing when the file clearly does not exist.
        if candidate.components().count() > 1 && !candidate.is_file() {
            continue;
        }
        if let Some((path, version)) = probe_pandoc(&candidate) {
            let resolved = if candidate == Path::new("pandoc") {
                path
            } else {
                candidate.to_string_lossy().to_string()
            };
            return Some((resolved, if version.is_empty() { None } else { Some(version) }));
        }
    }
    None
}

/// Detect whether a usable Pandoc installation is available.
#[tauri::command]
pub fn pandoc_status() -> PandocStatus {
    match find_pandoc() {
        Some((path, version)) => PandocStatus {
            available: true,
            path: Some(path),
            version,
        },
        None => PandocStatus {
            available: false,
            path: None,
            version: None,
        },
    }
}

fn to_absolute_resource_dir(base_dir: &str) -> Option<PathBuf> {
    let p = PathBuf::from(base_dir);
    if p.is_dir() {
        Some(p)
    } else {
        None
    }
}

fn trim_stderr(stderr: &str) -> String {
    let text = stderr.trim();
    if text.is_empty() {
        return String::new();
    }
    let tail: String = text.chars().rev().take(800).collect::<String>().chars().rev().collect();
    tail.lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Export Markdown text to `.docx` or `.tex` through an installed Pandoc.
///
/// The Markdown is fed on stdin; `base_dir` (the document's folder) is used as
/// Pandoc's working directory / resource path so relative images resolve.
#[tauri::command]
pub fn pandoc_export(
    markdown: String,
    dest_path: String,
    format: String,
    base_dir: Option<String>,
) -> AppResult<PandocExportResult> {
    let writer = normalize_pandoc_format(&format)?;
    let (program, version) = find_pandoc().ok_or_else(|| {
        AppError::new(
            "ERR_PANDOC_NOT_FOUND",
            "未检测到 Pandoc。请安装 Pandoc 并确保 pandoc 命令在 PATH 中，或安装到默认目录后重试。",
        )
    })?;

    let dest = PathBuf::from(&dest_path);
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    if !parent.is_dir() {
        return Err(AppError::new("ERR_EXPORT_DEST", "导出目标目录不存在"));
    }
    let file_name = dest
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "export.tmp".to_string());
    let ext = if writer == "docx" { "docx" } else { "tex" };
    let tmp_name = format!(".{}.flowmd-pandoc-{}.{}", file_name, std::process::id(), ext);
    let tmp_path = parent.join(tmp_name);

    let mut cmd = Command::new(&program);
    cmd.arg("-f")
        .arg("markdown")
        .arg("-t")
        .arg(writer)
        .arg("-o")
        .arg(&tmp_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = base_dir.as_deref().and_then(to_absolute_resource_dir) {
        cmd.current_dir(&dir);
        cmd.arg(format!("--resource-path={}", dir.to_string_lossy()));
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| AppError::new("ERR_PANDOC_EXPORT", format!("无法启动 Pandoc：{e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        if let Err(e) = stdin.write_all(markdown.as_bytes()) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = fs::remove_file(&tmp_path);
            return Err(AppError::new("ERR_PANDOC_EXPORT", format!("向 Pandoc 写入 Markdown 失败：{e}")));
        }
    }
    let output = child
        .wait_with_output()
        .map_err(|e| AppError::new("ERR_PANDOC_EXPORT", format!("等待 Pandoc 执行失败：{e}")))?;
    if !output.status.success() {
        let _ = fs::remove_file(&tmp_path);
        let stderr = trim_stderr(&String::from_utf8_lossy(&output.stderr));
        let detail = if stderr.is_empty() {
            format!("Pandoc 退出状态：{}", output.status)
        } else {
            stderr
        };
        return Err(AppError::new("ERR_PANDOC_EXPORT", format!("Pandoc 导出失败：{detail}")));
    }
    if !tmp_path.is_file() {
        return Err(AppError::new("ERR_PANDOC_EXPORT", "Pandoc 未生成输出文件"));
    }
    let bytes = fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
    if let Err(e) = fs::rename(&tmp_path, &dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::new("ERR_EXPORT_DEST", format!("写入导出文件失败：{e}")));
    }
    Ok(PandocExportResult {
        dest_path: dest.to_string_lossy().to_string(),
        format: writer.to_string(),
        bytes,
        pandoc_version: version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn base64_handles_binary_bytes() {
        let bytes: Vec<u8> = (0u8..=255).collect();
        let encoded = encode_base64(&bytes);
        assert_eq!(encoded.len(), 344);
        assert!(encoded.starts_with("AAECAwQFBgcI"));
        assert!(encoded.ends_with("/w=="));
        assert!(encoded.chars().all(|c| c.is_ascii_alphanumeric() || "+/=".contains(c)));
    }

    #[test]
    fn mime_for_asset_covers_image_types() {
        assert_eq!(mime_for_asset("a/b/pic.PNG"), "image/png");
        assert_eq!(mime_for_asset("photo.jpeg"), "image/jpeg");
        assert_eq!(mime_for_asset("icon.svg"), "image/svg+xml");
        assert_eq!(mime_for_asset("data.bin"), "application/octet-stream");
    }

    #[test]
    fn pandoc_format_validation() {
        assert_eq!(normalize_pandoc_format("docx").unwrap(), "docx");
        assert_eq!(normalize_pandoc_format(" TEX ").unwrap(), "latex");
        assert_eq!(normalize_pandoc_format("Latex").unwrap(), "latex");
        let err = normalize_pandoc_format("pdf").unwrap_err();
        assert_eq!(err.code, "ERR_EXPORT_FORMAT");
    }

    #[test]
    fn pandoc_version_parsing() {
        assert_eq!(parse_pandoc_version("pandoc 3.1.11").as_deref(), Some("3.1.11"));
        assert_eq!(parse_pandoc_version("pandoc.exe 2.19.2").as_deref(), Some("2.19.2"));
        assert_eq!(parse_pandoc_version("   ").as_deref(), None);
    }
}