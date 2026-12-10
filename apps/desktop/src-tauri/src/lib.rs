use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use harpia_core::{HarpiaRuntime, resolve_instance_dir};
use harpia_protocol::{AppChannel, BinaryFrame, BinaryOpcode, RpcRequest, RpcResponse};
use harpia_pty::{FIRST_PTY_CHANNEL_ID, PtyStreamEvent};
use tauri::{Emitter, Manager, State, WindowEvent};

const SPLASH_MIN_DISPLAY: Duration = Duration::from_millis(520);
const SPLASH_EXIT_FADE: Duration = Duration::from_millis(140);
const MAIN_REVEAL_SETTLE: Duration = Duration::from_millis(35);
const SPLASH_SAFETY_TIMEOUT: Duration = Duration::from_secs(8);

struct SplashController {
    started_at: Instant,
    revealed: AtomicBool,
}

impl SplashController {
    fn new() -> Self {
        Self::with_start(Instant::now())
    }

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
        let _ = splash.eval("document.getElementById('splash-stage')?.classList.add('exiting');");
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

const ICON_PROD_PNG: &[u8] = include_bytes!("../icons/prod/icon.png");
const ICON_PREVIEW_PNG: &[u8] = include_bytes!("../icons/preview/icon.png");
const ICON_DEV_PNG: &[u8] = include_bytes!("../icons/dev/icon.png");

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

pub fn run() {
    let splash = Arc::new(SplashController::new());
    let splash_for_setup = Arc::clone(&splash);
    let splash_for_window_event = Arc::clone(&splash);

    let app = tauri::Builder::default()
        .on_window_event(move |window, event| {
            // Closing the splash manually before main appears exits instead of stranding hidden main.
            if window.label() == "splash"
                && matches!(event, WindowEvent::CloseRequested { .. })
                && !splash_for_window_event.is_revealed()
            {
                window.app_handle().exit(0);
            }
        })
        .setup(move |app| {
            let bundle_id = app.config().identifier.as_str();
            let channel =
                AppChannel::from_identifier(bundle_id).unwrap_or_else(AppChannel::from_env);
            let instance_dir = resolve_instance_dir(channel);
            let runtime = Arc::new(HarpiaRuntime::new(channel, instance_dir));
            let window_title = channel.identity().product_name;

            // Bridge runtime push events to Tauri frontend listeners.
            let mut event_rx = runtime.subscribe_events();
            let event_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match event_rx.recv().await {
                        Ok(evt) => {
                            let _ = event_handle.emit("harpia://event", &evt);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            // Bridge PTY binary output frames to Tauri frontend binary subscribers.
            let mut pty_rx = runtime.pty().subscribe();
            let pty_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match pty_rx.recv().await {
                        Ok(PtyStreamEvent::Data { pty_id, data, .. }) => {
                            let encoded = BinaryFrame::data(pty_id, data).encode();
                            let _ = pty_handle.emit("harpia://binary", encoded);
                        }
                        Ok(PtyStreamEvent::Exit { pty_id, .. }) => {
                            let encoded = BinaryFrame::close(pty_id).encode();
                            let _ = pty_handle.emit("harpia://binary", encoded);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });

            app.manage(DesktopState {
                runtime,
                splash: Arc::clone(&splash_for_setup),
            });

            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title(&window_title);
                let icon_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let decoded = tokio::task::spawn_blocking(move || {
                        tauri::image::Image::from_bytes(channel_icon_bytes(channel))
                            .ok()
                            .map(|img| img.to_owned())
                    })
                    .await
                    .ok()
                    .flatten();
                    if let (Some(icon), Some(main_win)) =
                        (decoded, icon_handle.get_webview_window("main"))
                    {
                        let _ = main_win.set_icon(icon);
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
            harpia_app_ready
        ])
        .build(tauri::generate_context!());

    match app {
        Ok(instance) => instance.run(|_, _| {}),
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
        let ctrl = SplashController::new();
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
