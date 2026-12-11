mod os_bridge;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;

use harpia_core::telemetry::TelemetryTracingLayer;
use harpia_core::{HarpiaRuntime, resolve_instance_dir};
use harpia_protocol::{
    AppChannel, BinaryFrame, BinaryOpcode, ControlEndpointFile, EditorDirtyStateParams, PushEvent,
    RpcRequest, RpcResponse, TelemetryDomain, TelemetrySource,
};
use harpia_pty::{FIRST_PTY_CHANNEL_ID, PtyStreamEvent};
use harpia_server::{start_agent_control_server, write_control_endpoint_file};
use tauri::{Emitter, Manager, State, WindowEvent};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

const SPLASH_MIN_DISPLAY: Duration = Duration::from_millis(520);
const SPLASH_EXIT_FADE: Duration = Duration::from_millis(140);
const MAIN_REVEAL_SETTLE: Duration = Duration::from_millis(35);
const SPLASH_SAFETY_TIMEOUT: Duration = Duration::from_secs(8);

struct SplashController {
    started_at: Instant,
    revealed: AtomicBool,
}

impl SplashController {
    fn with_start(started_at: Instant) -> Self {
        Self {
            started_at,
            revealed: AtomicBool::new(false),
        }
    }

    fn remaining_min_display(&self, now: Instant, reduced_motion: bool) -> Duration {
        if reduced_motion {
            return Duration::ZERO;
        }
        SPLASH_MIN_DISPLAY.saturating_sub(now.saturating_duration_since(self.started_at))
    }

    fn claim_reveal(&self) -> bool {
        !self.revealed.swap(true, Ordering::AcqRel)
    }

    fn is_revealed(&self) -> bool {
        self.revealed.load(Ordering::Acquire)
    }
}

struct DesktopState {
    runtime: Arc<HarpiaRuntime>,
    splash: Arc<SplashController>,
    dirty_editors: Arc<Mutex<HashMap<String, Vec<String>>>>,
    dirty_close_prompted: Arc<AtomicBool>,
    force_quit: Arc<AtomicBool>,
    cleaned_up: Arc<AtomicBool>,
}

fn cleanup_desktop_runtime(runtime: &HarpiaRuntime, cleaned_up: &AtomicBool) {
    if cleaned_up.swap(true, Ordering::AcqRel) {
        return;
    }

    if let Ok(sessions) = runtime.pty().list() {
        for session in sessions {
            let _ = runtime.pty().kill(&session.id);
        }
    }

    let control_path = runtime.instance_dir().join("control.json");
    if control_path.exists() {
        let owned_by_self = std::fs::read(&control_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<ControlEndpointFile>(&bytes).ok())
            .is_none_or(|info| info.pid == std::process::id());
        if owned_by_self {
            let _ = std::fs::remove_file(&control_path);
        }
    }
}

fn collect_dirty_editor_files(dirty_editors: &Mutex<HashMap<String, Vec<String>>>) -> Vec<String> {
    let Ok(guard) = dirty_editors.lock() else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for paths in guard.values() {
        files.extend(paths.iter().cloned());
    }
    files
}

async fn reveal_main_and_close_splash(
    app: tauri::AppHandle,
    splash_ctrl: Arc<SplashController>,
    reduced_motion: bool,
) {
    if !splash_ctrl.claim_reveal() {
        return;
    }

    if let Some(splash) = app.get_webview_window("splash")
        && !reduced_motion
    {
        let _ = splash
            .eval("document.getElementById('harpia-boot-splash')?.classList.add('is-leaving');");
        tokio::time::sleep(SPLASH_EXIT_FADE).await;
    }

    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.show();
        let _ = main_window.unminimize();
        let _ = main_window.set_focus();
    }

    if let Some(splash) = app.get_webview_window("splash") {
        // Allow one compositor frame for main to map before destroying the splash window.
        tokio::time::sleep(MAIN_REVEAL_SETTLE).await;
        let _ = splash.destroy();
    }
}

