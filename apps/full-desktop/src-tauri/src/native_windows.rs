// Windows companion uses standard Win32 controls to avoid a separate browser
// process tree. It shares the authenticated presentation contract with Tauri.
// No session store, shell, file operation or job ownership lives in this UI.
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::HashMap,
    env,
    ffi::c_void,
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::io::AsRawHandle,
    path::PathBuf,
    ptr::{null, null_mut},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, SyncSender},
        Arc,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
type H = isize;
type Result<T> = std::result::Result<T, String>;
const MAX_FRAME: usize = 65_536;
const WM_DELIVERY: u32 = 0x8001;
const WM_INVALIDATE: u32 = 0x8002;
const WM_TRAY: u32 = 0x8003;
const WM_QUIT_MONITOR: u32 = 0x8004;
const WM_SHOW_MONITOR: u32 = 0x8005;
const WS_CHILD: u32 = 0x40000000;
const WS_VISIBLE: u32 = 0x10000000;
const WS_TABSTOP: u32 = 0x10000;
const WS_VSCROLL: u32 = 0x200000;
const GWLP_USERDATA: i32 = -21;
const LB_ADDSTRING: u32 = 0x180;
const LB_RESETCONTENT: u32 = 0x184;
const LB_SETCURSEL: u32 = 0x186;
const LB_GETCURSEL: u32 = 0x188;
const CB_ADDSTRING: u32 = 0x143;
const CB_GETCURSEL: u32 = 0x147;
const CB_SETCURSEL: u32 = 0x14e;
#[repr(C)]
struct Point {
    x: i32,
    y: i32,
}
#[repr(C)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}
#[repr(C)]
struct MinMaxInfo {
    reserved: Point,
    max_size: Point,
    max_position: Point,
    min_track: Point,
    max_track: Point,
}
#[repr(C)]
struct Msg {
    hwnd: H,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    pt: Point,
    private: u32,
}
#[repr(C)]
struct WndClass {
    style: u32,
    proc: Option<unsafe extern "system" fn(H, u32, usize, isize) -> isize>,
    cls_extra: i32,
    wnd_extra: i32,
    instance: H,
    icon: H,
    cursor: H,
    background: H,
    menu: *const u16,
    name: *const u16,
}
#[link(name = "user32")]
extern "system" {
    fn RegisterClassW(value: *const WndClass) -> u16;
    fn CreateWindowExW(
        ex: u32,
        class: *const u16,
        title: *const u16,
        style: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        parent: H,
        menu: H,
        instance: H,
        param: *mut c_void,
    ) -> H;
    fn DefWindowProcW(hwnd: H, msg: u32, w: usize, l: isize) -> isize;
    fn GetMessageW(msg: *mut Msg, hwnd: H, min: u32, max: u32) -> i32;
    fn TranslateMessage(msg: *const Msg) -> i32;
    fn DispatchMessageW(msg: *const Msg) -> isize;
    fn IsDialogMessageW(hwnd: H, msg: *mut Msg) -> i32;
    fn ShowWindow(hwnd: H, cmd: i32) -> i32;
    fn UpdateWindow(hwnd: H) -> i32;
    fn DestroyWindow(hwnd: H) -> i32;
    fn PostQuitMessage(code: i32);
    fn PostMessageW(hwnd: H, msg: u32, w: usize, l: isize) -> i32;
    fn SendMessageW(hwnd: H, msg: u32, w: usize, l: isize) -> isize;
    fn SetWindowLongPtrW(hwnd: H, index: i32, value: isize) -> isize;
    fn GetWindowLongPtrW(hwnd: H, index: i32) -> isize;
    fn GetClientRect(hwnd: H, rect: *mut Rect) -> i32;
    fn MoveWindow(hwnd: H, x: i32, y: i32, w: i32, h: i32, repaint: i32) -> i32;
    fn SetWindowTextW(hwnd: H, text: *const u16) -> i32;
    fn GetWindowTextW(hwnd: H, text: *mut u16, max: i32) -> i32;
    fn GetWindowTextLengthW(hwnd: H) -> i32;
    fn EnableWindow(hwnd: H, enabled: i32) -> i32;
    fn GetKeyState(key: i32) -> i16;
    fn LoadCursorW(instance: H, name: *const u16) -> H;
    fn InvalidateRect(hwnd: H, rect: *const Rect, erase: i32) -> i32;
    fn SetTimer(hwnd: H, id: usize, ms: u32, callback: *const c_void) -> usize;
    fn KillTimer(hwnd: H, id: usize) -> i32;
    fn MessageBoxW(hwnd: H, text: *const u16, title: *const u16, kind: u32) -> i32;
    fn LoadIconW(instance: H, name: *const u16) -> H;
    fn SetForegroundWindow(hwnd: H) -> i32;
    fn CreatePopupMenu() -> H;
    fn AppendMenuW(menu: H, flags: u32, id: usize, label: *const u16) -> i32;
    fn TrackPopupMenu(
        menu: H,
        flags: u32,
        x: i32,
        y: i32,
        reserved: i32,
        hwnd: H,
        rect: *const Rect,
    ) -> i32;
    fn DestroyMenu(menu: H) -> i32;
    fn GetCursorPos(point: *mut Point) -> i32;
    fn RegisterWindowMessageW(name: *const u16) -> u32;
}
#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> H;
    fn ReadFile(
        handle: *mut c_void,
        buffer: *mut c_void,
        bytes: u32,
        read: *mut u32,
        overlapped: *mut c_void,
    ) -> i32;
    fn SetNamedPipeHandleState(
        handle: *mut c_void,
        mode: *const u32,
        collection: *const u32,
        timeout: *const u32,
    ) -> i32;
}
#[link(name = "gdi32")]
extern "system" {
    fn GetStockObject(index: i32) -> H;
    fn CreateSolidBrush(color: u32) -> H;
    fn SetTextColor(dc: H, color: u32) -> u32;
    fn SetBkColor(dc: H, color: u32) -> u32;
    fn SetDCBrushColor(dc: H, color: u32) -> u32;
    fn SetBkMode(dc: H, mode: i32) -> i32;
}
#[repr(C)]
struct NotifyIconData {
    size: u32,
    hwnd: H,
    id: u32,
    flags: u32,
    callback: u32,
    icon: H,
    tip: [u16; 128],
    state: u32,
    state_mask: u32,
    info: [u16; 256],
    version: u32,
    info_title: [u16; 64],
    info_flags: u32,
    guid: [u8; 16],
    balloon_icon: H,
}
#[link(name = "shell32")]
extern "system" {
    fn Shell_NotifyIconW(message: u32, data: *mut NotifyIconData) -> i32;
}
unsafe fn tray(hwnd: H, add: bool) -> bool {
    let mut data: NotifyIconData = std::mem::zeroed();
    data.size = std::mem::size_of::<NotifyIconData>() as u32;
    data.hwnd = hwnd;
    data.id = 1;
    data.flags = 7;
    data.callback = WM_TRAY;
    data.icon = LoadIconW(0, 32512usize as *const u16);
    for (slot, ch) in data
        .tip
        .iter_mut()
        .zip("Chat Relay - Local Agent".encode_utf16())
    {
        *slot = ch;
    }
    Shell_NotifyIconW(if add { 0 } else { 2 }, &mut data) != 0
}
unsafe fn show_monitor(hwnd: H) {
    ShowWindow(hwnd, 4); // SW_SHOWNOACTIVATE: reopen without interrupting other apps.
}
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}
fn id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}
fn key() -> String {
    format!(
        "gui-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    )
}
// Display hint only; the full ID remains the sole selection/authority key.
fn task_hint(task_id: &str) -> String {
    if task_id.len() <= 8 {
        return task_id.to_owned();
    }
    let suffix: String = task_id
        .chars()
        .rev()
        .take(8)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    let hash = task_id.bytes().fold(0x811c9dc5u32, |hash, byte| {
        (hash ^ byte as u32).wrapping_mul(0x01000193)
    });
    format!("…{}·{:08x}", suffix, hash)
}
fn value_str<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
fn message(error: &str) -> String {
    if error == "full_outcome_unknown" {
        "Outcome unknown. Refresh before retrying; the same request key is retained.".into()
    } else if error.starts_with("full_") && error.len() < 100 {
        error[5..].replace('_', " ")
    } else {
        "Host unavailable. Any displayed data is stale.".into()
    }
}
struct Bootstrap {
    endpoint: String,
    token: String,
    epoch: String,
    consumer: String,
    state_path: Option<PathBuf>,
}
fn bootstrap() -> Result<Bootstrap> {
    let endpoint = env::var("RELAY_FULL_PRESENTATION_ENDPOINT").unwrap_or_default();
    let token = env::var("RELAY_FULL_PRESENTATION_TOKEN").unwrap_or_default();
    let epoch = env::var("RELAY_FULL_PRESENTATION_EPOCH").unwrap_or_default();
    let state_path = env::var("RELAY_FULL_PRESENTATION_STATE")
        .ok()
        .map(PathBuf::from)
        .filter(|p| p.is_absolute());
    for k in [
        "RELAY_FULL_PRESENTATION_ENDPOINT",
        "RELAY_FULL_PRESENTATION_TOKEN",
        "RELAY_FULL_PRESENTATION_EPOCH",
        "RELAY_FULL_PRESENTATION_STATE",
    ] {
        env::remove_var(k);
    }
    if !endpoint
        .strip_prefix(r"\\.\pipe\chat-relay-full-")
        .is_some_and(id)
        || token.len() != 64
        || !token.bytes().all(|b| b.is_ascii_hexdigit())
        || !id(&epoch)
    {
        return Err("full_invalid_presentation_bootstrap".into());
    }
    Ok(Bootstrap {
        endpoint,
        token,
        epoch,
        consumer: key(),
        state_path,
    })
}
fn pipe_mode(file: &File, nowait: bool) -> Result<()> {
    let mode = if nowait { 1u32 } else { 0 };
    if unsafe { SetNamedPipeHandleState(file.as_raw_handle(), &mode, null(), null()) } == 0 {
        return Err("full_presentation_pipe_failed".into());
    }
    Ok(())
}
fn retryable(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(231) | Some(232))
        || error.kind() == io::ErrorKind::WouldBlock
}
fn open_pipe(b: &Bootstrap, deadline: Instant) -> Result<File> {
    loop {
        match OpenOptions::new().read(true).write(true).open(&b.endpoint) {
            Ok(f) => {
                pipe_mode(&f, true)?;
                return Ok(f);
            }
            Err(e) if e.raw_os_error() == Some(231) && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(15))
            }
            Err(_) => return Err("full_host_disconnected".into()),
        }
    }
}
fn write_frame(file: &mut File, value: &Value, deadline: Instant) -> Result<()> {
    let mut bytes =
        serde_json::to_vec(value).map_err(|_| "full_invalid_presentation_input".to_string())?;
    if bytes.len() + 1 > MAX_FRAME {
        return Err("full_frame_too_large".into());
    }
    bytes.push(b'\n');
    let mut offset = 0;
    while offset < bytes.len() {
        if Instant::now() >= deadline {
            return Err("full_outcome_unknown".into());
        }
        match file.write(&bytes[offset..]) {
            Ok(0) => thread::sleep(Duration::from_millis(10)),
            Ok(n) => offset += n,
            Err(e) if retryable(&e) => thread::sleep(Duration::from_millis(10)),
            Err(_) => return Err("full_host_disconnected".into()),
        }
    }
    Ok(())
}
// Rust's Windows File::read normalizes ERROR_NO_DATA on a nonblocking pipe
// to Ok(0). Use ReadFile here so an empty pipe remains distinct from EOF.
// Only active requests poll; the idle subscription uses a blocking reader.
fn read_available(file: &File, buffer: &mut [u8]) -> io::Result<usize> {
    let mut count = 0u32;
    let result = unsafe {
        ReadFile(
            file.as_raw_handle(),
            buffer.as_mut_ptr().cast(),
            buffer.len().min(u32::MAX as usize) as u32,
            &mut count,
            null_mut(),
        )
    };
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(count as usize)
    }
}
fn read_frame(file: &mut File, deadline: Instant) -> Result<Value> {
    let mut bytes = Vec::with_capacity(4096);
    let mut buffer = [0u8; 4096];
    loop {
        if Instant::now() >= deadline {
            return Err("full_outcome_unknown".into());
        }
        match read_available(file, &mut buffer) {
            Ok(0) => thread::sleep(Duration::from_millis(10)),
            Ok(n) => {
                bytes.extend_from_slice(&buffer[..n]);
                if bytes.len() > MAX_FRAME {
                    return Err("full_frame_too_large".into());
                }
                if bytes.last() == Some(&b'\n') {
                    return serde_json::from_slice(&bytes)
                        .map_err(|_| "full_invalid_presentation_response".into());
                }
            }
            Err(e) if retryable(&e) => thread::sleep(Duration::from_millis(10)),
            Err(_) => return Err("full_host_disconnected".into()),
        }
    }
}
fn authenticated(b: &Bootstrap, deadline: Instant) -> Result<File> {
    let mut file = open_pipe(b, deadline)?;
    write_frame(
        &mut file,
        &json!({"kind":"authenticate","ownerEpoch":b.epoch,"token":b.token,"consumerId":b.consumer}),
        deadline,
    )?;
    let reply = read_frame(&mut file, deadline)?;
    if reply["kind"] != "authenticated"
        || reply["ownerEpoch"] != b.epoch
        || reply["consumerId"] != b.consumer
    {
        return Err("full_presentation_auth_failed".into());
    }
    Ok(file)
}
fn request(b: &Bootstrap, kind: &str, action: &str, input: &Value) -> Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(if kind == "command" { 27 } else { 12 });
    let mut file = authenticated(b, deadline)?;
    write_frame(
        &mut file,
        &json!({"kind":kind,"ownerEpoch":b.epoch,"requestId":kind,"action":action,"input":input}),
        deadline,
    )?;
    let reply = read_frame(&mut file, deadline)?;
    if reply["kind"] != kind || reply["ownerEpoch"] != b.epoch || reply["requestId"] != kind {
        return Err("full_invalid_presentation_response".into());
    }
    if reply["ok"] == false {
        let e = value_str(&reply, "error");
        return Err(
            if e.starts_with("full_")
                && e.len() < 100
                && e.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            {
                e.to_owned()
            } else {
                "full_presentation_failed".into()
            },
        );
    }
    if !reply["value"].is_object() {
        return Err("full_invalid_presentation_response".into());
    }
    Ok(reply["value"].clone())
}
#[derive(Clone)]
struct Work {
    generation: u64,
    invalidation: u64,
    selected: String,
    kind: &'static str,
    action: String,
    input: Value,
}
struct Delivery {
    work: Work,
    result: Result<Value>,
}
fn worker(hwnd: H, b: Arc<Bootstrap>, alive: Arc<AtomicBool>) -> SyncSender<Work> {
    let (tx, rx) = mpsc::sync_channel::<Work>(4);
    thread::spawn(move || {
        while let Ok(work) = rx.recv() {
            if !alive.load(Ordering::Relaxed) {
                break;
            }
            let result = request(&b, work.kind, &work.action, &work.input);
            let pointer = Box::into_raw(Box::new(Delivery { work, result }));
            if !alive.load(Ordering::Relaxed)
                || unsafe { PostMessageW(hwnd, WM_DELIVERY, 0, pointer as isize) } == 0
            {
                unsafe {
                    drop(Box::from_raw(pointer));
                }
            }
        }
    });
    tx
}
fn subscriber(
    hwnd: H,
    b: Arc<Bootstrap>,
    alive: Arc<AtomicBool>,
    dirty: Arc<AtomicBool>,
    invalidation: Arc<AtomicU64>,
) {
    thread::spawn(move || {
        let mut backoff = 250;
        while alive.load(Ordering::Relaxed) {
            let result = (|| -> Result<()> {
                let deadline = Instant::now() + Duration::from_secs(7);
                let mut file = authenticated(&b, deadline)?;
                write_frame(
                    &mut file,
                    &json!({"kind":"subscribe","ownerEpoch":b.epoch,"requestId":"subscribe"}),
                    deadline,
                )?;
                // The acknowledgement may share a read with the first event.
                // A bounded line reader preserves any following frame.
                pipe_mode(&file, false)?;
                let mut reader = BufReader::new(file);
                let mut read = || -> Result<Value> {
                    let mut bytes = Vec::with_capacity(4096);
                    Read::take(&mut reader, (MAX_FRAME + 1) as u64)
                        .read_until(b'\n', &mut bytes)
                        .map_err(|_| "full_host_disconnected".to_string())?;
                    if bytes.len() > MAX_FRAME || bytes.last() != Some(&b'\n') {
                        return Err("full_invalid_presentation_response".into());
                    }
                    serde_json::from_slice(&bytes)
                        .map_err(|_| "full_invalid_presentation_response".into())
                };
                let ack = read()?;
                if ack["kind"] != "subscribed"
                    || ack["ownerEpoch"] != b.epoch
                    || ack["requestId"] != "subscribe"
                {
                    return Err("full_invalid_presentation_response".into());
                }
                invalidation.fetch_add(1, Ordering::SeqCst);
                unsafe {
                    PostMessageW(hwnd, WM_INVALIDATE, 1, 0);
                }
                while alive.load(Ordering::Relaxed) {
                    let event = read()?;
                    if event["kind"] != "events"
                        || event["ownerEpoch"] != b.epoch
                        || event["consumerId"] != b.consumer
                    {
                        return Err("full_invalid_presentation_response".into());
                    }
                    if event["events"].as_array().is_some_and(|events| {
                        events.iter().any(|e| e["action"] == "presentation.open")
                    }) {
                        unsafe {
                            PostMessageW(hwnd, WM_SHOW_MONITOR, 0, 0);
                        }
                    }
                    // Fence each authenticated event, including coalesced ones.
                    invalidation.fetch_add(1, Ordering::SeqCst);
                    if !dirty.swap(true, Ordering::Relaxed) {
                        unsafe {
                            PostMessageW(hwnd, WM_INVALIDATE, 0, 0);
                        }
                    }
                }
                Ok(())
            })();
            if result.is_err() && alive.load(Ordering::Relaxed) {
                unsafe {
                    PostMessageW(hwnd, WM_INVALIDATE, 2, 0);
                }
            }
            thread::sleep(Duration::from_millis(backoff));
            backoff = (backoff * 2).min(30_000);
        }
    });
}
struct App {
    hwnd: H,
    controls: HashMap<u32, H>,
    bootstrap: Arc<Bootstrap>,
    alive: Arc<AtomicBool>,
    dirty: Arc<AtomicBool>,
    invalidation: Arc<AtomicU64>,
    tx: SyncSender<Work>,
    snapshot: Value,
    selected: String,
    chosen_job: String,
    show_sessions: bool,
    scope: String,
    tab: usize,
    after: String,
    pages: Vec<String>,
    visible_ids: Vec<String>,
    list_rows: Vec<String>,
    job_ids: Vec<String>,
    job_rows: Vec<String>,
    generation: u64,
    busy_snapshot: bool,
    refresh_requested: bool,
    busy_action: bool,
    connected: bool,
    tray_ready: bool,
    taskbar_created: u32,
    detail_label_tab: usize,
    output: String,
    output_job: String,
    output_next: u64,
    output_gap: bool,
    output_unavailable: bool,
    notice: String,
}
impl App {
    fn control(&self, id: u32) -> H {
        *self.controls.get(&id).unwrap_or(&0)
    }
    fn text(&self, id: u32) -> String {
        let h = self.control(id);
        let length = unsafe { GetWindowTextLengthW(h) }.clamp(0, 24000) as usize;
        let mut buffer = vec![0u16; length + 1];
        let n =
            unsafe { GetWindowTextW(h, buffer.as_mut_ptr(), buffer.len() as i32) }.max(0) as usize;
        String::from_utf16_lossy(&buffer[..n])
    }
    fn set_text(&self, id: u32, text: &str) {
        unsafe {
            SetWindowTextW(self.control(id), wide(text).as_ptr());
        }
    }
    fn show(&self, id: u32, show: bool) {
        unsafe {
            let hwnd = self.control(id);
            // Inspect the child style rather than ancestor visibility: initial
            // layout also runs before the main window becomes visible.
            let visible = GetWindowLongPtrW(hwnd, -16) as u32 & WS_VISIBLE != 0;
            if visible != show {
                ShowWindow(hwnd, if show { 8 } else { 0 }); // SW_SHOWNA / SW_HIDE
            }
        }
    }
    fn enable(&self, id: u32, enabled: bool) {
        unsafe {
            EnableWindow(self.control(id), i32::from(enabled));
        }
    }
    fn position(&self, id: u32, x: i32, y: i32, w: i32, h: i32) {
        unsafe {
            MoveWindow(self.control(id), x, y, w.max(1), h.max(1), 1);
        }
    }
    fn combo(&self, id: u32) -> usize {
        unsafe { SendMessageW(self.control(id), CB_GETCURSEL, 0, 0).max(0) as usize }
    }
    fn session(&self) -> Option<&Value> {
        let detail = &self.snapshot["detail"];
        if value_str(detail, "taskSessionId") == self.selected && !self.selected.is_empty() {
            return Some(detail);
        }
        self.snapshot["sessions"]
            .as_array()?
            .iter()
            .find(|s| value_str(s, "taskSessionId") == self.selected)
    }
    fn job(&self) -> Option<&Value> {
        let s = self.session()?;
        s["jobs"]
            .as_array()
            .and_then(|jobs| {
                jobs.iter()
                    .find(|j| value_str(j, "jobId") == self.chosen_job)
            })
            .or_else(|| s.get("job").filter(|v| v.is_object()))
    }
    fn allowed(&self, action: &str) -> bool {
        !self.busy_action
            && if action == "agent.quit" {
                true
            } else {
                self.connected && self.snapshot["commands"][action]["available"] == true
            }
    }
    fn state_path(&self) -> Option<&PathBuf> {
        self.bootstrap.state_path.as_ref()
    }
    fn save_selection(&self) {
        if self.scope.is_empty() {
            return;
        }
        if let Some(path) = self.state_path() {
            if fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
                return;
            }
            let _ = fs::write(
                path,
                json!({"scope":self.scope,"selected":self.selected,"tab":self.tab}).to_string(),
            );
        }
    }
    fn restore_selection(&mut self) {
        if let Some(path) = self.state_path() {
            if let Ok(meta) = fs::symlink_metadata(path) {
                if meta.is_file() && !meta.file_type().is_symlink() && meta.len() < 2048 {
                    if let Ok(raw) = fs::read_to_string(path) {
                        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                            let selected = value_str(&v, "selected");
                            if value_str(&v, "scope") == self.scope && id(selected) {
                                self.selected = selected.into();
                                self.show_sessions = true;
                                self.tab = v["tab"].as_u64().unwrap_or(0).min(3) as usize;
                                self.refresh_requested = true;
                            }
                        }
                    }
                }
            }
        }
    }
    fn snapshot_request(&mut self) {
        if self.busy_snapshot || self.busy_action {
            self.refresh_requested = true;
            return;
        }
        // This request consumes the pending invalidation debounce. A timer
        // left armed here could queue a redundant refresh after this delivery.
        unsafe {
            KillTimer(self.hwnd, 1);
        }
        self.dirty.store(false, Ordering::Relaxed);
        self.refresh_requested = false;
        self.busy_snapshot = true;
        self.generation += 1;
        let work = Work {
            generation: self.generation,
            invalidation: self.invalidation.load(Ordering::SeqCst),
            selected: self.selected.clone(),
            kind: "snapshot",
            action: String::new(),
            input: json!({"selectedId":if self.selected.is_empty(){Value::Null}else{json!(self.selected)},"after":self.after}),
        };
        if self.tx.try_send(work).is_err() {
            self.busy_snapshot = false;
            self.notice = "Presentation queue is busy. Refresh to retry.".into();
        }
        self.render_status();
    }
    fn clear_output(&mut self) {
        self.output.clear();
        self.output_job.clear();
        self.output_next = 0;
        self.output_gap = false;
        self.output_unavailable = false;
    }
    fn change_selection(&mut self, selected: String) {
        if self.selected == selected {
            return;
        }
        self.selected = selected;
        if !self.selected.is_empty() {
            self.show_sessions = true;
        }
        self.chosen_job.clear();
        self.clear_output();
        self.generation += 1;
        self.notice.clear();
        self.save_selection();
        self.render();
        self.snapshot_request();
    }
    fn submit(&mut self, action: &str, input: Value) {
        if !self.allowed(action) {
            self.notice = "Action unavailable with the current permissions.".into();
            self.render_status();
            return;
        }
        if !["job.output", "agent.quit"].contains(&action) {
            return;
        }
        let work = Work {
            generation: self.generation,
            invalidation: self.invalidation.load(Ordering::SeqCst),
            selected: self.selected.clone(),
            kind: "command",
            action: action.into(),
            input,
        };
        match self.tx.try_send(work) {
            Ok(()) => {
                self.busy_action = true;
                self.notice = "Waiting for the host…".into();
            }
            Err(_) => {
                self.notice = "Presentation queue is busy. Refresh to retry.".into();
            }
        }
        self.render();
    }
    fn output_request(&mut self, reset: bool) {
        let Some(job) = self.job() else {
            return;
        };
        let job_id = value_str(job, "jobId").to_owned();
        if reset || self.output_job != job_id {
            self.clear_output();
            self.output_job = job_id.clone();
        }
        self.submit(
            "job.output",
            json!({"taskSessionId":self.selected,"jobId":job_id,"afterSeq":self.output_next}),
        );
    }
    fn render_status(&self) {
        let status = if !self.notice.is_empty() {
            self.notice.clone()
        } else if self.busy_action {
            "Waiting for the host…".into()
        } else if self.busy_snapshot {
            "Refreshing host snapshot…".into()
        } else if self.connected {
            let monitor = &self.snapshot["monitor"];
            if monitor.is_object() {
                let access = if self.snapshot["sessionAccess"] == "unavailable" {
                    " | Session access unavailable"
                } else {
                    ""
                };
                format!(
                    "Host connected | Relay: {}{}
{} | {} active | {} calls | {} errors",
                    value_str(monitor, "connection"),
                    access,
                    value_str(monitor, "agentName"),
                    monitor["active"].as_u64().unwrap_or(0),
                    monitor["calls"].as_u64().unwrap_or(0),
                    monitor["errors"].as_u64().unwrap_or(0)
                )
            } else {
                "Host connected | Monitoring".into()
            }
        } else {
            "Disconnected · displayed data may be stale".into()
        };
        self.set_text(10, &status);
        self.enable(100, !self.busy_snapshot && !self.busy_action);
    }
    fn render(&mut self) {
        self.render_status();
        let monitor = &self.snapshot["monitor"];
        self.set_text(11, "RELAY FULL   /   MONITOR");
        let active = monitor["active"].as_u64().unwrap_or(0);
        let calls = monitor["calls"].as_u64().unwrap_or(0);
        let errors = monitor["errors"].as_u64().unwrap_or(0);
        self.set_text(12, &format!("{} ACTIVE   ·   {} TOOL CALLS   ·   {} ERRORS", active, calls, errors));
        self.set_text(204, "AGENT OVERVIEW");
        let inspector = format!(
            "AGENT\r\n{}\r\n\r\nCONNECTION\r\n{}\r\n\r\nUPTIME\r\n{}s\r\n\r\nRECONNECTS\r\n{}\r\n\r\nCAPABILITIES\r\nTerminal  {}\r\nDesktop   {}\r\nLearn     {}\r\n\r\nSESSION\r\n{}",
            value_str(monitor, "agentName"),
            value_str(monitor, "connection"),
            monitor["uptimeSeconds"].as_u64().unwrap_or(0),
            monitor["reconnects"].as_u64().unwrap_or(0),
            if monitor["terminalEnabled"] == true { "Enabled" } else { "Disabled" },
            if monitor["desktopEnabled"] == true { "Enabled" } else { "Disabled" },
            monitor["learnEvents"].as_u64().unwrap_or(0),
            if self.selected.is_empty() { "No session selected" } else { value_str(self.session().unwrap_or(&Value::Null), "status") }
        );
        self.set_text(205, &inspector);
        self.enable(133, !self.busy_action);
        self.enable(103, !self.pages.is_empty() && !self.busy_snapshot);
        self.enable(
            104,
            !value_str(&self.snapshot, "next").is_empty() && !self.busy_snapshot,
        );
        self.set_text(105, &format!("Page {}", self.pages.len() + 1));
        let filter = self.text(101).to_lowercase();
        let sessions = self.snapshot["sessions"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut hint_counts = HashMap::<String, usize>::new();
        for session in &sessions {
            *hint_counts
                .entry(task_hint(value_str(session, "taskSessionId")))
                .or_default() += 1;
        }
        let rows: Vec<(String, String)> = sessions
            .iter()
            .filter(|s| {
                format!("{} {}", value_str(s, "title"), value_str(s, "project"))
                    .to_lowercase()
                    .contains(&filter)
            })
            .take(100)
            .map(|s| {
                (
                    value_str(s, "taskSessionId").to_owned(),
                    format!(
                        "[{}] {}  ·  {}",
                        if hint_counts
                            .get(&task_hint(value_str(s, "taskSessionId")))
                            .copied()
                            .unwrap_or(0)
                            > 1
                        {
                            value_str(s, "taskSessionId").to_owned()
                        } else {
                            task_hint(value_str(s, "taskSessionId"))
                        },
                        value_str(s, "title"),
                        value_str(s, "status")
                    ),
                )
            })
            .collect();
        let labels: Vec<String> = rows.iter().map(|(_, s)| s.clone()).collect();
        self.visible_ids = rows.into_iter().map(|(id, _)| id).collect();
        let list = self.control(102);
        let rows_changed = self.list_rows != labels;
        let top = unsafe { SendMessageW(list, 0x18e, 0, 0) }; // LB_GETTOPINDEX
        if rows_changed {
            unsafe {
                SendMessageW(list, 0x0b, 0, 0);
                SendMessageW(list, LB_RESETCONTENT, 0, 0);
            }
            for label in &labels {
                unsafe {
                    SendMessageW(list, LB_ADDSTRING, 0, wide(label).as_ptr() as isize);
                }
            }
            self.list_rows = labels;
            unsafe {
                SendMessageW(list, 0x0b, 1, 0);
                InvalidateRect(list, null(), 1);
            }
        }
        let index = self
            .visible_ids
            .iter()
            .position(|id| id == &self.selected)
            .map(|i| i as usize)
            .unwrap_or(usize::MAX);
        unsafe {
            if SendMessageW(list, LB_GETCURSEL, 0, 0) as usize != index {
                SendMessageW(list, LB_SETCURSEL, index, 0);
            }
            // LB_SETCURSEL can scroll the selected row into view. Restore the
            // previous viewport after rebuilding rows, not before selection.
            if rows_changed {
                SendMessageW(list, 0x197, top.max(0) as usize, 0); // LB_SETTOPINDEX
            }
        }
        let jobs = self
            .session()
            .and_then(|s| s["jobs"].as_array())
            .cloned()
            .unwrap_or_default();
        let mut ids: Vec<String> = jobs
            .iter()
            .map(|j| value_str(j, "jobId").to_owned())
            .collect();
        let mut job_rows: Vec<String> = jobs
            .iter()
            .map(|j| format!("{} · {}", value_str(j, "jobId"), job_label(j)))
            .collect();
        if !jobs.is_empty() {
            ids.insert(0, String::new());
            job_rows.insert(0, "Current job (automatic)".into());
        }
        if job_rows != self.job_rows {
            unsafe {
                SendMessageW(self.control(130), 0x14b, 0, 0);
            } // CB_RESETCONTENT
            for row in &job_rows {
                unsafe {
                    SendMessageW(
                        self.control(130),
                        CB_ADDSTRING,
                        0,
                        wide(row).as_ptr() as isize,
                    );
                }
            }
            self.job_ids = ids;
            self.job_rows = job_rows;
        }
        if !self.job_ids.contains(&self.chosen_job) {
            self.chosen_job.clear();
        }
        // The empty selection follows the broker's current job. Do not pin
        // the first observed job forever; only an explicit choice pins it.
        let current_job = self
            .job()
            .map(|job| value_str(job, "jobId").to_owned())
            .unwrap_or_default();
        if !self.output_job.is_empty() && self.output_job != current_job {
            self.clear_output();
        }
        let job_index = self
            .job_ids
            .iter()
            .position(|id| id == &self.chosen_job)
            .unwrap_or(0);
        unsafe {
            SendMessageW(self.control(130), CB_SETCURSEL, job_index, 0);
        }
        self.enable(132, self.allowed("job.output") && self.job().is_some());
        for (i, label) in ["Activity", "Changes", "Output", "Evidence"]
            .iter()
            .enumerate()
        {
            self.set_text(
                120 + i as u32,
                &format!("{}{}", if i == self.tab { "• " } else { "" }, label),
            );
        }
        self.set_text(
            114,
            if self.show_sessions {
                "Overview"
            } else {
                "Sessions"
            },
        );
        let detail = self
            .detail_text()
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\n', "\r\n");
        if self.text(20) != detail {
            let h = self.control(20);
            let top = unsafe { SendMessageW(h, 0xce, 0, 0) }; // EM_GETFIRSTVISIBLELINE
            let mut from = 0u32;
            let mut to = 0u32;
            unsafe {
                SendMessageW(
                    h,
                    0xb0,
                    &mut from as *mut u32 as usize,
                    &mut to as *mut u32 as isize,
                );
            }
            self.set_text(20, &detail);
            unsafe {
                SendMessageW(h, 0xb1, from as usize, to as isize);
                SendMessageW(h, 0xb6, 0, top);
            } // EM_SETSEL, EM_LINESCROLL
        }
        self.layout();
    }
    fn detail_text(&self) -> String {
        if self.snapshot["sessionAccess"] == "unavailable" {
            return "Session access unavailable. Private task data cleared. Local agent monitoring remains available.".into();
        }
        let Some(s) = self.session() else {
            return if self.selected.is_empty() {
                let monitor = &self.snapshot["monitor"];
                let mut lines = vec![
                    "LIVE ACTIVITY  ·  Latest first".to_owned(),
                    "".into(),
                    format!(
                        "Local agent: {} | v{}",
                        value_str(monitor, "agentName"),
                        value_str(monitor, "version")
                    ),
                    format!(
                        "Relay: {} | {}",
                        value_str(monitor, "relayHost"),
                        value_str(monitor, "connection")
                    ),
                    format!(
                        "Uptime: {}s | Reconnects: {}",
                        monitor["uptimeSeconds"].as_u64().unwrap_or(0),
                        monitor["reconnects"].as_u64().unwrap_or(0)
                    ),
                    format!(
                        "Terminal: {} | Desktop: {} | Learn events: {}",
                        if monitor["terminalEnabled"] == true {
                            "enabled"
                        } else {
                            "disabled"
                        },
                        if monitor["desktopEnabled"] == true {
                            "enabled"
                        } else {
                            "disabled"
                        },
                        monitor["learnEvents"].as_u64().unwrap_or(0)
                    ),
                    "".into(),
                    "Recent tool calls".into(),
                ];
                if let Some(activity) = self.snapshot["monitor"]["activity"].as_array() {
                    for e in activity.iter().rev().take(40) {
                        let project = value_str(e, "project");
                        let operation = value_str(e, "operation");
                        let time = value_str(e, "time");
                        let status = if e["status"] == "running" {
                            " · Running".into()
                        } else if e["ok"] == false {
                            format!(" · Failed · {} ms", e["durationMs"].as_u64().unwrap_or(0))
                        } else if let Some(ms) = e["durationMs"].as_u64() {
                            format!(" · {} ms", ms)
                        } else {
                            String::new()
                        };
                        lines.push(format!(
                            "{}  {}{}",
                            if time.is_empty() {
                                value_str(e, "at")
                            } else {
                                time
                            },
                            if project.is_empty() {
                                "General"
                            } else {
                                project
                            },
                            status
                        ));
                        lines.push(format!(
                            "{}  {}",
                            value_str(e, "icon"),
                            if operation.is_empty() {
                                value_str(e, "action")
                            } else {
                                operation
                            }
                        ));
                        lines.push(String::new());
                    }
                    if activity.is_empty() {
                        lines.push("No tool activity yet.".into());
                    }
                }
                lines.push(
                    "\r\nChoose a session to inspect. ChatGPT manages all tasks.\r\nClosing the monitor leaves Core and its jobs running.".into(),
                );
                lines.join("\r\n")
            } else {
                "Loading selected session…\r\n\r\nRefresh if the connection was interrupted.".into()
            };
        };
        if !self.scope.is_empty()
            && value_str(&self.snapshot["detail"], "taskSessionId") != self.selected
        {
            return format!(
                "{}\r\nTask ID: {}\r\n\r\nLoading this session’s workspace and job details…",
                value_str(s, "title"),
                value_str(s, "taskSessionId")
            );
        }
        let mut lines = vec![
            value_str(s, "title").to_owned(),
            format!("Task ID: {}", value_str(s, "taskSessionId")),
            format!(
                "Project: {}   Status: {}",
                value_str(s, "project"),
                value_str(s, "status")
            ),
        ];
        let workspace = &s["workspace"];
        lines.push(if workspace.is_object() {
            format!(
                "Workspace: {} · {} · {}\r\n{}",
                value_str(workspace, "kind"),
                value_str(workspace, "mode"),
                value_str(workspace, "state"),
                value_str(workspace, "label")
            )
        } else {
            "Workspace: unassigned".into()
        });
        if let Some(job) = self.job() {
            lines.push(format!("Job: {}", job_label(job)));
        }
        if let Some(blockers) = s["blockers"].as_array() {
            for b in blockers.iter().take(8) {
                lines.push(format!("Blocked: {}", b.as_str().unwrap_or("")));
            }
        }
        lines.push(String::new());
        match self.tab {
            0 => {
                let summary = value_str(s, "summary");
                if !summary.is_empty() {
                    lines.push(summary.into());
                    lines.push(String::new());
                }
                if let Some(activity) = s["activity"].as_array() {
                    for e in activity.iter().take(100) {
                        lines.push(format!(
                            "{}  {}{}",
                            value_str(e, "at"),
                            value_str(e, "action"),
                            if e["ok"] == false { " · failed" } else { "" }
                        ));
                    }
                }
                lines.push("\r\nActivity is bounded to recent local requests; older history may be unavailable.".into());
            }
            1 => {
                if let Some(changes) = s["changes"].as_array() {
                    for p in changes.iter().take(100) {
                        lines.push(p.as_str().unwrap_or("").into());
                    }
                }
                let freshness = match value_str(s, "indexState") {
                    "fresh" => "fresh",
                    "stale" => "stale",
                    "not-assessed" => "not assessed",
                    _ => "unknown",
                };
                lines.push(format!("\r\nCheckpoint paths. Index freshness: {}. An empty list does not prove a clean worktree.", freshness));
            }
            2 => {
                if self.output_unavailable {
                    lines.push("Output is no longer retained by this Core process.".into());
                } else {
                    lines.push(if self.output.is_empty() {
                        "Use Read output to load retained output.".into()
                    } else {
                        self.output.clone()
                    });
                }
                if self.output_gap {
                    lines.push("\r\nOutput contains a retention or display gap.".into());
                }
                lines
                    .push("\r\nOutput is bounded; common credential patterns are redacted.".into());
            }
            _ => {
                if let Some(evidence) = s["evidence"].as_array() {
                    for e in evidence.iter().take(16) {
                        lines.push(format!(
                            "{} · recorded {} · {}\r\n{}",
                            value_str(e, "checkId"),
                            value_str(e, "outcome"),
                            value_str(e, "kind"),
                            value_str(e, "observedAt")
                        ));
                    }
                }
                lines.push("\r\nRecorded outcomes are historical. Current input freshness is assessed separately.".into());
            }
        }
        if s["detailPartial"] == true {
            lines.push("\r\nSome detail is omitted by the bounded projection.".into());
        }
        if s["historyGap"] == true {
            lines.push("\r\nSession history has a retention gap; the current snapshot does not reconstruct missing events.".into());
        }
        // Standard Win32 Edit controls require CRLF. Keep LF-only process
        // output readable and bound the rendered UTF-16 text independently of
        // the transport budget, without cutting a surrogate pair.
        let text = lines
            .join("\r\n")
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .replace('\n', "\r\n");
        if text.encode_utf16().count() <= 23000 {
            text
        } else {
            let mut footer =
                "\r\n\r\nSome detail is omitted by the desktop display limit.".to_owned();
            if self.tab == 2 && self.output_gap {
                footer.push_str("\r\nOutput contains a retention or display gap.");
            }
            if s["historyGap"] == true {
                footer.push_str("\r\nSession history has a retention gap.");
            }
            let mut remaining = 23000 - footer.encode_utf16().count();
            let mut bounded: String = text
                .chars()
                .take_while(|ch| {
                    let units = ch.len_utf16();
                    if units > remaining {
                        false
                    } else {
                        remaining -= units;
                        true
                    }
                })
                .collect();
            bounded.push_str(&footer);
            bounded
        }
    }
    fn layout(&mut self) {
        // Desktop workspace: top status bar, session explorer, activity canvas
        // and a compact inspector. Every pane is presentation-only.
        let label_tab = if self.selected.is_empty() { 4 } else { self.tab.min(3) };
        if self.detail_label_tab != label_tab {
            self.set_text(203, [
                "Session activity", "Session changes", "Job output",
                "Verification evidence", "Live activity",
            ][label_tab]);
            self.detail_label_tab = label_tab;
        }
        let mut r = Rect { left: 0, top: 0, right: 1280, bottom: 800 };
        unsafe { GetClientRect(self.hwnd, &mut r); }
        let w = (r.right - r.left).max(760);
        let h = (r.bottom - r.top).max(520);
        let pad = 16;
        let top = 58;
        let bottom = h - 16;
        let content_h = (bottom - top).max(240);
        let inspector_w = if w >= 1120 { 224 } else { 0 };
        let explorer_w = if self.show_sessions { if w >= 1120 { 264 } else { 230 } } else { 0 };
        let gap = 12;
        let content_x = pad + if explorer_w > 0 { explorer_w + gap } else { 0 };
        let content_w = (w - content_x - pad - inspector_w - if inspector_w > 0 { gap } else { 0 }).max(300);
        let inspector_x = content_x + content_w + gap;

        self.position(11, pad, 12, 220, 28);
        self.position(10, 250, 12, 360, 28);
        self.position(12, 630, 16, (w - 850).max(180), 22);
        self.position(100, w - 206, 10, 88, 30);
        self.position(133, w - 108, 10, 92, 30);
        self.position(114, pad, 42, 116, 24);

        for id in [101, 102, 103, 104, 105] { self.show(id, self.show_sessions); }
        let session_detail = !self.selected.is_empty();
        for id in [130, 120, 121, 122, 123] { self.show(id, session_detail); }
        self.show(132, session_detail && self.tab == 2);
        self.show(204, inspector_w > 0);
        self.show(205, inspector_w > 0);

        if self.show_sessions {
            self.position(201, pad, top, explorer_w, 24);
            self.position(101, pad, top + 30, explorer_w, 28);
            let list_y = top + 66;
            let list_h = (content_h - 112).max(100);
            self.position(102, pad, list_y, explorer_w, list_h);
            let page_y = list_y + list_h + 8;
            self.position(103, pad, page_y, 72, 26);
            self.position(105, pad + 78, page_y + 4, (explorer_w - 164).max(30), 20);
            self.position(104, pad + explorer_w - 72, page_y, 72, 26);
        }

        self.position(203, content_x, top, content_w, 24);
        let tabs_y = top + 32;
        if session_detail { self.position(130, content_x, tabs_y, content_w, 28); }
        let tab_y = if session_detail { tabs_y + 36 } else { tabs_y };
        let tab_w = ((content_w - 12) / 4).max(56);
        for i in 0..4 {
            self.position(120 + i, content_x + i as i32 * (tab_w + 4), tab_y, tab_w, 28);
        }
        let detail_y = tab_y + 36;
        self.position(20, content_x, detail_y, content_w, (bottom - detail_y - 4).max(100));
        if inspector_w > 0 {
            self.position(204, inspector_x, top, inspector_w, 24);
            self.position(205, inspector_x, top + 34, inspector_w, content_h - 34);
        }
        self.position(132, content_x, bottom - 30, 116, 26);
    }
    fn handle_delivery(&mut self, delivery: Delivery) {
        let work = delivery.work;
        if work.kind == "snapshot" {
            self.busy_snapshot = false;
            if work.generation == self.generation
                && work.invalidation == self.invalidation.load(Ordering::SeqCst)
            {
                match delivery.result {
                    Ok(value) => {
                        if value["apiVersion"] != 1
                            || value["ownerEpoch"] != self.bootstrap.epoch
                            || value["cursor"]["consumerId"] != self.bootstrap.consumer
                        {
                            self.connected = false;
                            self.notice = "Invalid host snapshot. Displayed data is stale.".into();
                        } else {
                            let scope = value_str(&value, "scopeId").to_owned();
                            let unavailable = value["selectedUnavailable"] == true
                                && !work.selected.is_empty()
                                && work.selected == self.selected;
                            self.connected = true;
                            self.notice.clear();
                            self.snapshot = value;
                            if self.snapshot["sessionAccess"] == "unavailable" {
                                self.clear_output();
                                self.chosen_job.clear();
                                self.tab = 0;
                            }
                            if scope != self.scope {
                                self.scope = scope;
                                self.selected.clear();
                                self.chosen_job.clear();
                                self.clear_output();
                                self.restore_selection();
                            }
                            // A missing paginated row is not authority to clear.
                            // This flag comes from the exact owned detail lookup.
                            if unavailable && self.selected == work.selected {
                                self.selected.clear();
                                self.chosen_job.clear();
                                self.clear_output();
                                self.generation += 1;
                                self.save_selection();
                                self.notice = "Selected session is unavailable. Local view and saved selection cleared.".into();
                            }
                        }
                    }
                    Err(error) => {
                        self.connected = false;
                        self.notice = format!(
                            "Host unavailable · displayed data is stale: {}",
                            message(&error)
                        );
                        if [
                            "full_presentation_permission_denied",
                            "full_desktop_authorization_unavailable",
                        ]
                        .contains(&error.as_str())
                        {
                            self.snapshot = json!({});
                            self.clear_output();
                            self.chosen_job.clear();
                            self.tab = 0;
                            self.notice = format!(
                                "Access unavailable; displayed data cleared: {}",
                                message(&error)
                            );
                        }
                    }
                }
            }
        } else {
            self.busy_action = false;
            match delivery.result {
                Ok(value) => {
                    if work.action == "job.output" {
                        if work.selected == self.selected
                            && work.generation == self.generation
                            && work.invalidation == self.invalidation.load(Ordering::SeqCst)
                            && value_str(&work.input, "jobId") == self.output_job
                        {
                            self.output.push_str(value_str(&value, "text"));
                            if self.output.chars().count() > 12000 {
                                self.output = self
                                    .output
                                    .chars()
                                    .rev()
                                    .take(12000)
                                    .collect::<String>()
                                    .chars()
                                    .rev()
                                    .collect();
                                self.output_gap = true;
                            }
                            self.output_gap |= value["truncated"] == true;
                            self.output_unavailable = value["outputAvailable"] != true;
                            self.output_next = value["nextSeq"].as_u64().unwrap_or(0);
                            self.notice = if value["hasMore"] == true {
                                "More output is available. Read output to continue.".into()
                            } else {
                                "Output loaded.".into()
                            };
                        }
                    } else if work.action == "agent.quit" && value["acknowledged"] == true {
                        self.notice = "Stopping local agent...".into();
                        unsafe {
                            PostMessageW(self.hwnd, WM_QUIT_MONITOR, 0, 0);
                        }
                    }
                }
                Err(error) => {
                    if work.selected == self.selected
                        && (work.action != "job.output"
                            || (work.generation == self.generation
                                && work.invalidation == self.invalidation.load(Ordering::SeqCst)
                                && value_str(&work.input, "jobId") == self.output_job))
                    {
                        self.notice = message(&error);
                    }
                    if [
                        "full_presentation_permission_denied",
                        "full_desktop_authorization_unavailable",
                    ]
                    .contains(&error.as_str())
                    {
                        self.connected = false;
                        self.snapshot = json!({});
                        self.clear_output();
                        self.chosen_job.clear();
                        self.tab = 0;
                        self.notice = format!(
                            "Access unavailable; displayed data cleared: {}",
                            message(&error)
                        );
                    }
                }
            }
        }
        self.render();
        if self.refresh_requested && !self.busy_action {
            self.snapshot_request();
        }
    }
    fn quit_agent(&mut self) {
        if !self.allowed("agent.quit") {
            return;
        }
        let confirmed = unsafe {
            MessageBoxW(
                self.hwnd,
                wide("Stop Chat Relay? Active jobs may be interrupted.").as_ptr(),
                wide("Quit Chat Relay").as_ptr(),
                0x131, // Default to Cancel.
            )
        };
        if confirmed == 1 {
            self.submit("agent.quit", json!({"confirmed":true}));
        }
    }
    fn command(&mut self, id: u32, notification: u32) {
        match (id, notification) {
            (100, 0) => self.snapshot_request(),
            (101, 0x300) => self.render(),
            (102, 1) => {
                let index = unsafe { SendMessageW(self.control(102), LB_GETCURSEL, 0, 0) };
                if index >= 0 {
                    if let Some(id) = self.visible_ids.get(index as usize) {
                        self.change_selection(id.clone());
                    }
                }
            }
            (103, 0) => {
                if let Some(after) = self.pages.pop() {
                    self.after = after;
                    self.snapshot_request();
                }
            }
            (104, 0) => {
                let next = value_str(&self.snapshot, "next").to_owned();
                if id_valid(&next) {
                    self.pages.push(self.after.clone());
                    self.after = next;
                    self.snapshot_request();
                }
            }
            (114, 0) => {
                self.show_sessions = !self.show_sessions;
                if !self.show_sessions {
                    self.change_selection(String::new());
                }
                self.render();
            }
            (120..=123, 0) => {
                self.tab = (id - 120) as usize;
                self.save_selection();
                self.render();
                if self.tab == 2 && self.allowed("job.output") {
                    self.output_request(false);
                }
            }
            (130, 1) => {
                let index = self.combo(130);
                if let Some(job) = self.job_ids.get(index) {
                    self.chosen_job = job.clone();
                    self.clear_output();
                    self.render();
                    if self.tab == 2 {
                        self.output_request(true);
                    }
                }
            }
            (132, 0) => self.output_request(false),
            (133, 0) => self.quit_agent(),
            _ => {}
        }
    }
}
fn id_valid(value: &str) -> bool {
    id(value)
}
fn job_label(job: &Value) -> String {
    match value_str(job, "state") {
        "accepted" => "Accepted · not started".into(),
        "running" => "Running".into(),
        "cancel-requested" => "Cancellation requested".into(),
        "cancelled" => "Cancelled · confirmed".into(),
        "outcome-unknown" => "Outcome unknown".into(),
        "exited" => {
            if job["exitCode"] == 0 && job["signal"].is_null() {
                "Exited · success".into()
            } else if job["exitCode"].is_number() || job["signal"].is_string() {
                "Exited · failure".into()
            } else {
                "Exited · outcome unknown".into()
            }
        }
        _ => "Unknown".into(),
    }
}
thread_local! {static UI_BORROWED:Cell<bool>=const{Cell::new(false)};}
struct UiGuard;
impl Drop for UiGuard {
    fn drop(&mut self) {
        UI_BORROWED.with(|flag| flag.set(false));
    }
}
unsafe extern "system" fn window_proc(hwnd: H, msg: u32, w: usize, l: isize) -> isize {
    // Native controls use a quiet charcoal palette with readable warm-neutral text.
    if matches!(msg, 0x133 | 0x134 | 0x135 | 0x138) {
        let dc = w as H;
        let (background, foreground) = match msg {
            0x135 => (0x0040392f, 0x00f4f0e8),
            0x133 | 0x134 => (0x002b2520, 0x00e8e1d8),
            _ => (0x00231f1b, 0x00c9c2b8),
        };
        SetTextColor(dc, foreground);
        SetBkColor(dc, background);
        SetDCBrushColor(dc, background);
        SetBkMode(dc, 1);
        return GetStockObject(18);
    }
    // Closing hides the monitor when a tray icon exists. Only explicit Quit exits the agent.
    if msg == WM_SHOW_MONITOR {
        show_monitor(hwnd);
        return 0;
    }
    if msg == WM_QUIT_MONITOR {
        DestroyWindow(hwnd);
        return 0;
    }
    if msg == WM_TRAY {
        if l as u32 == 0x202 || l as u32 == 0x203 {
            show_monitor(hwnd);
        } else if l as u32 == 0x205 {
            let menu = CreatePopupMenu();
            if menu != 0 {
                AppendMenuW(menu, 0, 1, wide("Open monitor").as_ptr());
                AppendMenuW(menu, 0, 2, wide("Quit Chat Relay").as_ptr());
                let mut p = Point { x: 0, y: 0 };
                GetCursorPos(&mut p);
                SetForegroundWindow(hwnd);
                let choice = TrackPopupMenu(menu, 0x102, p.x, p.y, 0, hwnd, null());
                DestroyMenu(menu);
                if choice == 1 {
                    show_monitor(hwnd);
                }
                if choice == 2 {
                    show_monitor(hwnd);
                    PostMessageW(hwnd, 0x111, 133, 0);
                }
            }
        }
        return 0;
    }
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut App;
    if !ptr.is_null() && msg == (*ptr).taskbar_created && msg != 0 {
        if UI_BORROWED.with(Cell::get) {
            PostMessageW(hwnd, msg, 0, 0);
        } else {
            (*ptr).tray_ready = tray(hwnd, true);
        }
        return 0;
    }
    if msg == 0x10 {
        if UI_BORROWED.with(Cell::get) {
            PostMessageW(hwnd, 0x10, 0, 0);
        } else if !ptr.is_null() && (*ptr).tray_ready {
            ShowWindow(hwnd, 0);
        } else {
            DestroyWindow(hwnd);
        }
        return 0;
    }
    if msg == 0x02 {
        tray(hwnd, false);
        KillTimer(hwnd, 1);
        PostQuitMessage(0);
        return 0;
    }
    if msg == 0x24 {
        // WM_GETMINMAXINFO
        let info = &mut *(l as *mut MinMaxInfo);
        info.min_track = Point { x: 760, y: 520 };
        return 0;
    }
    // System commands (maximize, move, DPI/layout changes) may synchronously
    // dispatch WM_SIZE. Do not hold the App borrow while DefWindowProc runs.
    if !matches!(msg, 0x05 | 0x111 | WM_DELIVERY | WM_INVALIDATE | 0x113) {
        return DefWindowProcW(hwnd, msg, w, l);
    }
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut App;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, msg, w, l);
    }
    // Control updates can synchronously send parent notifications. Ignore
    // programmatic re-entry before taking another mutable UI-state reference.
    if UI_BORROWED.with(|flag| flag.replace(true)) {
        return DefWindowProcW(hwnd, msg, w, l);
    }
    let _guard = UiGuard;
    let app = &mut *ptr;
    match msg {
        0x05 => {
            app.layout();
            0
        } // WM_SIZE
        0x111 => {
            app.command((w & 0xffff) as u32, ((w >> 16) & 0xffff) as u32);
            0
        }
        WM_DELIVERY => {
            app.handle_delivery(*Box::from_raw(l as *mut Delivery));
            0
        }
        WM_INVALIDATE => {
            if w == 2 {
                app.connected = false;
                app.notice = "Host disconnected. Any displayed data is stale.".into();
                app.render();
            } else {
                app.refresh_requested = true;
                if app.busy_snapshot || app.busy_action {
                    app.notice = "Host changed; refreshing the current view.".into();
                    app.render_status();
                }
                SetTimer(hwnd, 1, 150, null());
            }
            0
        }
        0x113 => {
            if w == 1 {
                KillTimer(hwnd, 1);
                app.dirty.store(false, Ordering::Relaxed);
                app.snapshot_request();
            }
            0
        } // WM_TIMER
        _ => 0,
    }
}
unsafe fn make_control(hwnd: H, instance: H, id: u32, class: &str, title: &str, style: u32) -> H {
    let result = CreateWindowExW(
        if ["EDIT", "LISTBOX"].contains(&class) {
            0x200
        } else {
            0
        },
        wide(class).as_ptr(),
        wide(title).as_ptr(),
        WS_CHILD | WS_VISIBLE | style,
        0,
        0,
        1,
        1,
        hwnd,
        id as H,
        instance,
        null_mut(),
    );
    SendMessageW(result, 0x30, GetStockObject(17) as usize, 1); // DEFAULT_GUI_FONT
    result
}
pub fn run() {
    let b = match bootstrap() {
        Ok(v) => Arc::new(v),
        Err(e) => {
            unsafe {
                MessageBoxW(
                    0,
                    wide(&message(&e)).as_ptr(),
                    wide("Chat Relay Full").as_ptr(),
                    0x10,
                );
            }
            return;
        }
    };
    unsafe {
        let instance = GetModuleHandleW(null());
        let name = wide("ChatRelayFullNative");
        let background = CreateSolidBrush(0x00231f1b);
        let class = WndClass {
            style: 3,
            proc: Some(window_proc),
            cls_extra: 0,
            wnd_extra: 0,
            instance,
            icon: 0,
            cursor: LoadCursorW(0, 32512usize as *const u16),
            background,
            menu: null(),
            name: name.as_ptr(),
        };
        if RegisterClassW(&class) == 0 {
            return;
        }
        let hwnd = CreateWindowExW(
            0x10000,
            name.as_ptr(),
            wide("Chat Relay Full").as_ptr(),
            0x00cf0000 | 0x02000000,
            i32::MIN,
            0,
            1280,
            820,
            0,
            0,
            instance,
            null_mut(),
        );
        if hwnd == 0 {
            return;
        }
        let mut controls = HashMap::new();
        for (id, class, title, style) in [
            (10, "STATIC", "Connecting to host…", 0),
            (11, "STATIC", "RELAY FULL   /   MONITOR", 0),
            (12, "STATIC", "", 0),
            (100, "BUTTON", "Refresh", WS_TABSTOP),
            (200, "STATIC", "Find task or project on this page", 0),
            (101, "EDIT", "", WS_TABSTOP | 0x80),
            (201, "STATIC", "Task sessions", 0),
            (102, "LISTBOX", "", WS_TABSTOP | WS_VSCROLL | 0x1 | 0x100),
            (103, "BUTTON", "Previous", WS_TABSTOP),
            (104, "BUTTON", "Next", WS_TABSTOP),
            (105, "STATIC", "Page 1", 0x1),
            (120, "BUTTON", "Activity", WS_TABSTOP),
            (121, "BUTTON", "Changes", WS_TABSTOP),
            (122, "BUTTON", "Output", WS_TABSTOP),
            (123, "BUTTON", "Evidence", WS_TABSTOP),
            (202, "STATIC", "Session jobs", 0),
            (130, "COMBOBOX", "Job", WS_TABSTOP | WS_VSCROLL | 0x3),
            (132, "BUTTON", "Read output", WS_TABSTOP),
            (133, "BUTTON", "Quit Agent", WS_TABSTOP),
            (114, "BUTTON", "Overview", WS_TABSTOP),
            (203, "STATIC", "Session activity", 0),
            (204, "STATIC", "AGENT OVERVIEW", 0),
            (205, "EDIT", "", WS_TABSTOP | WS_VSCROLL | 0x4 | 0x40 | 0x800),
            (20, "EDIT", "", WS_TABSTOP | WS_VSCROLL | 0x4 | 0x40 | 0x800),
        ] {
            controls.insert(id, make_control(hwnd, instance, id, class, title, style));
        }
        // The compact dashboard uses cue text/tabs visually. These non-focusable
        // labels stay hidden but precede their controls in native sibling order,
        // giving both standard MSAA and UIA proxies an explicit accessible name.
        // https://learn.microsoft.com/en-us/accessibility-tools-docs/items/win32/edit_name
        for id in [200, 202, 203] {
            ShowWindow(controls[&id], 0);
        }
        SendMessageW(
            controls[&101],
            0x1501,
            0,
            wide("Find task or project on this page").as_ptr() as isize,
        ); // EM_SETCUEBANNER
        for (id, limit) in [(101, 200), (20, 24000), (205, 3000)] {
            SendMessageW(controls[&id], 0xc5, limit, 0);
        }
        let alive = Arc::new(AtomicBool::new(true));
        let dirty = Arc::new(AtomicBool::new(false));
        let invalidation = Arc::new(AtomicU64::new(0));
        let tx = worker(hwnd, b.clone(), alive.clone());
        let app = Box::new(App {
            hwnd,
            controls,
            bootstrap: b.clone(),
            alive: alive.clone(),
            dirty: dirty.clone(),
            invalidation: invalidation.clone(),
            tx,
            snapshot: json!({}),
            selected: String::new(),
            chosen_job: String::new(),
            show_sessions: false,
            scope: String::new(),
            tab: 0,
            after: String::new(),
            pages: vec![],
            visible_ids: vec![],
            list_rows: vec![],
            job_ids: vec![],
            job_rows: vec![],
            generation: 0,
            busy_snapshot: false,
            refresh_requested: false,
            busy_action: false,
            connected: false,
            tray_ready: tray(hwnd, true),
            taskbar_created: RegisterWindowMessageW(wide("TaskbarCreated").as_ptr()),
            detail_label_tab: 0,
            output: String::new(),
            output_job: String::new(),
            output_next: 0,
            output_gap: false,
            output_unavailable: false,
            notice: String::new(),
        });
        let ptr = Box::into_raw(app);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, ptr as isize);
        UI_BORROWED.with(|flag| flag.set(true));
        (*ptr).render();
        (*ptr).snapshot_request();
        UI_BORROWED.with(|flag| flag.set(false));
        // Opening the monitor must not steal the foreground from other apps.
        ShowWindow(hwnd, 8); // SW_SHOWNA
        UpdateWindow(hwnd);
        subscriber(hwnd, b, alive, dirty, invalidation);
        let mut msg: Msg = std::mem::zeroed();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            if msg.message == 0x100
                && msg.wparam == 0x41
                && GetKeyState(0x11) < 0
                && GetKeyState(0x12) >= 0 // Preserve AltGr / Ctrl+Alt shortcuts.
                && [101, 20]
                    .iter()
                    .any(|id| (*ptr).control(*id) == msg.hwnd)
            {
                SendMessageW(msg.hwnd, 0xb1, 0, -1); // Ctrl+A / EM_SETSEL
                continue;
            }
            if IsDialogMessageW(hwnd, &mut msg) == 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        (*ptr).alive.store(false, Ordering::Relaxed);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        drop(Box::from_raw(ptr));
    }
}
