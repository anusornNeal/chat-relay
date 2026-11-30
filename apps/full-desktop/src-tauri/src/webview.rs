// Native presentation transport. No shell, arbitrary file or job-start API.
use serde_json::{json, Value};
use std::{
    env,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Emitter;
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::Semaphore,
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
async fn request(b: &Bootstrap, kind: &str, action: Option<String>, input: Value) -> Result<Value> {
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
#[tauri::command]
async fn presentation_snapshot(
    state: tauri::State<'_, Option<Arc<Bootstrap>>>,
    input: Option<Value>,
) -> std::result::Result<Value, String> {
    let b = state.as_ref().ok_or("host_unavailable")?;
    let _permit = b.snapshots.try_acquire().map_err(|_| "snapshot_busy")?;
    let reply = timeout(
        CONTROL_TIMEOUT,
        request(b, "snapshot", None, input.unwrap_or_else(|| json!({}))),
    )
    .await
    .map_err(|_| "snapshot_timeout")??;
    response(reply)
}
#[tauri::command]
async fn presentation_command(
    state: tauri::State<'_, Option<Arc<Bootstrap>>>,
    action: String,
    input: Value,
) -> std::result::Result<Value, String> {
    if ![
        "session.create",
        "session.resume",
        "session.new-attempt",
        "workspace.ensure",
        "job.output",
        "job.cancel",
    ]
    .contains(&action.as_str())
    {
        return Err("full_presentation_permission_denied".into());
    }
    if !input.is_object() {
        return Err("full_invalid_presentation_input".into());
    }
    let b = state.as_ref().ok_or("host_unavailable")?;
    let _permit = b.commands.try_acquire().map_err(|_| "command_busy")?;
    let reply = timeout(COMMAND_TIMEOUT, request(b, "command", Some(action), input))
        .await
        .map_err(|_| "full_outcome_unknown")??;
    response(reply)
}
async fn subscribe(b: &Bootstrap, app: &tauri::AppHandle) -> Result<()> {
    let mut io = timeout(CONTROL_TIMEOUT, async {
        let mut io = authenticated(b).await?;
        send(
            &mut io,
            json!({"kind":"subscribe","ownerEpoch":b.epoch,"requestId":"subscribe"}),
        )
        .await?;
        let ack = read(&mut io).await?;
        if ack["kind"] != "subscribed"
            || ack["ownerEpoch"] != b.epoch
            || ack["requestId"] != "subscribe"
        {
            return Err("invalid_subscription");
        }
        Ok(io)
    })
    .await
    .map_err(|_| "subscribe_timeout")??;
    app.emit("presentation-connected", ())
        .map_err(|_| "event_delivery_failed")?;
    loop {
        let value = read(&mut io).await?;
        if value["kind"] != "events"
            || value["ownerEpoch"] != b.epoch
            || value["consumerId"] != b.consumer
        {
            return Err("invalid_event");
        }
        app.emit("presentation-events", value)
            .map_err(|_| "event_delivery_failed")?;
    }
}
pub fn run() {
    let bootstrap = bootstrap().ok().map(Arc::new);
    tauri::Builder::default()
        .manage(bootstrap.clone())
        .setup(move |app| {
            if let Some(b) = bootstrap.clone() {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let mut backoff = 250;
                    loop {
                        let _ = subscribe(&b, &handle).await;
                        let _ = handle.emit("presentation-disconnected", ());
                        sleep(Duration::from_millis(backoff)).await;
                        backoff = (backoff * 2).min(30_000);
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            presentation_snapshot,
            presentation_command
        ])
        .run(tauri::generate_context!())
        .expect("desktop shell failed");
}
