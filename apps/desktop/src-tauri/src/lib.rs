use std::sync::Arc;

use harpia_core::{HarpiaRuntime, resolve_instance_dir};
use harpia_protocol::{AppChannel, RpcRequest, RpcResponse};
use tauri::{Manager, State};

struct DesktopState {
    runtime: Arc<HarpiaRuntime>,
}

#[tauri::command]
async fn harpia_rpc(
    state: State<'_, DesktopState>,
    request: RpcRequest,
) -> Result<RpcResponse, String> {
    let runtime = Arc::clone(&state.runtime);
    tokio::task::spawn_blocking(move || runtime.handle_rpc(request))
        .await
        .map_err(|err| format!("rpc task failed: {err}"))
}

#[tauri::command]
async fn harpia_binary_echo(
    state: State<'_, DesktopState>,
    frame: Vec<u8>,
) -> Result<Vec<u8>, String> {
    let runtime = Arc::clone(&state.runtime);
    tokio::task::spawn_blocking(move || runtime.handle_binary_frame(&frame))
        .await
        .map_err(|err| format!("binary echo task failed: {err}"))?
        .map_err(|err| err.to_string())
}

pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let bundle_id = app.config().identifier.as_str();
            let channel =
                AppChannel::from_identifier(bundle_id).unwrap_or_else(AppChannel::from_env);
            let instance_dir = resolve_instance_dir(channel);
            let runtime = Arc::new(HarpiaRuntime::new(channel, instance_dir));
            let window_title = channel.identity().product_name;

            app.manage(DesktopState { runtime });

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title(&window_title);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![harpia_rpc, harpia_binary_echo])
        .build(tauri::generate_context!());

    match app {
        Ok(instance) => instance.run(|_, _| {}),
        Err(err) => {
            eprintln!("failed to launch Harpia Desktop: {err}");
            std::process::exit(1);
        }
    }
}
