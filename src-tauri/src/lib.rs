mod github;
mod secrets;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{Emitter, Manager};

/// How long the app waits for the frontend's final sync before it exits
/// anyway when the window is closed.
const FLUSH_DEADLINE_MS: u64 = 5000;

/// Set once a close has been intercepted, so repeated clicks on the close
/// button don't restart the flush dance.
static CLOSING: AtomicBool = AtomicBool::new(false);

/// Frontend → "flush finished (or nothing to flush), you may exit now".
#[tauri::command]
async fn shutdown_ack(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .invoke_handler(tauri::generate_handler![
            secrets::secrets_has_github_token,
            secrets::secrets_github_token_hint,
            secrets::secrets_set_github_token,
            secrets::secrets_clear_github_token,
            github::github_repo,
            github::github_tree,
            github::github_get_text,
            github::github_get_binary_to_file,
            github::github_put_text,
            github::github_put_file,
            shutdown_ack,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if CLOSING.swap(true, Ordering::SeqCst) {
                    return;
                }
                let _ = window.emit("sync://flush-requested", ());
                let app = window.app_handle().clone();
                // The frontend acks when its final sync is done; if it never
                // does (webview hung, sync wedged) the deadline exits anyway
                // so the app can never refuse to close.
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(FLUSH_DEADLINE_MS));
                    app.exit(0);
                });
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
