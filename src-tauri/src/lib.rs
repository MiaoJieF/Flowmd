pub mod error;
mod asset_ops;
mod draft_ops;
mod export_ops;
mod fs_ops;
pub mod mdz_ops;
mod portable;
mod shell_ops;
mod update_ops;
mod workspace_ops;

use mdz_ops::{MdzState, StartupFile};
use std::sync::Mutex;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Portable mode must redirect WebView2 before any window is created.
    portable::init_portable();
    let startup = mdz_ops::detect_startup_files();
    tauri::Builder::default()
        // Single-instance plugin must be registered first so a second launch is
        // intercepted before any window/plugin setup runs.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            shell_ops::on_second_instance(app, argv, cwd);
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(MdzState::default())
        .manage(workspace_ops::WatchState::default())
        .manage(StartupFile(Mutex::new(startup)))
        .manage(shell_ops::PendingOpenFiles::default())
        .manage(update_ops::UpdateState::default())
        .register_uri_scheme_protocol("flowmd-asset", |ctx, request| {
            mdz_ops::protocol_handler(ctx.app_handle(), request)
        })
        .invoke_handler(tauri::generate_handler![
            fs_ops::fs_read_text,
            fs_ops::fs_write_text,
            fs_ops::fs_stat,
            fs_ops::open_external_url,
            fs_ops::fs_open_with_system,
            mdz_ops::mdz_open,
            mdz_ops::mdz_read_text,
            mdz_ops::mdz_save,
            mdz_ops::mdz_save_as,
            mdz_ops::mdz_export_entry,
            mdz_ops::mdz_close,
            mdz_ops::mdz_create_doc,
            mdz_ops::mdz_delete_entry,
            mdz_ops::mdz_rename_entry,
            mdz_ops::mdz_set_entry_point,
            mdz_ops::mdz_add_files,
            mdz_ops::mdz_add_binary,
            mdz_ops::mdz_new_project,
            mdz_ops::mdz_pack_markdown,
            mdz_ops::startup_file,
            mdz_ops::startup_files,
            draft_ops::draft_write,
            draft_ops::draft_list,
            draft_ops::draft_remove,
            draft_ops::draft_clear,
            asset_ops::pending_asset_write,
            asset_ops::pending_asset_dir,
            asset_ops::pending_asset_commit,
            asset_ops::pending_asset_discard,
            asset_ops::pending_asset_gc,
            asset_ops::local_asset_write,
            asset_ops::fs_check_asset_cleanup,
            asset_ops::fs_trash_path,
            export_ops::fs_read_base64,
            export_ops::pandoc_status,
            export_ops::pandoc_export,
            mdz_ops::mdz_read_base64,
            mdz_ops::mdz_open_linked,
            workspace_ops::fs_list_workspace,
            workspace_ops::fs_watch_set,
            workspace_ops::mdz_resolve_host_link,
            shell_ops::take_pending_open_files,
            shell_ops::app_info,
            update_ops::update_check,
            update_ops::update_download_and_install,
        ])
        .setup(|app| {
            // Ensure the main window is focused when launched via a file association.
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.set_focus();
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Flowmd");
}