const ICON_PROD_PNG: &[u8] = include_bytes!("../icons/prod/128x128.png");
const ICON_PREVIEW_PNG: &[u8] = include_bytes!("../icons/preview/128x128.png");
const ICON_DEV_PNG: &[u8] = include_bytes!("../icons/dev/128x128.png");

const PTY_COALESCE_WINDOW: Duration = Duration::from_millis(6);
const PTY_COALESCE_MAX_BYTES: usize = 32 * 1024;

fn emit_pty_binary(handle: &tauri::AppHandle, frame: BinaryFrame) {
    let encoded = BASE64_STANDARD.encode(frame.encode());
    let _ = handle.emit("harpia://binary", encoded);
}

fn channel_icon_bytes(channel: AppChannel) -> &'static [u8] {
    match channel {
        AppChannel::Prod => ICON_PROD_PNG,
        AppChannel::Preview => ICON_PREVIEW_PNG,
        AppChannel::Dev => ICON_DEV_PNG,
    }
}

#[tauri::command]
async fn harpia_rpc(
    state: State<'_, DesktopState>,
    request: RpcRequest,
) -> Result<RpcResponse, String> {
    let method = request.method.clone();
    let dirty_update = if method == "editor.setDirty" {
        serde_json::from_value::<EditorDirtyStateParams>(request.params.clone()).ok()
    } else {
        None
    };
    let track_ipc = !method.starts_with("telemetry.");
    let started_at = Instant::now();
    let runtime = Arc::clone(&state.runtime);
    let telemetry = runtime.telemetry();
    let res = if HarpiaRuntime::is_fast_inline_rpc(&method) {
        Ok(runtime.handle_rpc(request))
    } else {
        tokio::task::spawn_blocking(move || runtime.handle_rpc(request))
            .await
            .map_err(|err| format!("rpc task failed: {err}"))
    };

    if let Some(params) = dirty_update
        && res.as_ref().is_ok_and(|resp| resp.error.is_none())
    {
        if let Ok(mut guard) = state.dirty_editors.lock() {
            if params.dirty_paths.is_empty() {
                guard.remove(&params.workspace_id);
            } else {
                guard.insert(params.workspace_id, params.dirty_paths);
            }
        }
        state.dirty_close_prompted.store(false, Ordering::Release);
    }

    if track_ipc {
        let duration_ms = started_at.elapsed().as_secs_f64() * 1000.0;
        let ok = res.as_ref().is_ok_and(|resp| resp.error.is_none());
        let message = match &res {
            Ok(resp) if resp.error.is_none() => {
                format!("Tauri IPC {method} completed in {duration_ms:.2}ms")
            }
            Ok(resp) => format!(
                "Tauri IPC {method} returned error: {}",
                resp.error
                    .as_ref()
                    .map(|e| e.message.as_str())
                    .unwrap_or("unknown")
            ),
            Err(err) => format!("Tauri IPC {method} join failed: {err}"),
        };
        let _ = telemetry.record_duration(
            TelemetrySource::Backend,
            TelemetryDomain::Ipc,
            format!("ipc.{method}"),
            duration_ms,
            ok,
            message,
            serde_json::json!({ "method": method }),
        );
    }

    res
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

#[tauri::command]
async fn harpia_binary_send(state: State<'_, DesktopState>, frame: Vec<u8>) -> Result<(), String> {
    let runtime = Arc::clone(&state.runtime);
    tokio::task::spawn_blocking(move || {
        let decoded = BinaryFrame::decode(&frame).map_err(|e| e.to_string())?;
        if decoded.channel_id >= FIRST_PTY_CHANNEL_ID
            && let Some(term_id) = runtime.pty().lookup_id_by_pty_id(decoded.channel_id)
        {
            if decoded.opcode == BinaryOpcode::Data {
                runtime
                    .pty()
                    .write(&term_id, &decoded.payload, None)
                    .map_err(|e| e.to_string())?;
            } else if decoded.opcode == BinaryOpcode::Close {
                runtime.pty().kill(&term_id).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })
    .await
    .map_err(|err| format!("binary send task failed: {err}"))?
}

#[tauri::command]
fn harpia_window_minimize(window: tauri::WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn harpia_window_toggle_maximize(window: tauri::WebviewWindow) -> Result<bool, String> {
    let is_max = window.is_maximized().map_err(|e| e.to_string())?;
    if is_max {
        window.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        window.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn harpia_window_is_maximized(window: tauri::WebviewWindow) -> Result<bool, String> {
    window.is_maximized().map_err(|e| e.to_string())
}

#[tauri::command]
fn harpia_window_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[tauri::command]
fn harpia_window_start_dragging(window: tauri::WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn harpia_window_set_zoom(window: tauri::WebviewWindow, factor: f64) -> Result<(), String> {
    let clamped = if factor.is_finite() {
        factor.clamp(0.5, 2.5)
    } else {
        1.0
    };
    window.set_zoom(clamped).map_err(|e| e.to_string())
}

#[tauri::command]
fn harpia_splash_stage(
    app: tauri::AppHandle,
    _step: u8,
    _label: String,
    progress: f64,
) -> Result<(), String> {
    if let Some(splash) = app.get_webview_window("splash") {
        let clamped_progress = if progress.is_finite() {
            progress.clamp(0.06, 1.0)
        } else {
            0.08
        };
        let script = format!(
            "(function(){{var r=document.getElementById('harpia-boot-splash');if(!r)return;var f=r.querySelector('.hb-fill');if(f){{f.style.transition='transform 220ms cubic-bezier(0.23,1,0.32,1)';f.style.transform='scaleX({clamped_progress:.4})';}}}})();"
        );
        let _ = splash.eval(&script);
    }
    Ok(())
}

#[tauri::command]
async fn harpia_app_ready(
    app: tauri::AppHandle,
    state: State<'_, DesktopState>,
    reduced_motion: Option<bool>,
) -> Result<(), String> {
    let reduced = reduced_motion.unwrap_or(false);
    let splash = Arc::clone(&state.splash);
    let remaining = splash.remaining_min_display(Instant::now(), reduced);
    if !remaining.is_zero() {
        tokio::time::sleep(remaining).await;
    }
    reveal_main_and_close_splash(app, splash, reduced).await;
    Ok(())
}

#[tauri::command]
async fn harpia_pick_folder(default_path: Option<String>) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || os_bridge::pick_folder(default_path))
        .await
        .map_err(|err| format!("pick folder task failed: {err}"))?
}

#[tauri::command]
async fn harpia_pick_file(
    default_path: Option<String>,
    multiple: Option<bool>,
    extensions: Option<Vec<String>>,
) -> Result<Option<Vec<String>>, String> {
    tokio::task::spawn_blocking(move || os_bridge::pick_file(default_path, multiple, extensions))
        .await
        .map_err(|err| format!("pick file task failed: {err}"))?
}

#[tauri::command]
async fn harpia_open_in_file_manager(path: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || os_bridge::open_in_file_manager(path))
        .await
        .map_err(|err| format!("open in file manager task failed: {err}"))?
}

#[tauri::command]
async fn harpia_open_in_external_editor(
    path: String,
    editor: Option<String>,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || os_bridge::open_in_external_editor(path, editor))
        .await
        .map_err(|err| format!("open in external editor task failed: {err}"))?
}

#[tauri::command]
async fn harpia_open_path(path: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || os_bridge::open_path(path))
        .await
        .map_err(|err| format!("open path task failed: {err}"))?
}

#[tauri::command]
async fn harpia_open_url(url: String) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || os_bridge::open_url(url))
        .await
        .map_err(|err| format!("open url task failed: {err}"))?
}

