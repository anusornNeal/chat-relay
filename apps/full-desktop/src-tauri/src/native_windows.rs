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
    fn SetWindowPos(hwnd: H, after: H, x: i32, y: i32, w: i32, h: i32, flags: u32) -> i32;
    fn SetWindowTextW(hwnd: H, text: *const u16) -> i32;
    fn GetWindowTextW(hwnd: H, text: *mut u16, max: i32) -> i32;
    fn GetWindowTextLengthW(hwnd: H) -> i32;
    fn EnableWindow(hwnd: H, enabled: i32) -> i32;
    fn SetFocus(hwnd: H) -> H;
    fn GetKeyState(key: i32) -> i16;
    fn LoadCursorW(instance: H, name: *const u16) -> H;
    fn InvalidateRect(hwnd: H, rect: *const Rect, erase: i32) -> i32;
    fn SetTimer(hwnd: H, id: usize, ms: u32, callback: *const c_void) -> usize;
    fn KillTimer(hwnd: H, id: usize) -> i32;
    fn MessageBoxW(hwnd: H, text: *const u16, title: *const u16, kind: u32) -> i32;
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
    form: u8,
    form_order: u8,
    detail_label_tab: usize,
    output: String,
    output_job: String,
    output_next: u64,
    output_gap: bool,
    output_unavailable: bool,
    notice: String,
    keys: HashMap<String, (String, String)>,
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
        self.connected
            && !self.busy_action
            && self.snapshot["commands"][action]["available"] == true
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
        unsafe { KillTimer(self.hwnd, 1); }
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
        self.chosen_job.clear();
        self.clear_output();
        self.generation += 1;
        self.notice.clear();
        self.save_selection();
        self.render();
        self.snapshot_request();
    }
    fn submit(&mut self, action: &str, mut input: Value) {
        if !self.allowed(action) {
            self.notice = "Action unavailable with the current permissions.".into();
            self.render_status();
            return;
        }
        if action.starts_with("session.") {
            let fingerprint = input.to_string();
            let entry = self
                .keys
                .entry(action.into())
                .or_insert_with(|| (fingerprint.clone(), key()));
            if entry.0 != fingerprint {
                *entry = (fingerprint, key());
            }
            input["idempotencyKey"] = json!(entry.1);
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
            if self.snapshot["commands"]["session.create"]["available"] != true {
                "Host connected · read-only permission".into()
            } else if self.snapshot["terminalEnabled"] != true {
                "Host connected · terminal actions unavailable".into()
            } else {
                "Host connected · local companion".into()
            }
        } else {
            "Disconnected · displayed data may be stale".into()
        };
        self.set_text(10, &status);
        self.enable(100, !self.busy_snapshot && !self.busy_action);
    }
    fn render(&mut self) {
        self.render_status();
        self.enable(110, self.allowed("session.create"));
        self.enable(
            111,
            self.allowed("session.resume") && !self.selected.is_empty(),
        );
        self.enable(
            112,
            self.allowed("session.new-attempt") && !self.selected.is_empty(),
        );
        let workspace_ready = self
            .session()
            .is_some_and(|s| ["ready", "pending"].contains(&value_str(&s["workspace"], "state")));
        self.enable(
            113,
            self.allowed("workspace.ensure")
                && !self.selected.is_empty()
                && value_str(&self.snapshot["detail"], "taskSessionId") == self.selected
                && !workspace_ready,
        );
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
        let ids: Vec<String> = jobs
            .iter()
            .map(|j| value_str(j, "jobId").to_owned())
            .collect();
        let job_rows: Vec<String> = jobs
            .iter()
            .map(|j| format!("{} · {}", value_str(j, "jobId"), job_label(j)))
            .collect();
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
            self.chosen_job = self
                .session()
                .map(|s| value_str(&s["job"], "jobId").to_owned())
                .unwrap_or_default();
        }
        let job_index = self
            .job_ids
            .iter()
            .position(|id| id == &self.chosen_job)
            .unwrap_or(0);
        unsafe {
            SendMessageW(self.control(130), CB_SETCURSEL, job_index, 0);
        }
        let can_cancel = self
            .job()
            .is_some_and(|j| ["accepted", "running"].contains(&value_str(j, "state")))
            && self.allowed("job.cancel");
        self.enable(131, can_cancel);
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
        let detail = self.detail_text();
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
        let Some(s) = self.session() else {
            return if self.selected.is_empty() {
                "Choose a session to inspect or resume.\r\n\r\nNew creates a task session. Workspace chooses Git, isolated artifacts, or a task without a worktree.\r\n\r\nClosing this window leaves Core and its jobs running.".into()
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
        // Stock MSAA/UIA proxies use the immediately preceding STATIC label.
        // Update the separate label, preserving the detail control's text/value.
        if self.detail_label_tab != self.tab {
            self.set_text(
                203,
                [
                    "Session activity",
                    "Session changes",
                    "Job output",
                    "Verification evidence",
                ][self.tab.min(3)],
            );
            self.detail_label_tab = self.tab;
        }
        // Reused Project/Base field follows the visual form order. Reorder only
        // on context changes; SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE preserves focus.
        if self.form_order != self.form {
            let reordered = unsafe {
                match self.form {
                    1 => SetWindowPos(self.control(144), self.control(143), 0, 0, 0, 0, 0x13) != 0,
                    2 => {
                        SetWindowPos(self.control(153), self.control(150), 0, 0, 0, 0, 0x13) != 0
                            && SetWindowPos(self.control(144), self.control(153), 0, 0, 0, 0, 0x13)
                                != 0
                    }
                    _ => true,
                }
            };
            if reordered {
                self.form_order = self.form;
            } else {
                self.notice =
                    "Keyboard navigation order could not be updated. Reopen the window.".into();
                self.render_status();
            }
        }
        let mut r = Rect {
            left: 0,
            top: 0,
            right: 400,
            bottom: 580,
        };
        unsafe {
            GetClientRect(self.hwnd, &mut r);
        }
        let w = (r.right - r.left).max(300);
        let h = (r.bottom - r.top).max(340);
        let pad = 10;
        let cw = w - 20;
        self.enable(
            154,
            if self.form == 1 {
                self.allowed("session.create")
            } else {
                self.allowed("workspace.ensure")
                    && (self.combo(146) != 0
                        || self.combo(148) != 0
                        || self.snapshot["terminalEnabled"] == true)
            },
        );
        self.position(10, pad, 10, cw - 84, 36);
        self.position(100, w - 84, 10, 74, 28);
        for id in [
            101, 102, 103, 104, 105, 110, 111, 112, 113, 114, 120, 121, 122, 123, 130, 131, 132, 20,
        ] {
            self.show(id, self.form == 0 && (id != 132 || self.tab == 2));
        }
        let kind = self.combo(146);
        let mode = self.combo(148);
        for id in 140..=157 {
            let visible = match self.form {
                1 => [140, 141, 142, 143, 144, 154, 155].contains(&id),
                2 => {
                    [140, 141, 145, 146, 154, 155].contains(&id)
                        || kind == 0
                            && ([147, 148, 149, 150].contains(&id)
                                || mode == 0 && [144, 153].contains(&id)
                                || mode == 2 && [151, 152].contains(&id))
                        || kind == 4 && [156, 157].contains(&id)
                }
                _ => false,
            };
            // Hide only fields that leave the form. Hiding and re-showing the
            // active combobox/edit would lose keyboard focus during refresh.
            self.show(id, visible);
        }
        if self.form != 0 {
            self.show(140, true);
            self.set_text(
                140,
                if self.form == 1 {
                    "Create session"
                } else {
                    "Choose workspace"
                },
            );
            self.position(140, pad, 52, cw, 22);
            if self.form == 1 {
                for id in [141, 142, 143, 144, 154, 155] {
                    self.show(id, true);
                }
                self.set_text(141, "Task title");
                self.position(141, pad, 84, cw, 20);
                self.position(142, pad, 106, cw, 28);
                self.set_text(143, "Project key (optional)");
                self.position(143, pad, 146, cw, 20);
                self.position(144, pad, 168, cw, 28);
                self.position(154, pad, 216, 130, 30);
                self.position(155, pad + 138, 216, 100, 30);
            } else {
                for id in [145, 146, 154, 155] {
                    self.show(id, true);
                }
                self.set_text(145, "Task kind");
                self.position(145, pad, 82, 110, 20);
                self.position(146, pad + 116, 78, cw - 116, 170);
                let git = self.combo(146) == 0;
                let artifact = self.combo(146) == 4;
                let mode = self.combo(148);
                self.show(147, git);
                self.show(148, git);
                self.set_text(147, "Workspace mode");
                self.position(147, pad, 120, 110, 20);
                self.position(148, pad + 116, 116, cw - 116, 150);
                let mut y = 158;
                if git {
                    self.show(149, true);
                    self.show(150, true);
                    self.set_text(149, "Absolute repository path");
                    self.position(149, pad, y, cw, 20);
                    self.position(150, pad, y + 22, cw, 28);
                    y += 62;
                    if mode == 2 {
                        self.show(151, true);
                        self.show(152, true);
                        self.set_text(151, "Absolute shared checkout path");
                        self.position(151, pad, y, cw, 20);
                        self.position(152, pad, y + 22, cw, 28);
                        y += 62;
                    }
                    if mode == 0 {
                        self.show(153, true);
                        self.show(144, true);
                        self.set_text(153, "Base ref (optional; default HEAD)");
                        self.position(153, pad, y, cw, 20);
                        self.position(144, pad, y + 22, cw, 28);
                        y += 62;
                    }
                    self.show(141, true);
                    self.set_text(
                        141,
                        match mode {
                            0 => "Isolated worktree · requires local terminal permission",
                            1 => "Main checkout · edits share your existing checkout",
                            _ => "Shared checkout · sessions share file changes",
                        },
                    );
                    self.position(141, pad, y, cw, 40);
                    y += 44;
                } else if artifact {
                    self.show(156, true);
                    self.show(157, true);
                    self.set_text(156, "Absolute artifact directory");
                    self.position(156, pad, y, cw, 20);
                    self.position(157, pad, y + 22, cw, 28);
                    y += 62;
                    self.show(141, true);
                    self.set_text(141, "Separate artifact folder for this task. Git and terminal permission are not required.");
                    self.position(141, pad, y, cw, 40);
                    y += 44;
                } else {
                    self.show(141, true);
                    self.set_text(141, "This task does not need a Git worktree.");
                    self.position(141, pad, y, cw, 40);
                    y += 44;
                }
                self.position(154, pad, y, 130, 30);
                self.position(155, pad + 138, y, 100, 30);
            }
            return;
        }
        self.position(101, pad, 52, cw, 26);
        let list_h = ((h - 330) / 2).clamp(58, 160);
        self.position(102, pad, 84, cw, list_h);
        let mut y = 90 + list_h;
        self.position(103, pad, y, 72, 24);
        self.position(105, pad + 80, y + 4, cw - 160, 20);
        self.position(104, w - 82, y, 72, 24);
        y += 32;
        let bw = (cw - 18) / 4;
        for (i, id) in [110, 111, 112, 113].iter().enumerate() {
            self.position(*id, pad + i as i32 * (bw + 6), y, bw, 28);
        }
        y += 36;
        self.position(130, pad, y, cw - 82, 170);
        self.position(131, w - 84, y, 74, 26);
        y += 34;
        let tw = (cw - 12) / 4;
        for i in 0..4 {
            self.position(120 + i, pad + i as i32 * (tw + 4), y, tw, 27);
        }
        y += 33;
        self.position(20, pad, y, cw, (h - y - 42).max(60));
        self.position(132, pad, h - 34, 120, 26);
        self.show(132, self.tab == 2);
        self.position(114, w - 130, h - 34, 120, 26);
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
                                self.keys.remove("session.resume");
                                self.keys.remove("session.new-attempt");
                                for id in [150, 152, 157] {
                                    self.set_text(id, "");
                                }
                                if self.form == 2 {
                                    self.form = 0;
                                    self.set_text(144, "");
                                }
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
                    } else {
                        self.keys.remove(&work.action);
                        if work.selected == self.selected {
                            self.notice = if work.action == "job.cancel" {
                                if value["stopConfirmed"] != true {
                                    "Cancellation requested; waiting for confirmed stop.".into()
                                } else if value_str(&value["job"], "state") == "outcome-unknown" {
                                    "Job stop confirmed; command outcome unknown.".into()
                                } else {
                                    "Job stop confirmed.".into()
                                }
                            } else {
                                "Saved by the host.".into()
                            };
                            let selected = value_str(&value["session"], "taskSessionId");
                            if id(selected) {
                                self.selected = selected.into();
                                self.chosen_job.clear();
                                self.clear_output();
                                self.save_selection();
                            }
                            self.form = 0;
                        }
                        self.refresh_requested = true;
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
            (110, 0) => {
                self.form = 1;
                self.set_text(142, "");
                self.set_text(144, "");
                self.layout();
                unsafe {
                    SetFocus(self.control(142));
                }
            }
            (111, 0) => self.submit("session.resume", json!({"taskSessionId":self.selected})),
            (112, 0) => self.submit(
                "session.new-attempt",
                json!({"taskSessionId":self.selected}),
            ),
            (113, 0) => {
                self.form = 2;
                self.set_text(144, "");
                self.layout();
                unsafe {
                    SetFocus(self.control(146));
                }
            }
            (114, 0) => {
                self.change_selection(String::new());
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
            (131, 0) => {
                if let Some(job) = self.job() {
                    self.submit(
                        "job.cancel",
                        json!({"taskSessionId":self.selected,"jobId":value_str(job,"jobId")}),
                    );
                }
            }
            (132, 0) => self.output_request(false),
            (146 | 148, 1) => self.layout(),
            (154, 0) => {
                if self.form == 1 {
                    let title = self.text(142).trim().to_owned();
                    if title.is_empty() {
                        self.notice = "Enter a task title.".into();
                        self.render_status();
                        return;
                    }
                    let mut input = json!({"title":title});
                    let project = self.text(144).trim().to_owned();
                    if !project.is_empty() {
                        input["projectKey"] = json!(project);
                    }
                    self.submit("session.create", input);
                } else if self.form == 2 {
                    let kind = ["git", "research", "desktop", "read-only", "artifact"]
                        [self.combo(146).min(4)];
                    let mut input = json!({"taskSessionId":self.selected,"kind":kind});
                    if kind == "git" {
                        let mode = ["isolated", "main", "shared"][self.combo(148).min(2)];
                        input["mode"] = json!(mode);
                        input["repoPath"] = json!(self.text(150).trim());
                        if mode == "shared" {
                            input["sharedPath"] = json!(self.text(152).trim());
                        }
                        let base = self.text(144).trim().to_owned();
                        if mode == "isolated" && !base.is_empty() {
                            input["baseRef"] = json!(base);
                        }
                    } else if kind == "artifact" {
                        input["mode"] = json!("isolated");
                        input["artifactRoot"] = json!(self.text(157).trim());
                    } else {
                        input["mode"] = json!("none");
                    }
                    self.submit("workspace.ensure", input);
                }
            }
            (155, 0) => {
                self.form = 0;
                self.render();
            }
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
    // DestroyWindow synchronously sends WM_DESTROY. Handle close outside the
    // mutable UI-state borrow so ordinary Alt-F4 always ends the message loop.
    if msg == 0x10 {
        if UI_BORROWED.with(Cell::get) {
            PostMessageW(hwnd, 0x10, 0, 0);
        } else {
            DestroyWindow(hwnd);
        }
        return 0;
    }
    if msg == 0x02 {
        KillTimer(hwnd, 1);
        PostQuitMessage(0);
        return 0;
    }
    if msg == 0x24 {
        // WM_GETMINMAXINFO
        let info = &mut *(l as *mut MinMaxInfo);
        info.min_track = Point { x: 360, y: 460 };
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
        let class = WndClass {
            style: 3,
            proc: Some(window_proc),
            cls_extra: 0,
            wnd_extra: 0,
            instance,
            icon: 0,
            cursor: LoadCursorW(0, 32512usize as *const u16),
            background: 16,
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
            420,
            620,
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
            (100, "BUTTON", "Refresh", WS_TABSTOP),
            (200, "STATIC", "Find task or project on this page", 0),
            (101, "EDIT", "", WS_TABSTOP | 0x80),
            (201, "STATIC", "Task sessions", 0),
            (102, "LISTBOX", "", WS_TABSTOP | WS_VSCROLL | 0x1 | 0x100),
            (103, "BUTTON", "Previous", WS_TABSTOP),
            (104, "BUTTON", "Next", WS_TABSTOP),
            (105, "STATIC", "Page 1", 0x1),
            (110, "BUTTON", "New", WS_TABSTOP),
            (111, "BUTTON", "Resume", WS_TABSTOP),
            (112, "BUTTON", "New attempt", WS_TABSTOP),
            (113, "BUTTON", "Workspace", WS_TABSTOP),
            (120, "BUTTON", "Activity", WS_TABSTOP),
            (121, "BUTTON", "Changes", WS_TABSTOP),
            (122, "BUTTON", "Output", WS_TABSTOP),
            (123, "BUTTON", "Evidence", WS_TABSTOP),
            (202, "STATIC", "Session jobs", 0),
            (130, "COMBOBOX", "Job", WS_TABSTOP | WS_VSCROLL | 0x3),
            (131, "BUTTON", "Cancel job", WS_TABSTOP),
            (132, "BUTTON", "Read output", WS_TABSTOP),
            (114, "BUTTON", "Clear selection", WS_TABSTOP),
            (203, "STATIC", "Session activity", 0),
            (20, "EDIT", "", WS_TABSTOP | WS_VSCROLL | 0x4 | 0x40 | 0x800),
            (140, "STATIC", "", 0),
            (141, "STATIC", "", 0),
            (142, "EDIT", "", WS_TABSTOP | 0x80),
            (143, "STATIC", "", 0),
            (144, "EDIT", "", WS_TABSTOP | 0x80),
            (145, "STATIC", "", 0),
            (146, "COMBOBOX", "", WS_TABSTOP | WS_VSCROLL | 0x3),
            (147, "STATIC", "", 0),
            (148, "COMBOBOX", "", WS_TABSTOP | WS_VSCROLL | 0x3),
            (149, "STATIC", "", 0),
            (150, "EDIT", "", WS_TABSTOP | 0x80),
            (156, "STATIC", "", 0),
            (157, "EDIT", "", WS_TABSTOP | 0x80),
            (151, "STATIC", "", 0),
            (152, "EDIT", "", WS_TABSTOP | 0x80),
            (153, "STATIC", "", 0),
            (154, "BUTTON", "Save", WS_TABSTOP),
            (155, "BUTTON", "Back", WS_TABSTOP),
        ] {
            controls.insert(id, make_control(hwnd, instance, id, class, title, style));
        }
        // The compact dashboard uses cue text/tabs visually. These non-focusable
        // labels stay hidden but precede their controls in native sibling order,
        // giving both standard MSAA and UIA proxies an explicit accessible name.
        // https://learn.microsoft.com/en-us/accessibility-tools-docs/items/win32/edit_name
        for id in [200, 201, 202, 203] {
            ShowWindow(controls[&id], 0);
        }
        for text in [
            "Code / Git",
            "Research",
            "Desktop task",
            "Read-only task",
            "Artifact task",
        ] {
            SendMessageW(
                controls[&146],
                CB_ADDSTRING,
                0,
                wide(text).as_ptr() as isize,
            );
        }
        for text in ["Isolated worktree", "Main checkout", "Shared checkout"] {
            SendMessageW(
                controls[&148],
                CB_ADDSTRING,
                0,
                wide(text).as_ptr() as isize,
            );
        }
        SendMessageW(controls[&146], CB_SETCURSEL, 0, 0);
        SendMessageW(controls[&148], CB_SETCURSEL, 0, 0);
        SendMessageW(
            controls[&101],
            0x1501,
            0,
            wide("Find task or project on this page").as_ptr() as isize,
        ); // EM_SETCUEBANNER
        for (id, limit) in [
            (101, 200),
            (142, 200),
            (144, 256),
            (150, 512),
            (152, 512),
            (157, 512),
            (20, 24000),
        ] {
            SendMessageW(controls[&id], 0xc5, limit, 0);
        } // EM_SETLIMITTEXT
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
            form: 0,
            form_order: 0,
            detail_label_tab: 0,
            output: String::new(),
            output_job: String::new(),
            output_next: 0,
            output_gap: false,
            output_unavailable: false,
            notice: String::new(),
            keys: HashMap::new(),
        });
        let ptr = Box::into_raw(app);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, ptr as isize);
        UI_BORROWED.with(|flag| flag.set(true));
        (*ptr).render();
        (*ptr).snapshot_request();
        UI_BORROWED.with(|flag| flag.set(false));
        ShowWindow(hwnd, 5);
        UpdateWindow(hwnd);
        subscriber(hwnd, b, alive, dirty, invalidation);
        let mut msg: Msg = std::mem::zeroed();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            if msg.message == 0x100
                && msg.wparam == 0x41
                && GetKeyState(0x11) < 0
                && GetKeyState(0x12) >= 0 // Preserve AltGr / Ctrl+Alt shortcuts.
                && [101, 142, 144, 150, 152, 157, 20]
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
