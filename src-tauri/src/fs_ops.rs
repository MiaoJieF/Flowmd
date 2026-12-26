use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadTextResult {
    pub text: String,
    pub encoding: String,
    pub eol: String,
    pub bom: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStamp {
    pub exists: bool,
    pub size: u64,
    pub modified_ms: u64,
}

/// Decode text as UTF-8 (with optional BOM), falling back to GB18030.
/// Returns (text, encoding label, had_bom).
pub fn decode_text(bytes: &[u8]) -> (String, String, bool) {
    if let Ok(s) = std::str::from_utf8(bytes) {
        if let Some(stripped) = s.strip_prefix('\u{feff}') {
            return (stripped.to_string(), "UTF-8-BOM".to_string(), true);
        }
        return (s.to_string(), "UTF-8".to_string(), false);
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    (cow.into_owned(), "GB18030".to_string(), false)
}

pub fn detect_eol(text: &str) -> &'static str {
    let crlf = text.matches("\r\n").count();
    let total_lf = text.matches('\n').count();
    let bare_lf = total_lf.saturating_sub(crlf);
    if crlf > 0 && crlf >= bare_lf {
        "crlf"
    } else {
        "lf"
    }
}

/// Editor document model always uses LF. Normalize CRLF / lone CR on read so the
/// baseline loaded from disk matches CodeMirror's normalized document; otherwise
/// a CRLF file is "dirty" the moment it opens and auto-save loops forever.
pub fn normalize_newlines(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Write bytes atomically: temp file in the same directory, fsync, then rename over the target.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let tmp = dir.join(format!(".{}.flowmd-tmp-{}", name, std::process::id()));
    let write_result = (|| -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
pub fn fs_read_text(path: String) -> AppResult<ReadTextResult> {
    let bytes = fs::read(&path).map_err(|e| AppError::new("ERR_READ", format!("无法读取文件：{e}")))?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err(AppError::new("ERR_TOO_LARGE", "文件超过 64MB，Flowmd 暂不支持打开这么大的纯文本"));
    }
    let (raw, encoding, bom) = decode_text(&bytes);
    let eol = detect_eol(&raw).to_string();
    let text = normalize_newlines(&raw);
    Ok(ReadTextResult {
        text,
        encoding,
        eol,
        bom,
    })
}

#[tauri::command]
pub fn fs_write_text(path: String, text: String, eol: String, encoding: String) -> AppResult<()> {
    // Normalize to LF first, then convert if the document uses CRLF.
    let normalized = text.replace("\r\n", "\n");
    let with_eol = if eol == "crlf" {
        normalized.replace('\n', "\r\n")
    } else {
        normalized
    };
    let mut bytes: Vec<u8> = if encoding.starts_with("GB") {
        let (cow, _, _) = encoding_rs::GB18030.encode(&with_eol);
        cow.into_owned()
    } else {
        with_eol.into_bytes()
    };
    if encoding == "UTF-8-BOM" {
        let mut out = Vec::with_capacity(bytes.len() + 3);
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        out.extend_from_slice(&bytes);
        bytes = out;
    }
    atomic_write(Path::new(&path), &bytes)
        .map_err(|e| AppError::new("ERR_SAVE_IO", format!("写入文件失败：{e}")))
}

#[tauri::command]
pub fn fs_stat(path: String) -> AppResult<FileStamp> {
    match fs::metadata(&path) {
        Ok(meta) => {
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            Ok(FileStamp {
                exists: true,
                size: meta.len(),
                modified_ms,
            })
        }
        Err(_) => Ok(FileStamp {
            exists: false,
            size: 0,
            modified_ms: 0,
        }),
    }
}

/// Open a local file with the system default application (used by confirmed external links).
#[tauri::command]
pub fn fs_open_with_system(path: String) -> AppResult<()> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err(AppError::new("ERR_NOT_FOUND", format!("文件不存在：{path}")));
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", path.as_str()])
            .spawn()
            .map_err(|e| AppError::new("ERR_OPEN_PATH", format!("无法调用系统默认程序：{e}")))?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err(AppError::new("ERR_OPEN_PATH", "当前平台未实现"))
    }
}

/// Open an http/https/mailto URL with the system default handler.
#[tauri::command]
pub fn open_external_url(url: String) -> AppResult<()> {
    let lower = url.to_ascii_lowercase();
    let allowed = lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:");
    if !allowed {
        return Err(AppError::new("ERR_URL_SCHEME", "只允许打开 http/https/mailto 链接"));
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", &url])
            .spawn()
            .map_err(|e| AppError::new("ERR_OPEN_URL", format!("无法调用系统浏览器：{e}")))?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Err(AppError::new("ERR_OPEN_URL", "当前平台未实现"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_crlf_and_lone_cr() {
        assert_eq!(normalize_newlines("a\r\nb\r\nc"), "a\nb\nc");
        assert_eq!(normalize_newlines("a\rb"), "a\nb");
        assert_eq!(normalize_newlines("plain\nlf"), "plain\nlf");
    }

    #[test]
    fn fs_read_text_returns_lf_normalized_text_but_keeps_crlf_metadata() {
        let path = std::env::temp_dir().join(format!("flowmd-fs-read-crlf-{}.md", std::process::id()));
        fs::write(&path, "第一行\r\n第二行\r\n").unwrap();
        let res = fs_read_text(path.to_string_lossy().to_string()).unwrap();
        let _ = fs::remove_file(&path);
        assert_eq!(res.text, "第一行\n第二行\n");
        assert_eq!(res.eol, "crlf");
    }
}