#[tauri::command]
async fn harpia_send_notification(
    title: String,
    body: String,
) -> Result<serde_json::Value, String> {
    tokio::task::spawn_blocking(move || os_bridge::send_notification(title, body))
        .await
        .map_err(|err| format!("send notification task failed: {err}"))?
}

#[tauri::command]
async fn harpia_clipboard_read_image() -> Result<Option<serde_json::Value>, String> {
    tokio::task::spawn_blocking(os_bridge::clipboard_read_image)
        .await
        .map_err(|err| format!("clipboard read image task failed: {err}"))?
}

#[tauri::command]
fn harpia_app_info() -> os_bridge::AppInfo {
    os_bridge::app_info()
}

#[tauri::command]
async fn harpia_cli_status(app: tauri::AppHandle) -> Result<os_bridge::CliStatus, String> {
    let resource_dir = app.path().resource_dir().ok();
    tokio::task::spawn_blocking(move || os_bridge::cli_status(resource_dir.as_deref()))
        .await
        .map_err(|err| format!("cli status task failed: {err}"))?
}

#[tauri::command]
async fn harpia_cli_install(app: tauri::AppHandle) -> Result<os_bridge::CliStatus, String> {
    let resource_dir = app.path().resource_dir().ok();
    tokio::task::spawn_blocking(move || os_bridge::cli_install(resource_dir.as_deref()))
        .await
        .map_err(|err| format!("cli install task failed: {err}"))?
}

