use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

fn query_host() -> Result<String, String> {
    let port = env::var("RELAY_SPIKE_PORT").map_err(|_| "mock host unavailable")?
        .parse::<u16>().map_err(|_| "invalid mock port")?;
    let token = env::var("RELAY_SPIKE_TOKEN").map_err(|_| "mock host unavailable")?;
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid mock credential".into());
    }
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let timeout = Duration::from_secs(2);
    let mut stream = TcpStream::connect_timeout(&address, timeout).map_err(|_| "mock host disconnected")?;
    stream.set_read_timeout(Some(timeout)).map_err(|_| "mock timeout setup failed")?;
    stream.set_write_timeout(Some(timeout)).map_err(|_| "mock timeout setup failed")?;
    let mut frame = serde_json::to_vec(&serde_json::json!({"operation":"snapshot","token":token})).map_err(|_| "mock encode failed")?;
    frame.push(b'\n');
    stream.write_all(&frame).map_err(|_| "mock write failed")?;
    let mut response = Vec::new();
    BufReader::new(stream.take(65537)).read_until(b'\n', &mut response).map_err(|_| "mock read failed")?;
    if response.is_empty() || response.len() > 65536 || response.last() != Some(&b'\n') {
        return Err("invalid mock response frame".into());
    }
    String::from_utf8(response).map_err(|_| "invalid mock response encoding".into())
}

#[tauri::command]
async fn snapshot() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(query_host).await.map_err(|_| "mock IPC task failed".to_string())?
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![snapshot])
        .run(tauri::generate_context!())
        .expect("prototype desktop failed");
}
