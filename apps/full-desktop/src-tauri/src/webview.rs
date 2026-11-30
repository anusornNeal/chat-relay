// Fixed, authenticated presentation transport. Core remains the owner of every job.
use crate::lifecycle::{Lifecycle, Open};
use serde_json::{json, Value};
use std::{
    env,
    future::{poll_fn, Future},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    task::Poll,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, RunEvent, WebviewWindowBuilder, WindowEvent,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{watch, Semaphore},
    time::{sleep, timeout},
};
const MAX_FRAME: u64 = 65_536;
const CONTROL_TIMEOUT: Duration = Duration::from_secs(12);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(27);
type Result<T> = std::result::Result<T, &'static str>;
trait Ipc: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Ipc for T {}
type Connection = BufReader<Box<dyn Ipc>>;

struct Bootstrap {
    endpoint: String,
    token: String,
    epoch: String,
    consumer: String,
    snapshots: Semaphore,
    commands: Semaphore,
    // Retaining only the cursor prevents replayed Open events after reconnect.
    cursor: Mutex<Option<Value>>,
}
#[derive(Clone, Default)]
struct Placement {
    size: Option<tauri::PhysicalSize<u32>>,
    position: Option<tauri::PhysicalPosition<i32>>,
    maximized: bool,
}
struct Desktop {
    bootstrap: Option<Arc<Bootstrap>>,
    lifecycle: Mutex<Lifecycle>,
    placement: Mutex<Placement>,
    webview_directory: Option<PathBuf>,
    view_generation: watch::Sender<u64>,
    ui_ready: AtomicBool,
    quit_requested: AtomicBool,
    #[cfg(windows)]
    quit_prompt_active: AtomicBool,
}
fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|error| error.into_inner())
}
fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
fn bootstrap() -> Result<Bootstrap> {
    let endpoint = env::var("RELAY_FULL_PRESENTATION_ENDPOINT");
    let token = env::var("RELAY_FULL_PRESENTATION_TOKEN");
    let epoch = env::var("RELAY_FULL_PRESENTATION_EPOCH");
    for key in [
        "RELAY_FULL_PRESENTATION_ENDPOINT",
        "RELAY_FULL_PRESENTATION_TOKEN",
        "RELAY_FULL_PRESENTATION_EPOCH",
        // Legacy Win32 selection storage is replaced by scoped view metadata.
        "RELAY_FULL_PRESENTATION_STATE",
    ] {
        env::remove_var(key);
    }
    let (endpoint, token, epoch) = (
        endpoint.map_err(|_| "host_unavailable")?,
        token.map_err(|_| "host_unavailable")?,
        epoch.map_err(|_| "host_unavailable")?,
    );
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) || !valid_id(&epoch) {
        return Err("invalid_bootstrap");
    }
    #[cfg(windows)]
    if !endpoint
        .strip_prefix(r"\\.\pipe\chat-relay-full-")
        .is_some_and(valid_id)
    {
        return Err("invalid_endpoint");
    }
    #[cfg(unix)]
    if !std::path::Path::new(&endpoint).is_absolute()
        || endpoint.len() >= 100
        || !endpoint.ends_with(".sock")
    {
        return Err("invalid_endpoint");
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    Ok(Bootstrap {
        endpoint,
        token,
        epoch,
        consumer: format!("gui-{}-{stamp}", std::process::id()),
        snapshots: Semaphore::new(1),
        commands: Semaphore::new(1),
        cursor: Mutex::new(None),
    })
}
#[cfg(windows)]
async fn connect(endpoint: &str) -> Result<Box<dyn Ipc>> {
    use tokio::net::windows::named_pipe::ClientOptions;
    loop {
        match ClientOptions::new().open(endpoint) {
            Ok(client) => return Ok(Box::new(client)),
            Err(error) if error.raw_os_error() == Some(231) => {
                sleep(Duration::from_millis(30)).await
            }
            Err(_) => return Err("host_disconnected"),
        }
    }
}
#[cfg(unix)]
async fn connect(endpoint: &str) -> Result<Box<dyn Ipc>> {
    Ok(Box::new(
        tokio::net::UnixStream::connect(endpoint)
            .await
            .map_err(|_| "host_disconnected")?,
    ))
}
async fn send(io: &mut Connection, value: Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(&value).map_err(|_| "frame_encode")?;
    if bytes.len() as u64 >= MAX_FRAME {
        return Err("frame_too_large");
    }
    bytes.push(b'\n');
    io.get_mut()
        .write_all(&bytes)
        .await
        .map_err(|_| "host_disconnected")
}
async fn read(io: &mut Connection) -> Result<Value> {
    let mut bytes = Vec::new();
    io.take(MAX_FRAME + 1)
        .read_until(b'\n', &mut bytes)
        .await
        .map_err(|_| "host_disconnected")?;
    if bytes.len() as u64 > MAX_FRAME || bytes.last() != Some(&b'\n') {
        return Err("invalid_frame");
    }
    serde_json::from_slice(&bytes).map_err(|_| "invalid_frame")
}
async fn authenticated(b: &Bootstrap) -> Result<Connection> {
    let mut io = BufReader::new(connect(&b.endpoint).await?);
    send(
        &mut io,
        json!({"kind":"authenticate","ownerEpoch":b.epoch,"token":b.token,"consumerId":b.consumer}),
    )
    .await?;
    let reply = read(&mut io).await?;
    if reply["kind"] != "authenticated"
        || reply["ownerEpoch"] != b.epoch
        || reply["consumerId"] != b.consumer
    {
        return Err("invalid_auth_response");
    }
    Ok(io)
}
async fn request(b: &Bootstrap, kind: &str, action: Option<&str>, input: Value) -> Result<Value> {
    let mut io = authenticated(b).await?;
    send(
        &mut io,
        json!({"kind":kind,"ownerEpoch":b.epoch,"requestId":kind,"action":action,"input":input}),
    )
    .await?;
    let reply = read(&mut io).await?;
    if reply["kind"] != kind || reply["ownerEpoch"] != b.epoch || reply["requestId"] != kind {
        return Err("invalid_response");
    }
    Ok(reply)
}
fn response(reply: Value) -> std::result::Result<Value, String> {
    if reply["ok"] == false {
        let code = reply["error"]
            .as_str()
            .filter(|s| {
                s.len() <= 100
                    && s.starts_with("full_")
                    && s.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            })
            .unwrap_or("full_presentation_failed");
        return Err(code.to_owned());
    }
    if !reply["value"].is_object() {
        return Err("invalid_response".into());
    }
    Ok(reply["value"].clone())
}
fn command_input(action: &str, input: &Value) -> bool {
    let Some(fields) = input.as_object() else {
        return false;
    };
    let exact = |names: &[&str]| {
        fields.len() == names.len() && names.iter().all(|name| fields.contains_key(*name))
    };
    let has_id = |name: &str| input[name].as_str().is_some_and(valid_id);
    match action {
        "agent.quit" => exact(&["confirmed"]) && input["confirmed"] == true,
        "job.output" => {
            exact(&["taskSessionId", "jobId", "afterSeq"])
                && has_id("taskSessionId")
                && has_id("jobId")
                && input["afterSeq"].as_u64().is_some()
        }
        "changes.list" => exact(&["taskSessionId"]) && has_id("taskSessionId"),
        "changes.diff" => {
            exact(&["taskSessionId", "relativePath"])
                && has_id("taskSessionId")
                && input["relativePath"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 4096 && !s.contains('\0'))
        }
        _ => false,
    }
}
async fn command(b: &Bootstrap, action: &str, input: Value) -> std::result::Result<Value, String> {
    if !["job.output", "changes.list", "changes.diff", "agent.quit"].contains(&action) {
        return Err("full_presentation_permission_denied".into());
    }
    if !command_input(action, &input) {
        return Err("full_invalid_presentation_input".into());
    }
    // A previous WebView may have been destroyed while its IPC was settling.
    // Wait for that physical request instead of making the recreated UI fail.
    let _permit = timeout(COMMAND_TIMEOUT, b.commands.acquire())
        .await
        .map_err(|_| "command_busy")?
        .map_err(|_| "host_unavailable")?;
    let reply = timeout(COMMAND_TIMEOUT, request(b, "command", Some(action), input))
        .await
        .map_err(|_| "full_outcome_unknown")??;
    response(reply)
}
async fn view_read<T>(
    state: &Desktop,
    work: impl Future<Output = std::result::Result<T, String>>,
) -> std::result::Result<T, String> {
    let mut generation = state.view_generation.subscribe();
    if !lock(&state.lifecycle).accepts_reads() {
        return Err("full_view_closed".into());
    }
    let mut closed = std::pin::pin!(generation.changed());
    let mut work = std::pin::pin!(work);
    poll_fn(|context| {
        if closed.as_mut().poll(context).is_ready() {
            return Poll::Ready(Err("full_view_closed".into()));
        }
        work.as_mut().poll(context)
    })
    .await
}
fn desktop(app: &tauri::AppHandle) -> Arc<Desktop> {
    app.state::<Arc<Desktop>>().inner().clone()
}
fn emit_if_visible(app: &tauri::AppHandle, event: &str, payload: Value) {
    // No WebView means no rendering, JS timers or snapshot invalidation work.
    if lock(&desktop(app).lifecycle).visible() {
        let _ = app.emit_to("main", event, payload);
    }
}
fn stop_monitor(app: &tauri::AppHandle) {
    lock(&desktop(app).lifecycle).exit();
    app.exit(0);
}
#[tauri::command]
async fn presentation_snapshot(
    state: tauri::State<'_, Arc<Desktop>>,
    input: Option<Value>,
) -> std::result::Result<Value, String> {
    let b = state.bootstrap.as_ref().ok_or("host_unavailable")?;
    view_read(&state, async {
        let _permit = timeout(CONTROL_TIMEOUT, b.snapshots.acquire())
            .await
            .map_err(|_| "snapshot_busy")?
            .map_err(|_| "host_unavailable")?;
        let reply = timeout(
            CONTROL_TIMEOUT,
            request(b, "snapshot", None, input.unwrap_or_else(|| json!({}))),
        )
        .await
        .map_err(|_| "snapshot_timeout")??;
        response(reply)
    })
    .await
}
#[tauri::command]
async fn presentation_command(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<Desktop>>,
    action: String,
    input: Value,
) -> std::result::Result<Value, String> {
    let b = state.bootstrap.as_ref().ok_or("host_unavailable")?;
    let result = if action == "agent.quit" {
        // Explicit confirmed shutdown survives a concurrent window close.
        command(b, &action, input).await?
    } else {
        view_read(&state, command(b, &action, input)).await?
    };
    if action == "agent.quit" && result["acknowledged"] == true {
        stop_monitor(&app);
    }
    Ok(result)
}
#[tauri::command]
fn presentation_window_ready(state: tauri::State<'_, Arc<Desktop>>) -> Value {
    state.ui_ready.store(true, Ordering::Release);
    json!({"quitRequested":state.quit_requested.swap(false, Ordering::AcqRel)})
}
fn open_monitor(app: &tauri::AppHandle) {
    let state = desktop(app);
    let action = lock(&state.lifecycle).open();
    if action == Open::Deferred {
        return;
    }
    let app = app.clone();
    // WebView2 construction must never block a synchronous event handler.
    // Only one creation is admitted; explicit Open during Close waits for Destroyed.
    std::thread::spawn(move || {
        if action == Open::Focus {
            if !lock(&state.lifecycle).visible() {
                return;
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            return;
        }
        let build = || -> tauri::Result<tauri::WebviewWindow> {
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|config| config.label == "main")
                .expect("main window configuration");
            let mut builder = WebviewWindowBuilder::from_config(&app, config)?
                .visible(false)
                .theme(Some(tauri::Theme::Dark))
                .on_navigation(|url| {
                    url.scheme() == "tauri"
                        || (matches!(url.scheme(), "http" | "https")
                            && url.host_str() == Some("tauri.localhost"))
                })
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .on_download(|_, _| false);
            if let Some(directory) = &state.webview_directory {
                builder = builder.data_directory(directory.clone());
            }
            #[cfg(windows)]
            {
                builder = builder.window_classname("ChatRelayFullWebview");
            }
            builder.build()
        };
        match build() {
            Ok(window) => {
                let placement = lock(&state.placement).clone();
                if let Some(size) = placement.size {
                    let _ = window.set_size(size);
                }
                if let Some(position) = placement.position {
                    let _ = window.set_position(position);
                }
                if placement.maximized {
                    let _ = window.maximize();
                }
                let show = lock(&state.lifecycle).opened();
                if show {
                    let _ = window.show();
                    let _ = window.set_focus();
                } else if lock(&state.lifecycle).exiting() {
                    let _ = window.destroy();
                }
            }
            Err(_) => {
                lock(&state.lifecycle).open_failed();
                #[cfg(windows)]
                windows_notice(&app, "The monitor could not open. Choose Open Chat Relay from the tray to try again.");
            }
        }
    });
}
#[cfg(windows)]
fn windows_message(app: &tauri::AppHandle, title: &str, text: &str, flags: u32) -> i32 {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(owner: isize, text: *const u16, title: *const u16, flags: u32) -> i32;
    }
    let owner = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
        .map(|handle| handle.0 as isize)
        .unwrap_or(0);
    let text: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    let title: Vec<u16> = title.encode_utf16().chain(Some(0)).collect();
    unsafe { MessageBoxW(owner, text.as_ptr(), title.as_ptr(), flags) }
}
#[cfg(windows)]
fn windows_notice(app: &tauri::AppHandle, text: &str) {
    let _ = windows_message(app, "Chat Relay", text, 0x0002_0030);
}
fn request_quit(app: &tauri::AppHandle) {
    let state = desktop(app);
    if lock(&state.lifecycle).exiting() {
        return;
    }
    #[cfg(windows)]
    {
        if state.quit_prompt_active.swap(true, Ordering::AcqRel) {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let prompt_app = app.clone();
            let confirmed = tauri::async_runtime::spawn_blocking(move || {
                // OK / Cancel, warning icon, Cancel selected by default. No task mutation.
                windows_message(
                    &prompt_app,
                    "Quit Chat Relay",
                    "Quit Chat Relay? Active work will be stopped.",
                    0x0002_0131,
                ) == 1
            })
            .await
            .unwrap_or(false);
            if confirmed {
                let result = match state.bootstrap.as_ref() {
                    Some(b) => command(b, "agent.quit", json!({"confirmed":true})).await,
                    None => Err("host_unavailable".into()),
                };
                match result {
                    Ok(value) if value["acknowledged"] == true => stop_monitor(&app),
                    _ => {
                        let notice_app = app.clone();
                        let _ = tauri::async_runtime::spawn_blocking(move || {
                            windows_notice(&notice_app, "Chat Relay has not confirmed it stopped. Check the connection, then try Quit again.");
                        }).await;
                    }
                }
            }
            state.quit_prompt_active.store(false, Ordering::Release);
        });
    }
    #[cfg(not(windows))]
    {
        if state.ui_ready.load(Ordering::Acquire) && app.get_webview_window("main").is_some() {
            let _ = app.emit_to("main", "presentation-quit-requested", ());
        } else {
            // Recreated pages register listeners before their ready handshake.
            state.quit_requested.store(true, Ordering::Release);
        }
        open_monitor(app);
    }
}
async fn subscribe(b: &Bootstrap, app: &tauri::AppHandle) -> Result<()> {
    let cursor = lock(&b.cursor).clone();
    let mut io = timeout(CONTROL_TIMEOUT, async {
        let mut io = authenticated(b).await?;
        send(&mut io, json!({"kind":"subscribe","ownerEpoch":b.epoch,"requestId":"subscribe","cursor":cursor})).await?;
        let ack = read(&mut io).await?;
        if ack["kind"] != "subscribed" || ack["ownerEpoch"] != b.epoch || ack["requestId"] != "subscribe" {
            return Err("invalid_subscription");
        }
        Ok(io)
    }).await.map_err(|_| "subscribe_timeout")??;
    emit_if_visible(app, "presentation-connected", json!(null));
    loop {
        let value = read(&mut io).await?;
        if value["kind"] != "events"
            || value["ownerEpoch"] != b.epoch
            || value["consumerId"] != b.consumer
            || value["cursor"]["producerEpoch"] != b.epoch
            || value["cursor"]["consumerId"] != b.consumer
            || value["cursor"]["sequence"].as_u64().is_none()
        {
            return Err("invalid_event");
        }
        let sequence = value["cursor"]["sequence"].as_u64().unwrap_or(0);
        let previous = lock(&b.cursor)
            .as_ref()
            .and_then(|cursor| cursor["sequence"].as_u64());
        if previous.is_some_and(|previous| sequence <= previous) {
            continue;
        }
        *lock(&b.cursor) = Some(value["cursor"].clone());
        if value["events"].as_array().is_some_and(|events| {
            events
                .iter()
                .any(|event| event["action"] == "presentation.open")
        }) {
            open_monitor(app);
        }
        emit_if_visible(app, "presentation-events", value);
    }
}
pub fn run() {
    let state = Arc::new(Desktop {
        bootstrap: bootstrap().ok().map(Arc::new),
        lifecycle: Mutex::new(Lifecycle::default()),
        placement: Mutex::new(Placement::default()),
        webview_directory: env::var_os("WEBVIEW2_USER_DATA_FOLDER")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute()),
        view_generation: watch::channel(0).0,
        ui_ready: AtomicBool::new(false),
        quit_requested: AtomicBool::new(false),
        #[cfg(windows)]
        quit_prompt_active: AtomicBool::new(false),
    });
    tauri::Builder::default()
        .manage(state.clone())
        .setup(move |app| {
            let open = MenuItem::with_id(app, "open", "Open Chat Relay", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit Chat Relay", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::with_id("relay")
                .tooltip("Chat Relay")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => open_monitor(app),
                    "quit" => request_quit(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        open_monitor(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            open_monitor(app.handle());
            if let Some(b) = state.bootstrap.clone() {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let mut backoff = 250;
                    loop {
                        if lock(&desktop(&handle).lifecycle).exiting() {
                            break;
                        }
                        let started = Instant::now();
                        let _ = subscribe(&b, &handle).await;
                        emit_if_visible(&handle, "presentation-disconnected", json!(null));
                        if started.elapsed() >= Duration::from_secs(10) {
                            backoff = 250;
                        }
                        sleep(Duration::from_millis(backoff)).await;
                        backoff = (backoff * 2).min(30_000);
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let app = window.app_handle();
            let state = desktop(app);
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if lock(&state.lifecycle).exiting() {
                        return;
                    }
                    api.prevent_close();
                    if !lock(&state.lifecycle).close() {
                        return;
                    }
                    state.ui_ready.store(false, Ordering::Release);
                    // Drop pending UI-only sockets, waits and permits; Core work is untouched.
                    state
                        .view_generation
                        .send_modify(|generation| *generation = generation.wrapping_add(1));
                    let maximized = window.is_maximized().unwrap_or(false);
                    let mut placement = lock(&state.placement);
                    placement.maximized = maximized;
                    if !maximized {
                        placement.size = window.inner_size().ok();
                        placement.position = window.outer_position().ok();
                    }
                    drop(placement);
                    let _ = window.hide();
                    // Destroy, rather than hide, releases the renderer and its entire Svelte tree.
                    if window.destroy().is_err() {
                        lock(&state.lifecycle).close_failed();
                        let _ = window.show();
                        emit_if_visible(app, "presentation-connected", json!(null));
                    }
                }
                WindowEvent::Destroyed => {
                    state.ui_ready.store(false, Ordering::Release);
                    let reopen = lock(&state.lifecycle).destroyed();
                    state
                        .view_generation
                        .send_modify(|generation| *generation = generation.wrapping_add(1));
                    if reopen {
                        open_monitor(app);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            presentation_snapshot,
            presentation_command,
            presentation_window_ready
        ])
        .build(tauri::generate_context!())
        .expect("desktop shell failed")
        .run(|app, event| {
            if let RunEvent::ExitRequested { api, .. } = event {
                if !lock(&desktop(app).lifecycle).exiting() {
                    api.prevent_exit();
                }
            }
        });
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn closing_view_drops_pending_read_resources() {
        struct Release(Arc<AtomicBool>);
        impl Drop for Release {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }
        tauri::async_runtime::block_on(async {
            let mut lifecycle = Lifecycle::default();
            lifecycle.open();
            lifecycle.opened();
            let state = Arc::new(Desktop {
                bootstrap: None,
                lifecycle: Mutex::new(lifecycle),
                placement: Mutex::new(Placement::default()),
                webview_directory: None,
                view_generation: watch::channel(0).0,
                ui_ready: AtomicBool::new(true),
                quit_requested: AtomicBool::new(false),
                #[cfg(windows)]
                quit_prompt_active: AtomicBool::new(false),
            });
            let released = Arc::new(AtomicBool::new(false));
            let task_state = state.clone();
            let task_released = released.clone();
            let (started, ready) = tokio::sync::oneshot::channel();
            let read = tauri::async_runtime::spawn(async move {
                view_read(&task_state, async move {
                    let _resource = Release(task_released);
                    let _ = started.send(());
                    std::future::pending::<std::result::Result<(), String>>().await
                })
                .await
            });
            ready.await.unwrap();
            lock(&state.lifecycle).close();
            state
                .view_generation
                .send_modify(|generation| *generation += 1);
            assert_eq!(read.await.unwrap().unwrap_err(), "full_view_closed");
            assert!(
                released.load(Ordering::Acquire),
                "closing drops the actual read future and its resources"
            );
        });
    }
    #[test]
    fn native_command_surface_rejects_task_mutations_and_extra_fields() {
        for action in [
            "session.create",
            "session.resume",
            "job.cancel",
            "workspace.ensure",
        ] {
            assert!(!command_input(action, &json!({})));
        }
        assert!(command_input(
            "changes.list",
            &json!({"taskSessionId":"task-1"})
        ));
        assert!(command_input(
            "changes.diff",
            &json!({"taskSessionId":"task-1","relativePath":"src/App.svelte"})
        ));
        assert!(!command_input(
            "changes.diff",
            &json!({"taskSessionId":"task-1","relativePath":"src/App.svelte","command":"run"})
        ));
        assert!(!command_input(
            "changes.diff",
            &json!({"taskSessionId":"task-1","relativePath":"bad\0path"})
        ));
        assert!(!command_input("agent.quit", &json!({"confirmed":false})));
        assert!(command_input("agent.quit", &json!({"confirmed":true})));
    }
}