#[tauri::command]
async fn harpia_cli_remove(app: tauri::AppHandle) -> Result<os_bridge::CliStatus, String> {
    let resource_dir = app.path().resource_dir().ok();
    tokio::task::spawn_blocking(move || os_bridge::cli_remove(resource_dir.as_deref()))
        .await
        .map_err(|err| format!("cli remove task failed: {err}"))?
}

#[tauri::command]
async fn harpia_list_system_fonts() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(os_bridge::list_system_fonts)
        .await
        .map_err(|err| format!("list system fonts task failed: {err}"))?
}

#[tauri::command]
fn harpia_app_quit(app: tauri::AppHandle, state: State<'_, DesktopState>) -> Result<(), String> {
    state.force_quit.store(true, Ordering::Release);
    cleanup_desktop_runtime(&state.runtime, &state.cleaned_up);
    app.exit(0);
    Ok(())
}

pub fn run() {
    let startup_started = Instant::now();
    let splash = Arc::new(SplashController::with_start(startup_started));
    let splash_for_setup = Arc::clone(&splash);
    let splash_for_window_event = Arc::clone(&splash);

    let context = tauri::generate_context!();
    let bundle_id = context.config().identifier.as_str();
    let channel = AppChannel::from_identifier(bundle_id).unwrap_or_else(AppChannel::from_env);
    let instance_dir = resolve_instance_dir(channel);
    let control_instance_dir = instance_dir.clone();
    let runtime = Arc::new(HarpiaRuntime::new(channel, instance_dir));
    let _ = tracing_subscriber::registry()
        .with(TelemetryTracingLayer::new(runtime.telemetry()))
        .try_init();

    // Start the loopback Agent Control Server AND pre-warm ProfileStorage / WorkspaceManager
    // concurrently BEFORE tauri::Builder::build() blocks creating the WebView windows.
    let control_runtime = Arc::clone(&runtime);
    let control_channel = channel.as_str().to_owned();
    tauri::async_runtime::spawn(async move {
        let token = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        if let Ok((addr, _handle)) =
            start_agent_control_server(control_runtime, token.clone()).await
        {
            let info = ControlEndpointFile {
                url: format!("http://{addr}"),
                token,
                pid: std::process::id(),
                channel: control_channel,
                started_at_ms: harpia_core::storage::now_ms(),
            };
            let _ = write_control_endpoint_file(&control_instance_dir, &info);
        }
    });
    let warm_runtime = Arc::clone(&runtime);
    tauri::async_runtime::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || {
            let _ = warm_runtime.workspaces();
        })
        .await;
    });

    let dirty_editors = Arc::new(Mutex::new(HashMap::<String, Vec<String>>::new()));
    let dirty_close_prompted = Arc::new(AtomicBool::new(false));
    let force_quit = Arc::new(AtomicBool::new(false));
    let cleaned_up = Arc::new(AtomicBool::new(false));

    let window_runtime = Arc::clone(&runtime);
    let window_dirty_editors = Arc::clone(&dirty_editors);
    let window_dirty_prompted = Arc::clone(&dirty_close_prompted);
    let window_force_quit = Arc::clone(&force_quit);
    let window_cleaned_up = Arc::clone(&cleaned_up);

    let setup_runtime = Arc::clone(&runtime);
    let setup_dirty_editors = Arc::clone(&dirty_editors);
    let setup_dirty_prompted = Arc::clone(&dirty_close_prompted);
    let setup_force_quit = Arc::clone(&force_quit);
    let setup_cleaned_up = Arc::clone(&cleaned_up);

    let exit_runtime = Arc::clone(&runtime);
    let exit_cleaned_up = Arc::clone(&cleaned_up);

    let app = tauri::Builder::default()
        .on_window_event(move |window, event| match event {
            WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) => {
                let string_paths: Vec<String> = paths
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect();
                let _ = window.emit(
                    "harpia:os-file-drop",
                    serde_json::json!({
                        "paths": string_paths,
                        "x": position.x,
                        "y": position.y,
                    }),
                );
            }
            WindowEvent::CloseRequested { api, .. } => {
                // Closing the splash manually before main appears exits instead of stranding hidden main.
                if window.label() == "splash" && !splash_for_window_event.is_revealed() {
                    cleanup_desktop_runtime(&window_runtime, &window_cleaned_up);
                    window.app_handle().exit(0);
                    return;
                }
                if window.label() == "main" {
                    if !window_force_quit.load(Ordering::Acquire) {
                        let dirty_files = collect_dirty_editor_files(&window_dirty_editors);
                        if !dirty_files.is_empty()
                            && !window_dirty_prompted.swap(true, Ordering::AcqRel)
                        {
                            api.prevent_close();
                            let _ = window.emit(
                                "harpia:close-requested-dirty",
                                serde_json::json!({
                                    "dirtyCount": dirty_files.len(),
                                    "dirtyFiles": dirty_files,
                                }),
                            );
                            return;
                        }
                    }
                    cleanup_desktop_runtime(&window_runtime, &window_cleaned_up);
                }
            }
            _ => {}
        })
        .setup(move |app| {
            let runtime = setup_runtime;
            let window_title = if channel == AppChannel::Dev {
                let branch = std::env::var("HARPIA_DEV_BRANCH")
                    .ok()
                    .filter(|s| !s.trim().is_empty());
                let commit = std::env::var("HARPIA_DEV_COMMIT")
                    .ok()
                    .filter(|s| !s.trim().is_empty());
                let slot = std::env::var("HARPIA_DEV_SLOT")
                    .ok()
                    .and_then(|s| s.trim().parse::<u32>().ok())
                    .unwrap_or(1);
                match (branch, commit) {
                    (Some(b), Some(c)) if slot > 1 => format!("Harpia Dev - {b} @ {c} (#{slot})"),
                    (Some(b), Some(c)) => format!("Harpia Dev - {b} @ {c}"),
                    (Some(b), None) if slot > 1 => format!("Harpia Dev - {b} (#{slot})"),
                    (Some(b), None) => format!("Harpia Dev - {b}"),
                    _ => channel.identity().product_name.to_owned(),
                }
            } else {
                channel.identity().product_name.to_owned()
            };

            // Start the loopback-only Agent Policy Gate broker so spawned AI hooks can reach the approval modal.
            let broker_runtime = Arc::clone(&runtime);
            tauri::async_runtime::spawn(async move {
                let _ = harpia_server::start_policy_broker(broker_runtime).await;
            });

            // Bridge runtime push events to Tauri frontend listeners.
            let mut event_rx = runtime.subscribe_events();
            let event_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match event_rx.recv().await {
                        Ok(evt) => {
                            let _ = event_handle.emit("harpia://event", &evt);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            let evt = PushEvent {
                                topic: "resync.required".to_owned(),
                                seq: 0,
                                timestamp_ms: harpia_core::storage::now_ms(),
                                payload: serde_json::json!({ "skipped": skipped }),
                            };
                            let _ = event_handle.emit("harpia://event", &evt);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // Bridge PTY binary output frames to Tauri frontend binary subscribers.
            // Coalesce rapid PTY bursts per channel (up to 6ms / 32KB) and emit compact base64
            // instead of JSON number arrays so heavy terminal output never floods WebView IPC.
            let mut pty_rx = runtime.pty().subscribe();
            let pty_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let mut pending: HashMap<u32, Vec<u8>> = HashMap::new();
                let mut flush_deadline: Option<tokio::time::Instant> = None;
                let flush_all = |handle: &tauri::AppHandle, pending: &mut HashMap<u32, Vec<u8>>| {
                    for (pty_id, buf) in pending.drain() {
                        if !buf.is_empty() {
                            emit_pty_binary(handle, BinaryFrame::data(pty_id, buf));
                        }
                    }
                };
                loop {
                    if pending.is_empty() {
                        flush_deadline = None;
                        match pty_rx.recv().await {
                            Ok(PtyStreamEvent::Data { pty_id, data, .. }) => {
                                if data.len() >= PTY_COALESCE_MAX_BYTES {
                                    emit_pty_binary(&pty_handle, BinaryFrame::data(pty_id, data));
                                } else {
                                    pending.entry(pty_id).or_default().extend_from_slice(&data);
                                    flush_deadline =
                                        Some(tokio::time::Instant::now() + PTY_COALESCE_WINDOW);
                                }
                            }
                            Ok(PtyStreamEvent::Exit { pty_id, .. }) => {
                                emit_pty_binary(&pty_handle, BinaryFrame::close(pty_id));
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    } else {
                        let deadline = flush_deadline
                            .unwrap_or_else(|| tokio::time::Instant::now() + PTY_COALESCE_WINDOW);
                        match tokio::time::timeout_at(deadline, pty_rx.recv()).await {
                            Ok(Ok(PtyStreamEvent::Data { pty_id, data, .. })) => {
                                let entry = pending.entry(pty_id).or_default();
                                entry.extend_from_slice(&data);
                                if entry.len() >= PTY_COALESCE_MAX_BYTES {
                                    let buf = std::mem::take(entry);
                                    pending.remove(&pty_id);
                                    emit_pty_binary(&pty_handle, BinaryFrame::data(pty_id, buf));
                                    if pending.is_empty() {
                                        flush_deadline = None;
                                    }
                                }
                            }
                            Ok(Ok(PtyStreamEvent::Exit { pty_id, .. })) => {
                                if let Some(buf) = pending.remove(&pty_id)
                                    && !buf.is_empty()
                                {
                                    emit_pty_binary(&pty_handle, BinaryFrame::data(pty_id, buf));
                                }
                                emit_pty_binary(&pty_handle, BinaryFrame::close(pty_id));
                                if pending.is_empty() {
                                    flush_deadline = None;
                                }
                            }
                            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {
                                flush_all(&pty_handle, &mut pending);
                                flush_deadline = None;
                            }
                            Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => {
                                flush_all(&pty_handle, &mut pending);
                                break;
                            }
                            Err(_) => {
                                flush_all(&pty_handle, &mut pending);
                                flush_deadline = None;
                            }
                        }
                    }
                }
            });

            let telemetry = runtime.telemetry();
            app.manage(DesktopState {
                runtime,
                splash: Arc::clone(&splash_for_setup),
                dirty_editors: setup_dirty_editors,
                dirty_close_prompted: setup_dirty_prompted,
                force_quit: setup_force_quit,
                cleaned_up: setup_cleaned_up,
            });

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title(&window_title);
                #[cfg(not(target_os = "macos"))]
                let _ = window.set_decorations(false);
                // Baseline logical 100% renders at 1.1x physical scale (matching previous 110% comfort scale).
                let _ = window.set_zoom(1.1);
                let icon_window = window.clone();
                let icon_bytes = channel_icon_bytes(channel);
                tauri::async_runtime::spawn(async move {
                    if let Ok(Ok(icon)) = tokio::task::spawn_blocking(move || {
                        tauri::image::Image::from_bytes(icon_bytes)
                    })
                    .await
                    {
                        let _ = icon_window.set_icon(icon);
                    }
                });
            }

            // Safety net: reveal main even if the renderer errors out before signaling ready.
            let watchdog_handle = app.handle().clone();
            let watchdog_splash = Arc::clone(&splash_for_setup);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(SPLASH_SAFETY_TIMEOUT).await;
                if !watchdog_splash.is_revealed() {
                    reveal_main_and_close_splash(watchdog_handle, watchdog_splash, false).await;
                }
            });

            let startup_ms = startup_started.elapsed().as_secs_f64() * 1000.0;
            let _ = telemetry.record_duration(
                TelemetrySource::Backend,
                TelemetryDomain::Ipc,
                "desktop.startup",
                startup_ms,
                true,
                format!("Harpia Desktop initialized in {startup_ms:.2}ms"),
                serde_json::json!({ "channel": channel.as_str() }),
            );
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            harpia_rpc,
            harpia_binary_echo,
            harpia_binary_send,
            harpia_window_minimize,
            harpia_window_toggle_maximize,
            harpia_window_is_maximized,
            harpia_window_close,
            harpia_window_start_dragging,
            harpia_window_set_zoom,
            harpia_splash_stage,
            harpia_app_ready,
            harpia_pick_folder,
            harpia_pick_file,
            harpia_open_in_file_manager,
            harpia_open_in_external_editor,
            harpia_open_path,
            harpia_open_url,
            harpia_send_notification,
            harpia_clipboard_read_image,
            harpia_app_info,
            harpia_cli_status,
            harpia_cli_install,
            harpia_cli_remove,
            harpia_list_system_fonts,
            harpia_app_quit
        ])
        .build(context);

    match app {
        Ok(instance) => instance.run(move |_, event| match event {
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit => {
                cleanup_desktop_runtime(&exit_runtime, &exit_cleaned_up);
            }
            _ => {}
        }),
        Err(err) => {
            eprintln!("failed to launch Harpia Desktop: {err}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splash_reveal_is_idempotent() {
        let ctrl = SplashController::with_start(Instant::now());
        assert!(!ctrl.is_revealed());
        assert!(ctrl.claim_reveal());
        assert!(ctrl.is_revealed());
        assert!(!ctrl.claim_reveal());
    }

    #[test]
    fn splash_enforces_min_display_beat_unless_reduced_motion() {
        let start = Instant::now();
        let ctrl = SplashController::with_start(start);

        let early = start + Duration::from_millis(120);
        assert_eq!(
            ctrl.remaining_min_display(early, false),
            SPLASH_MIN_DISPLAY - Duration::from_millis(120)
        );
        assert_eq!(ctrl.remaining_min_display(early, true), Duration::ZERO);

        let late = start + SPLASH_MIN_DISPLAY + Duration::from_millis(50);
        assert_eq!(ctrl.remaining_min_display(late, false), Duration::ZERO);
    }
}
