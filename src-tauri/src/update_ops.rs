//! Update checks and installation backed by `tauri-plugin-updater`.

use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const UPDATE_PROGRESS_EVENT: &str = "flowmd://update-progress";

#[derive(Default)]
pub struct UpdateState(pub Mutex<Option<Update>>);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub notes: Option<String>,
    /// Release timestamp (unix seconds).
    pub date: Option<i64>,
    pub download_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub configured: bool,
    pub current_version: String,
    pub endpoint: Option<String>,
    pub update: Option<UpdateInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub phase: String,
    pub downloaded: u64,
    pub total: Option<u64>,
}

fn map_updater_error(prefix: &str, err: impl std::fmt::Display) -> AppError {
    let raw = err.to_string();
    let lower = raw.to_lowercase();
    let message = if lower.contains("signed for version") {
        "更新包签名版本与更新清单不一致，已拒绝安装".to_string()
    } else if lower.contains("minisign") || lower.contains("signature") {
        "更新包签名校验失败，已拒绝安装".to_string()
    } else if lower.contains("https") || lower.contains("insecure") {
        "更新源必须使用 HTTPS".to_string()
    } else if lower.contains("target") && lower.contains("found") {
        "更新清单中没有适用于当前系统的安装包".to_string()
    } else if lower.contains("network")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("connect")
        || lower.contains("request")
    {
        "无法连接更新源，请检查网络后重试".to_string()
    } else {
        format!("{prefix}：{raw}")
    };
    AppError::new("ERR_UPDATE", message)
}

#[tauri::command]
pub async fn update_check(app: AppHandle, state: State<'_, UpdateState>) -> AppResult<UpdateCheckResult> {
    let current_version = app.package_info().version.to_string();
    let endpoint = crate::shell_ops::resolve_endpoint(&app);
    let Some(endpoint) = endpoint else {
        if let Ok(mut g) = state.0.lock() {
            *g = None;
        }
        return Ok(UpdateCheckResult {
            configured: false,
            current_version,
            endpoint: None,
            update: None,
        });
    };

    let url: tauri::Url = endpoint
        .parse()
        .map_err(|e| AppError::new("ERR_UPDATE_ENDPOINT", format!("更新源地址无效：{e}")))?;
    let builder = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .endpoints(vec![url])
        .map_err(|e| map_updater_error("无法使用更新源", e))?;
    let updater = builder.build().map_err(|e| map_updater_error("无法初始化更新器", e))?;
    let found = updater
        .check()
        .await
        .map_err(|e| map_updater_error("检查更新失败", e))?;

    if let Some(update) = found {
        let info = UpdateInfo {
            version: update.version.clone(),
            notes: update.body.clone(),
            date: update.date.map(|d| d.unix_timestamp()),
            download_url: update.download_url.to_string(),
        };
        if let Ok(mut g) = state.0.lock() {
            *g = Some(update);
        }
        Ok(UpdateCheckResult {
            configured: true,
            current_version,
            endpoint: Some(endpoint),
            update: Some(info),
        })
    } else {
        if let Ok(mut g) = state.0.lock() {
            *g = None;
        }
        Ok(UpdateCheckResult {
            configured: true,
            current_version,
            endpoint: Some(endpoint),
            update: None,
        })
    }
}

#[tauri::command]
pub async fn update_download_and_install(
    app: AppHandle,
    state: State<'_, UpdateState>,
) -> AppResult<()> {
    let update = {
        let mut g = state
            .0
            .lock()
            .map_err(|_| AppError::new("ERR_UPDATE_STATE", "更新状态不可用"))?;
        g.take()
    };
    let Some(update) = update else {
        return Err(AppError::new("ERR_UPDATE_NONE", "没有可安装的更新，请先检查更新"));
    };

    let mut downloaded: u64 = 0;
    let app_chunk = app.clone();
    let app_finish = app.clone();
    let bytes = update
        .download(
            move |chunk_len, total| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let _ = app_chunk.emit(
                    UPDATE_PROGRESS_EVENT,
                    UpdateProgress {
                        phase: "downloading".to_string(),
                        downloaded,
                        total,
                    },
                );
            },
            move || {
                let _ = app_finish.emit(
                    UPDATE_PROGRESS_EVENT,
                    UpdateProgress {
                        phase: "verifying".to_string(),
                        downloaded: 0,
                        total: None,
                    },
                );
            },
        )
        .await
        .map_err(|e| map_updater_error("下载或校验更新失败", e))?;

    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        UpdateProgress {
            phase: "installing".to_string(),
            downloaded: bytes.len() as u64,
            total: Some(bytes.len() as u64),
        },
    );
    // On Windows this launches the NSIS installer and exits Flowmd.
    update.install(&bytes).map_err(|e| map_updater_error("启动更新安装程序失败", e))?;
    Ok(())
}