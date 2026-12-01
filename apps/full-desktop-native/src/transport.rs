// Fixed, authenticated presentation transport. Core remains the owner of every job.

use serde_json::{json, Value};
use std::{
    env,
    sync::{Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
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

pub struct Bootstrap {
    endpoint: String,
    token: String,
    epoch: String,
    consumer: String,
    snapshots: Semaphore,
    commands: Semaphore,
    // Retaining only the cursor prevents replayed Open events after reconnect.
    cursor: Mutex<Option<Value>>,
}
fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(|error| error.into_inner())
}
pub fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
pub fn bootstrap() -> Result<Bootstrap> {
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
        "activity.detail" => exact(&["activityId"]) && has_id("activityId"),
        "activity.diff" => {
            exact(&["activityId", "fileId"])
                && has_id("activityId")
                && input["fileId"].as_str().is_some_and(|s| {
                    s.parse::<u8>()
                        .ok()
                        .is_some_and(|n| n < 20 && n.to_string() == s)
                })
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
pub async fn command(
    b: &Bootstrap,
    action: &str,
    input: Value,
) -> std::result::Result<Value, String> {
    if ![
        "job.output",
        "changes.list",
        "changes.diff",
        "activity.detail",
        "activity.diff",
        "agent.quit",
    ]
    .contains(&action)
    {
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

pub async fn snapshot(b: &Bootstrap, input: Value) -> std::result::Result<Value, String> {
    let _permit = timeout(CONTROL_TIMEOUT, b.snapshots.acquire())
        .await
        .map_err(|_| "snapshot_busy")?
        .map_err(|_| "host_unavailable")?;
    let value = response(
        timeout(CONTROL_TIMEOUT, request(b, "snapshot", None, input))
            .await
            .map_err(|_| "snapshot_timeout")??,
    )?;
    if value["apiVersion"] != 1
        || value["ownerEpoch"] != b.epoch
        || value["cursor"]["producerEpoch"] != b.epoch
        || value["cursor"]["consumerId"] != b.consumer
        || value["cursor"]["sequence"].as_u64().is_none()
    {
        return Err("invalid_snapshot".into());
    }
    Ok(value)
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    Connected,
    Changed,
    Open,
}
pub async fn subscribe(b: &Bootstrap, mut emit: impl FnMut(Event)) -> Result<()> {
    let cursor = lock(&b.cursor).clone();
    let mut io = timeout(CONTROL_TIMEOUT, async {
        let mut io = authenticated(b).await?;
        send(&mut io,json!({"kind":"subscribe","ownerEpoch":b.epoch,"requestId":"subscribe","cursor":cursor})).await?;
        let ack=read(&mut io).await?;
        if ack["kind"]!="subscribed" || ack["ownerEpoch"]!=b.epoch || ack["requestId"]!="subscribe" { return Err("invalid_subscription"); }
        Ok(io)
    }).await.map_err(|_|"subscribe_timeout")??;
    emit(Event::Connected);
    loop {
        let value = read(&mut io).await?;
        if value["kind"] != "events"
            || value["ownerEpoch"] != b.epoch
            || value["consumerId"] != b.consumer
            || value["cursor"]["producerEpoch"] != b.epoch
            || value["cursor"]["consumerId"] != b.consumer
        {
            return Err("invalid_event");
        }
        let sequence = value["cursor"]["sequence"]
            .as_u64()
            .ok_or("invalid_event")?;
        {
            let mut previous = lock(&b.cursor);
            if previous
                .as_ref()
                .and_then(|v| v["sequence"].as_u64())
                .is_some_and(|v| v >= sequence)
            {
                continue;
            }
            *previous = Some(value["cursor"].clone());
        }
        if value["events"].as_array().is_some_and(|events| {
            events
                .iter()
                .any(|event| event["action"] == "presentation.open")
        }) {
            emit(Event::Open);
        }
        emit(Event::Changed);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn allowlist_rejects_mutation_and_requires_confirmation() {
        assert!(!command_input(
            "job.cancel",
            &json!({"taskSessionId":"a","jobId":"b"})
        ));
        assert!(!command_input("agent.quit", &json!({"confirmed":false})));
        assert!(command_input("agent.quit", &json!({"confirmed":true})));
        assert!(command_input(
            "changes.diff",
            &json!({"taskSessionId":"a","relativePath":"src/a.rs"})
        ));
        assert!(!command_input(
            "changes.diff",
            &json!({"taskSessionId":"a","relativePath":"src/a.rs","command":"x"})
        ));
    }
}
