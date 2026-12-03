use crate::{transport, RelayWindow, Row};
use serde_json::{json, Value};
use slint::{Color, ComponentHandle, Model, ModelRc, SharedString, VecModel};
use std::cell::RefCell;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};

#[derive(Clone, Debug)]
pub enum Operation {
    Snapshot {
        selected: Option<String>,
        after: String,
    },
    Command {
        action: &'static str,
        input: Value,
    },
}
#[derive(Clone, Debug)]
pub struct Intent {
    generation: u64,
    pub(crate) operation: Operation,
}
fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn bounded(s: &str, limit: usize) -> String {
    s.chars().take(limit).collect()
}
fn bounded_tail(s: &str, limit: usize) -> String {
    let index = s
        .char_indices()
        .rev()
        .nth(limit.saturating_sub(1))
        .map(|(i, _)| i)
        .unwrap_or(0);
    s[index..].to_owned()
}
fn label(status: &str) -> &str {
    match status {
        "active" => "In progress",
        "running" => "Running",
        "pending" => "Pending",
        "blocked" => "Blocked",
        "ready-for-review" => "Ready for review",
        "completed" | "done" => "Completed",
        "failed" => "Failed",
        "cancelled" => "Cancelled",
        "outcome-unknown" => "Outcome unknown",
        "accepted" => "Waiting to start",
        "cancel-requested" => "Cancelling",
        "monitoring" | "observing" => "Monitoring",
        _ => "Unknown",
    }
}
fn job_label(job: &Value) -> &str {
    if job["state"] == "exited" {
        if job["exitCode"].as_i64() == Some(0) && job["signal"].is_null() {
            "Completed"
        } else if job["exitCode"].is_number() || job["signal"].is_string() {
            "Failed"
        } else {
            "Outcome unknown"
        }
    } else {
        label(text(job, "state"))
    }
}
fn tone(status: &str) -> Color {
    let (r, g, b) = match status {
        "working" | "running" => (155, 179, 237),
        "active" | "connected" | "completed" | "passed" | "pass" => (131, 198, 163),
        "issue" => (233, 156, 165),
        "failed" | "fail" | "outcome-unknown" | "denied" => (233, 156, 165),
        "blocked" | "connecting" | "disconnected" | "cancel-requested" => (223, 187, 141),
        _ => (138, 146, 161),
    };
    Color::from_rgb_u8(r, g, b)
}
fn row(id: &str, title: &str, subtitle: &str, trailing: &str, status: &str) -> Row {
    Row {
        id: id.into(),
        title: bounded(title, 1024).into(),
        subtitle: bounded(subtitle, 1024).into(),
        trailing: bounded(trailing, 128).into(),
        tone: tone(status),
        icon: SharedString::default(),
        metrics: SharedString::default(),
        failed: status == "failed" || status == "fail",
        running: status == "running",
        kind: SharedString::default(),
        depth: 0,
        interactive: true,
        expandable: false,
        expanded: false,
        added: SharedString::default(),
        removed: SharedString::default(),
    }
}
fn model<T: Clone + 'static>(items: Vec<T>) -> ModelRc<T> {
    ModelRc::new(VecModel::from(items))
}
// Do not recreate delegates on every live event: a refresh during a click
// must not remove the pressed row or reset the scroll position.
fn same_rows(old: &ModelRc<Row>, new: &[Row]) -> bool {
    old.row_count() == new.len() && old.iter().zip(new).all(|(a, b)| same_row(&a, b))
}
fn same_row(a: &Row, b: &Row) -> bool {
    a.id == b.id
        && a.title == b.title
        && a.subtitle == b.subtitle
        && a.trailing == b.trailing
        && a.tone == b.tone
        && a.icon == b.icon
        && a.metrics == b.metrics
        && a.failed == b.failed
        && a.running == b.running
        && a.kind == b.kind
        && a.depth == b.depth
        && a.interactive == b.interactive
        && a.expandable == b.expandable
        && a.expanded == b.expanded
        && a.added == b.added
        && a.removed == b.removed
}
// Reconcile stable identities rather than replacing the entire ListView model
// on each event/elapsed-time tick. Preserve existing delegates where possible.
fn update_rows(old: &ModelRc<Row>, new: &[Row]) -> bool {
    if same_rows(old, new) {
        return true;
    }
    let Some(vec) = old.as_any().downcast_ref::<VecModel<Row>>() else {
        return false;
    };
    for (i, item) in new.iter().enumerate() {
        if vec.row_data(i).is_some_and(|r| r.id == item.id) {
            if !vec.row_data(i).is_some_and(|r| same_row(&r, item)) {
                vec.set_row_data(i, item.clone());
            }
        } else if let Some(j) =
            (i..vec.row_count()).find(|&j| vec.row_data(j).is_some_and(|r| r.id == item.id))
        {
            for _ in i..j {
                vec.remove(i);
            }
            if !vec.row_data(i).is_some_and(|r| same_row(&r, item)) {
                vec.set_row_data(i, item.clone());
            }
        } else {
            vec.insert(i, item.clone());
        }
    }
    while vec.row_count() > new.len() {
        vec.remove(new.len());
    }
    true
}
fn metric(v: &Value, key: &str) -> String {
    v[key]
        .as_u64()
        .map(|n| n.to_string())
        .unwrap_or_else(|| "—".into())
}
// Uptime is the Core process lifetime, not accumulated tool execution time.
fn uptime_label(seconds: u64) -> String {
    let minutes = seconds / 60;
    if minutes == 0 {
        "Up <1m".into()
    } else if minutes < 60 {
        format!("Up {minutes}m")
    } else if minutes < 1440 {
        format!("Up {}h {}m", minutes / 60, minutes % 60)
    } else {
        format!("Up {}d {}h", minutes / 1440, minutes / 60 % 24)
    }
}
fn activity_summary(monitor: &Value, elapsed_seconds: u64) -> String {
    let calls = monitor["calls"].as_u64().map(|n| {
        if n == 1 {
            "1 call".into()
        } else {
            format!("{n} calls")
        }
    });
    let uptime = monitor["uptimeSeconds"]
        .as_u64()
        .map(|n| uptime_label(n.saturating_add(elapsed_seconds)));
    match (calls, uptime) {
        (Some(calls), Some(uptime)) => format!("{calls}  ·  {uptime}"),
        (Some(calls), None) => calls,
        (None, Some(uptime)) => uptime,
        (None, None) => String::new(),
    }
}
fn activity_id(event: &Value, index: usize) -> String {
    let id = text(event, "requestId");
    if !id.is_empty() {
        id.to_owned()
    } else {
        format!(
            "legacy-{}-{}-{}",
            text(event, "at"),
            text(event, "action"),
            index
        )
    }
}
fn activity_title(event: &Value) -> &str {
    let operation = text(event, "operation");
    if operation.is_empty() {
        event_title(event)
    } else {
        operation
    }
}
fn activity_icon(event: &Value) -> &'static str {
    let action = text(event, "action").to_ascii_lowercase();
    let title = activity_title(event).to_ascii_lowercase();
    if action.starts_with("learn") {
        "learn"
    } else if action.starts_with("agent.lifecycle.") || action == "ping" || action == "agent.config"
    {
        "lifecycle"
    } else if action.contains("search")
        || action.contains("symbols")
        || title.starts_with("search ")
    {
        "search"
    } else if action.starts_with("terminal.") || action.starts_with("full.job.") {
        "terminal"
    } else if action.starts_with("desktop.") || action.starts_with("full.desktop.") {
        "desktop"
    } else if title.starts_with("read ") || action.contains(".read") {
        "read"
    } else if title.starts_with("edit ")
        || title.starts_with("write ")
        || action.contains(".edit")
        || action.contains(".write")
        || action.contains(".delete")
    {
        "write"
    } else if action.starts_with("fs.") || action.contains(".workspace.") {
        "folder"
    } else {
        "activity"
    }
}
fn duration_label(value: &Value) -> String {
    let Some(n) = value.as_u64() else {
        return String::new();
    };
    if n < 1000 {
        format!("{n} ms")
    } else {
        format!("{:.1} s", n as f64 / 1000.)
    }
}
fn activity_metrics(event: &Value, elapsed: u64) -> String {
    if event["status"] == "running" {
        return event["elapsedMs"]
            .as_u64()
            .map(|ms| duration_label(&json!(ms.saturating_add(elapsed).min(86400000))))
            .unwrap_or_else(|| "Running…".into());
    }
    duration_label(&event["durationMs"])
}
// Group only adjacent, successful output reads of the same known job and
// conversation. Keep failures, cancelled calls and calls with detail separate.
fn poll_key(event: &Value) -> Option<&str> {
    let key = text(event, "pollKey");
    (!key.is_empty()
        && matches!(
            text(event, "action"),
            "terminal.read" | "terminal.read.compact" | "full.job.read"
        )
        && event["ok"] == true
        && !matches!(text(event, "status"), "running" | "cancelled" | "failed")
        && text(event, "error").is_empty()
        && event["hasDetails"] != true)
        .then_some(key)
}
fn activity_runs(events: &[Value]) -> Vec<(usize, usize)> {
    let mut end = events.len();
    let floor = end.saturating_sub(100);
    let mut runs = Vec::new();
    while end > floor {
        let mut start = end - 1;
        let newest = &events[start];
        if let Some(key) = poll_key(newest) {
            while start > floor {
                let previous = &events[start - 1];
                if poll_key(previous) != Some(key)
                    || previous["taskSessionId"] != newest["taskSessionId"]
                    || previous["project"] != newest["project"]
                {
                    break;
                }
                start -= 1;
            }
        }
        runs.push((start, end));
        end = start;
    }
    runs
}
fn poll_group_id(event: &Value, index: usize) -> String {
    format!("poll-group:{}", activity_id(event, index))
}
fn row_height(row: &Row) -> f32 {
    match row.kind.as_str() {
        "activity" => {
            if row.subtitle.is_empty() && row.added.is_empty() && row.removed.is_empty() {
                32.0
            } else {
                44.0
            }
        }
        "meta" => 28.0,
        "learn-summary" => 88.0,
        "file" => 42.0,
        "session" => 54.0,
        "advanced" => 30.0,
        "diff-add" | "diff-del" | "diff-context" | "diff-hunk" => 23.0,
        _ => {
            if row.icon.is_empty() {
                56.0
            } else {
                47.0
            }
        }
    }
}
// Anchor the first visible retained row instead of trusting an absolute
// offset after inserting new calls at the beginning of a live list.
fn anchored_scroll(old: &ModelRc<Row>, new: &[Row], scroll_y: f32) -> f32 {
    if !scroll_y.is_finite() || scroll_y > -8.0 {
        return 0.0;
    }
    let top = -scroll_y;
    let mut offset = 0.0;
    for row in old.iter() {
        let height = row_height(&row);
        if offset + height > top {
            if let Some(index) = new.iter().position(|item| item.id == row.id) {
                let prefix: f32 = new[..index].iter().map(row_height).sum();
                let intra = (top - offset).max(0.0).min(row_height(&new[index]) - 1.0);
                return -(prefix + intra);
            }
        }
        offset += height;
    }
    0.0
}
#[cfg(test)]
fn session_display(s: &Value) -> Row {
    session_display_at(s, 0)
}
fn session_display_at(s: &Value, elapsed_ms: u64) -> Row {
    let name = text(s, "title");
    let project = text(s, "project");
    let mut live = text(s, "liveStatus");
    if s["activeForMs"].as_u64().is_some_and(|ms| elapsed_ms >= ms) {
        live = "idle";
    }
    let status = text(s, "status");
    let (caption, color) = if live == "working" {
        ("Active", "working")
    } else if matches!(
        status,
        "completed" | "failed" | "cancelled" | "blocked" | "ready-for-review"
    ) {
        (label(status), status)
    } else {
        match live {
            "active" => ("Active", "active"),
            "issue" => ("Issue", "issue"),
            "idle" => ("Idle", "idle"),
            _ => ("No activity", "idle"),
        }
    };
    let title = if !project.is_empty() {
        project
    } else if !name.is_empty() {
        name
    } else {
        "Untitled session"
    };
    let subtitle = if !name.is_empty() && name != title {
        name.to_owned()
    } else {
        text(s, "lastActivityTime").to_owned()
    };
    let mut item = row(text(s, "taskSessionId"), title, &subtitle, caption, color);
    item.kind = "session".into();
    item
}
fn activity_status(event: &Value) -> &str {
    if event["status"] == "cancelled" {
        "cancelled"
    } else if event["ok"] == false {
        "failed"
    } else if event["ok"] == true {
        "completed"
    } else {
        text(event, "status")
    }
}
fn display_error(code: &str) -> String {
    match code {
        "" => "Failed".into(),
        "partial_failure" | "batch_edit_partial_failure" => "Some files failed".into(),
        "not_found" | "file_not_found" | "ENOENT" => "File not found".into(),
        "target_changed" => "File changed during edit".into(),
        _ if code.starts_with("replacement_count_mismatch") => {
            "Text to replace did not match".into()
        }
        _ => bounded(&code.replace('_', " "), 150),
    }
}
fn passive(id: &str, title: &str, trailing: &str, status: &str, kind: &str) -> Row {
    let mut item = row(id, title, "", trailing, status);
    item.kind = kind.into();
    item.depth = 1;
    item.interactive = false;
    item
}
fn file_kind(kind: &str) -> &str {
    match kind {
        "added" => "Added",
        "modified" => "Modified",
        "deleted" => "Deleted",
        "read" => "Read",
        "written" => "Written",
        _ => "File",
    }
}
fn diff_rows(value: &Value) -> Vec<Row> {
    if value.is_null() {
        return vec![passive(
            "diff-wait",
            "Loading recorded diff…",
            "",
            "",
            "meta",
        )];
    }
    if value["state"] != "ready" {
        let reason = text(value, "reason");
        return vec![passive(
            "diff-unavailable",
            if reason.is_empty() {
                "Recorded diff unavailable"
            } else {
                reason
            },
            "",
            "",
            "meta",
        )];
    }
    let diff = text(value, "text");
    let mut rows = Vec::new();
    let (mut old, mut new) = (0u64, 0u64);
    let mut clipped = false;
    for (i, line) in diff.lines().take(800).enumerate() {
        let kind = if line.starts_with("@@") {
            let mut parts = line.split_whitespace().skip(1);
            old = parts
                .next()
                .and_then(|s| s.trim_start_matches('-').split(',').next()?.parse().ok())
                .unwrap_or(0);
            new = parts
                .next()
                .and_then(|s| s.trim_start_matches('+').split(',').next()?.parse().ok())
                .unwrap_or(0);
            "diff-hunk"
        } else if line.starts_with('+') {
            "diff-add"
        } else if line.starts_with('-') {
            "diff-del"
        } else {
            "diff-context"
        };
        let mut item = passive(&format!("call-diff-{i}"), "", "", "", kind);
        item.title = bounded(line, 12000).into();
        if kind == "diff-add" {
            item.trailing = new.to_string().into();
            new += 1;
        } else if kind == "diff-del" {
            item.subtitle = old.to_string().into();
            old += 1;
        } else if line.starts_with(' ') {
            item.subtitle = old.to_string().into();
            item.trailing = new.to_string().into();
            old += 1;
            new += 1;
        }
        if line.chars().count() > 12000 {
            clipped = true;
        }
        rows.push(item);
    }
    if rows.is_empty() {
        rows.push(passive("diff-empty", "No textual changes", "", "", "meta"));
    }
    if value["truncated"] == true || diff.lines().count() > 800 || clipped {
        rows.push(passive(
            "diff-limit",
            "Preview truncated · capture limit",
            "",
            "",
            "meta",
        ));
    }
    rows
}
fn can_expand(event: &Value) -> bool {
    event["hasDetails"] == true || event["hasOutput"] == true
}
fn activity_detail(event: &Value) -> String {
    let project = text(event, "project");
    let path = if text(event, "detail").is_empty() {
        text(event, "path")
    } else {
        text(event, "detail")
    };
    let error = text(event, "error");
    let mut parts = Vec::new();
    if !project.is_empty() {
        parts.push(project);
    }
    if !path.is_empty() && !activity_title(event).contains(path) {
        parts.push(path);
    }
    let mut detail = parts.join(" · ");
    if !text(event, "query").is_empty() {
        if !detail.is_empty() {
            detail.push_str(" · ");
        }
        detail.push_str(&format!("Query: “{}”", text(event, "query")));
    }
    let status = activity_status(event);
    if status == "failed" || status == "cancelled" {
        if !detail.is_empty() {
            detail.push_str(" · ");
        }
        detail.push_str(&if status == "cancelled" {
            "Cancelled".into()
        } else {
            display_error(error)
        });
    }
    detail
}
fn event_title(event: &Value) -> &'static str {
    let action = text(event, "action")
        .strip_prefix("full.")
        .unwrap_or(text(event, "action"));
    let failed = event["ok"] == false;
    match action {
        "fs.read"
        | "filesystem.read"
        | "fs.readMany"
        | "filesystem.readMany"
        | "fs.batch"
        | "filesystem.batch"
        | "workspace.read" => {
            if failed {
                "Read failed"
            } else {
                "Read files"
            }
        }
        "fs.search"
        | "filesystem.search"
        | "fs.search.start"
        | "fs.search.read"
        | "intelligence.search" => {
            if failed {
                "Search failed"
            } else {
                "Search project files"
            }
        }
        "intelligence.refresh" | "index.refresh" => {
            if failed {
                "Index refresh failed"
            } else {
                "Refresh project index"
            }
        }
        "intelligence.symbols" => "Inspect symbols",
        "intelligence.dependencies" => "Inspect dependencies",
        "intelligence.impact" => "Inspect affected code",
        "fs.edit" | "fs.editMany" | "filesystem.edit" | "workspace.edit" | "fs.write"
        | "filesystem.write" => {
            if failed {
                "Update failed"
            } else {
                "Update files"
            }
        }
        "fs.list" => "List files",
        "fs.stat" => "Inspect file",
        "terminal.exec" | "terminal.start" | "job.start" => {
            if failed {
                "Command failed"
            } else {
                "Run command"
            }
        }
        "terminal.read" | "job.read" | "job.output" => {
            if failed {
                "Output unavailable"
            } else {
                "Read output"
            }
        }
        "job.cancel" => "Cancel job",
        "job.status" | "job.reconcile" => "Check job outcome",
        "verification.plan" => "Prepare verification",
        "verification.record" => "Record verification",
        "verification.assess" => "Assess verification",
        "test.run" => {
            if failed {
                "Tests failed"
            } else {
                "Run tests"
            }
        }
        "build.run" => {
            if failed {
                "Build failed"
            } else {
                "Build app"
            }
        }
        "task.checkpoint" | "task.status" | "task.narrative" | "task.plan" | "task.phase" => {
            "Update progress"
        }
        "session.ensure" => "Prepare session",
        "session.list" => "Read sessions",
        "session.snapshot" => "Read session",
        "workspace.ensure" => "Prepare workspace",
        "changes.list" => "Read file changes",
        "changes.diff" => "Read file diff",
        "desktop.step" => "Use desktop",
        "desktop.screenshot" => "Capture screen",
        "agent.connected" => "Connect agent",
        _ => {
            if failed {
                "Operation failed"
            } else {
                "Tool activity"
            }
        }
    }
}
fn verification(outcome: &str) -> &str {
    match outcome {
        "passed" | "pass" => "Passed",
        "failed" | "fail" => "Failed",
        "blocked" => "Blocked",
        "not-run" => "Not run",
        "unknown" => "Outcome unknown",
        _ => "Not verified",
    }
}
pub struct App {
    pub window: Option<RelayWindow>,
    pub closed: bool,
    pub host_missing: bool,
    tx: watch::Sender<Option<Intent>>,
    quit_tx: mpsc::Sender<()>,
    generation: u64,
    busy: bool,
    pending_refresh: bool,
    refresh_scheduled: bool,
    quitting: bool,
    snapshot: Value,
    changes: Value,
    diff: String,
    diff_path: Option<String>,
    pending_diff: Option<String>,
    inspector_id: Option<String>,
    poll_group: Option<String>,
    scroll_scope: RefCell<String>,
    saved_layout: Option<(slint::PhysicalSize, f32)>,
    inline_data: Value,
    inline_file: Option<String>,
    inline_diff: Value,
    pending_inline: Option<(String, Option<String>)>,
    editor_activity: Option<String>,
    editor_files: Value,
    pending_editor: Option<(String, String)>,
    editor_rendered: RefCell<Option<(String, String, Value, Value)>>,
    snapshot_at: Instant,
    tick_scheduled: bool,
    uptime_tick_scheduled: bool,
    output: String,
    next_seq: u64,
    output_job: String,
    output_notice: String,
    selected: Option<String>,
    scope: String,
    saved: Option<(String, String, i32)>,
    tab: i32,
    after: String,
    pages: Vec<String>,
    job_index: i32,
    connection: String,
    notice: String,
    pub issues_only: bool,
    pub inspector: String,
}
impl App {
    pub fn new(tx: watch::Sender<Option<Intent>>, quit_tx: mpsc::Sender<()>) -> Self {
        Self {
            window: None,
            closed: true,
            host_missing: false,
            tx,
            quit_tx,
            generation: 0,
            busy: false,
            pending_refresh: false,
            refresh_scheduled: false,
            quitting: false,
            snapshot: Value::Null,
            changes: Value::Null,
            diff: String::new(),
            diff_path: None,
            pending_diff: None,
            inspector_id: None,
            poll_group: None,
            scroll_scope: RefCell::new(String::new()),
            saved_layout: None,
            inline_data: Value::Null,
            inline_file: None,
            inline_diff: Value::Null,
            pending_inline: None,
            editor_activity: None,
            editor_files: Value::Null,
            pending_editor: None,
            editor_rendered: RefCell::new(None),
            snapshot_at: Instant::now(),
            tick_scheduled: false,
            uptime_tick_scheduled: false,
            output: String::new(),
            next_seq: 0,
            output_job: String::new(),
            output_notice: String::new(),
            selected: None,
            scope: String::new(),
            saved: None,
            tab: 0,
            after: String::new(),
            pages: vec![],
            job_index: 0,
            connection: "Connecting".into(),
            notice: String::new(),
            issues_only: false,
            inspector: String::new(),
        }
    }
    fn visible(&self) -> bool {
        !self.closed && self.window.is_some()
    }
    fn available(&self, action: &str) -> bool {
        self.snapshot["commands"][action]["available"] == true
            && (action == "agent.quit" || self.snapshot["sessionAccess"] != "unavailable")
    }
    fn detail(&self) -> &Value {
        if self
            .selected
            .as_deref()
            .is_some_and(|id| self.snapshot["detail"]["taskSessionId"] == id)
        {
            &self.snapshot["detail"]
        } else {
            &Value::Null
        }
    }
    fn sessions(&self) -> &[Value] {
        array(&self.snapshot["sessions"])
    }
    fn events(&self) -> &[Value] {
        if self.selected.is_some() {
            array(&self.detail()["activity"])
        } else {
            array(&self.snapshot["monitor"]["activity"])
        }
    }
    fn recorded_change_keys(&self) -> Vec<(&str, bool)> {
        self.events()
            .iter()
            .filter(|e| {
                e["hasDetails"] == true
                    && matches!(
                        text(e, "action"),
                        "fs.edit"
                            | "fs.editMany"
                            | "fs.write"
                            | "fs.delete"
                            | "full.workspace.edit"
                    )
            })
            .map(|e| (text(e, "requestId"), true))
            .collect()
    }
    fn job_list(&self) -> Vec<&Value> {
        let d = self.detail();
        let mut jobs = Vec::new();
        if text(&d["job"], "jobId") != "" {
            jobs.push(&d["job"]);
        }
        for j in array(&d["jobs"]).iter().take(24) {
            if !text(j, "jobId").is_empty() && !jobs.iter().any(|prev| prev["jobId"] == j["jobId"])
            {
                jobs.push(j);
            }
        }
        jobs
    }
    fn clear_content(&mut self) {
        self.poll_group = None;
        self.scroll_scope.get_mut().clear();
        self.changes = Value::Null;
        self.diff.clear();
        self.diff_path = None;
        self.pending_diff = None;
        self.clear_editor();
        self.clear_details();
        self.output.clear();
        self.output_job.clear();
        self.output_notice.clear();
        self.next_seq = 0;
        self.job_index = 0;
    }
    fn cancel(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.busy = false;
        self.pending_refresh = false;
        self.pending_diff = None;
        let _ = self.tx.send(None);
    }
    fn request(&mut self, op: Operation) {
        if !self.visible() || self.host_missing || self.quitting {
            return;
        }
        self.generation = self.generation.wrapping_add(1);
        self.busy = true;
        let _ = self.tx.send(Some(Intent {
            generation: self.generation,
            operation: op,
        }));
        self.render();
    }
    pub fn refresh(&mut self) {
        if !self.visible() {
            return;
        }
        if self.host_missing {
            self.connection = "Agent unavailable".into();
            self.notice = "Start Chat Relay through its Full launcher.".into();
            self.render();
            return;
        }
        if self.busy {
            self.pending_refresh = true;
            return;
        }
        self.request(Operation::Snapshot {
            selected: self.selected.clone(),
            after: self.after.clone(),
        });
    }
    fn command(&mut self, action: &'static str, input: Value) {
        if !self.busy && self.available(action) {
            self.request(Operation::Command { action, input });
        }
    }
    fn remember(&mut self) {
        if !self.scope.is_empty() {
            self.saved = self
                .selected
                .as_ref()
                .map(|id| (self.scope.clone(), id.clone(), self.tab));
        }
    }
    pub fn restore_layout(&self, window: &RelayWindow) {
        if let Some((size, ratio)) = self.saved_layout {
            window.window().set_size(size);
            window.set_split_ratio(ratio);
        }
    }
    pub fn close(&mut self) {
        if let Some(w) = &self.window {
            self.saved_layout = Some((w.window().size(), w.get_split_ratio()));
        }
        self.remember();
        self.closed = true;
        self.cancel();
        self.snapshot = Value::Null;
        self.clear_content();
        self.selected = None;
        self.scope.clear();
        self.tab = 0;
        self.pages.clear();
        self.after.clear();
        self.connection = "Connecting".into();
        self.notice.clear();
        self.issues_only = false;
    }
    pub fn drop_closed(&mut self) {
        if self.closed {
            self.window.take();
        }
    }
    pub fn disconnected(&mut self) {
        if !self.visible() {
            return;
        }
        self.cancel();
        self.snapshot = Value::Null;
        self.clear_content();
        self.connection = "Agent unavailable".into();
        self.notice = "Host disconnected. Displayed data was cleared.".into();
        self.render();
    }
    pub fn event(&mut self, _: transport::Event) {
        if !self.visible() || self.refresh_scheduled {
            return;
        }
        self.refresh_scheduled = true;
        // Coalesce high-frequency completion events; no periodic UI polling.
        slint::Timer::single_shot(Duration::from_millis(250), || {
            crate::with_app(|a| {
                a.refresh_scheduled = false;
                a.refresh();
            })
        });
    }
    pub fn overview(&mut self) {
        if self.selected.is_none() {
            self.refresh();
            return;
        }
        self.cancel();
        self.clear_content();
        self.selected = None;
        self.tab = 0;
        self.issues_only = false;
        self.remember();
        self.refresh();
    }
    pub fn clear_details(&mut self) {
        self.inspector.clear();
        self.inspector_id = None;
        self.inline_data = Value::Null;
        self.pending_inline = None;
    }
    fn clear_editor(&mut self) {
        self.inline_file = None;
        self.inline_diff = Value::Null;
        self.editor_activity = None;
        self.editor_files = Value::Null;
        self.pending_editor = None;
    }
    pub fn close_editor(&mut self) {
        self.clear_editor();
        self.diff_path = None;
        self.diff.clear();
        self.pending_diff = None;
        self.render();
    }
    fn open_editor_file(&mut self, id: &str) {
        if !array(&self.editor_files)
            .iter()
            .any(|f| f["fileId"] == id && f["diffAvailable"] == true)
        {
            return;
        }
        if self.inline_file.as_deref() == Some(id)
            && !self.inline_diff.is_null()
            && self.inline_diff["activityId"].as_str() == self.editor_activity.as_deref()
        {
            return;
        }
        self.inline_file = Some(id.to_owned());
        self.inline_diff = Value::Null;
        self.pending_editor = None;
        if let Some(activity) = self.editor_activity.clone() {
            self.request_inline(activity, Some(id.into()));
        }
    }
    pub fn select(&mut self, id: String) {
        if !transport::valid_id(&id)
            || !self.sessions().iter().any(|s| s["taskSessionId"] == id)
            || self.selected.as_ref() == Some(&id)
        {
            return;
        }
        self.cancel();
        self.clear_content();
        self.selected = Some(id);
        self.tab = 0;
        self.issues_only = false;
        self.remember();
        self.refresh();
    }
    pub fn tab(&mut self, tab: i32) {
        if !(0..=3).contains(&tab) || (tab != 0 && self.selected.is_none()) {
            return;
        }
        if self.tab == tab {
            return;
        }
        self.cancel();
        self.tab = tab;
        self.poll_group = None;
        self.clear_editor();
        self.clear_details();
        self.diff_path = None;
        self.diff.clear();
        self.remember();
        self.load_tab();
        self.render();
    }
    pub fn page(&mut self, direction: i32) {
        if self.busy {
            return;
        }
        if direction == 1 {
            let next = text(&self.snapshot, "next").to_owned();
            if next.is_empty() || self.pages.len() >= 100 {
                return;
            }
            self.pages.push(std::mem::replace(&mut self.after, next));
        } else if let Some(prev) = self.pages.pop() {
            self.after = prev;
        } else {
            return;
        }
        self.refresh();
    }
    fn load_tab(&mut self) {
        if self.detail().is_null() {
            self.refresh();
            return;
        }
        if self.tab == 1 {
            self.changes = Value::Null;
            self.diff.clear();
            if let Some(id) = self.selected.clone() {
                self.command("changes.list", json!({"taskSessionId":id}));
            }
        } else if self.tab == 2 {
            self.output();
        }
    }
    pub fn job(&mut self, index: i32) {
        if index < 0 || index as usize >= self.job_list().len() {
            return;
        }
        self.cancel();
        self.job_index = index;
        self.output.clear();
        self.output_job.clear();
        self.output_notice.clear();
        self.next_seq = 0;
        self.output();
    }
    pub fn output(&mut self) {
        let Some(id) = self.selected.clone() else {
            return;
        };
        let job = self
            .job_list()
            .get(self.job_index.max(0) as usize)
            .map(|j| text(j, "jobId").to_owned())
            .unwrap_or_default();
        if !transport::valid_id(&job) {
            return;
        }
        if self.output_job != job {
            self.output.clear();
            self.output_notice.clear();
            self.next_seq = 0;
            self.output_job = job.clone();
        }
        self.command(
            "job.output",
            json!({"taskSessionId":id,"jobId":job,"afterSeq":self.next_seq}),
        );
    }
    fn open_diff(&mut self, path: String) {
        let Some(selected) = self.selected.clone() else {
            return;
        };
        if self.tab != 1 || self.diff_path.as_ref() != Some(&path) {
            return;
        }
        if !self.available("changes.diff") {
            self.diff = "Diff unavailable for this session.".into();
            self.render();
            return;
        }
        self.command(
            "changes.diff",
            json!({"taskSessionId":selected,"relativePath":path}),
        );
    }
    fn request_inline(&mut self, activity: String, file: Option<String>) {
        if self.tab != 0 {
            return;
        }
        let action = if let Some(ref id) = file {
            if self.editor_activity.as_ref() != Some(&activity)
                || self.inline_file.as_ref() != Some(id)
            {
                return;
            }
            "activity.diff"
        } else {
            if self.inspector_id.as_ref() != Some(&activity) {
                return;
            }
            "activity.detail"
        };
        if !self.available(action) {
            if file.is_some() {
                self.inline_diff =
                    json!({"state":"unavailable","reason":"Call diff unavailable in this runtime"});
            } else {
                self.inline_data = json!({"available":false});
            }
            return;
        }
        if self.busy {
            if let Some(id) = file {
                self.pending_editor = Some((activity, id));
            } else {
                self.pending_inline = Some((activity, None));
            }
            return;
        }
        let input = if let Some(id) = file {
            json!({"activityId":activity,"fileId":id})
        } else {
            json!({"activityId":activity})
        };
        self.request(Operation::Command { action, input });
    }
    fn current_event(&self, id: &str) -> Option<&Value> {
        self.events()
            .iter()
            .enumerate()
            .find_map(|(index, e)| (activity_id(e, index) == id).then_some(e))
    }
    fn sync_inline(&mut self) {
        if self.tab != 0 {
            return;
        }
        if self.editor_activity.as_ref().is_some_and(|id| {
            self.current_event(id)
                .is_none_or(|e| e["hasDetails"] != true)
        }) {
            self.clear_editor();
        }
        let Some(id) = self.inspector_id.clone() else {
            return;
        };
        if id == "agent-details" {
            return;
        }
        let Some(event) = self.current_event(&id) else {
            self.clear_details();
            return;
        };
        if event["hasDetails"] != true {
            self.inline_data = Value::Null;
            self.pending_inline = None;
            self.inspector_id = None;
        } else if self.inline_data.is_null() && !self.busy && self.pending_inline.is_none() {
            self.request_inline(id, None);
        }
    }
    fn update_activity_summary(&self) {
        if let Some(w) = &self.window {
            w.set_activity_summary(
                activity_summary(
                    &self.snapshot["monitor"],
                    self.snapshot_at.elapsed().as_secs(),
                )
                .into(),
            );
        }
    }
    fn schedule_uptime_tick(&mut self) {
        if self.uptime_tick_scheduled || !self.visible() || self.selected.is_some() || self.tab != 0
        {
            return;
        }
        let Some(base) = self.snapshot["monitor"]["uptimeSeconds"].as_u64() else {
            return;
        };
        let seconds = base.saturating_add(self.snapshot_at.elapsed().as_secs());
        // Only refresh the text at minute boundaries (hour boundaries for
        // multi-day uptime). No requests, row rebuilds or hidden-window ticks.
        let interval = if seconds >= 86400 { 3600 } else { 60 };
        let wait = interval - seconds % interval;
        self.uptime_tick_scheduled = true;
        slint::Timer::single_shot(Duration::from_secs(wait), || {
            crate::with_app(|a| {
                a.uptime_tick_scheduled = false;
                if a.visible() && a.selected.is_none() && a.tab == 0 {
                    a.update_activity_summary();
                    a.schedule_uptime_tick();
                }
            })
        });
    }
    fn schedule_tick(&mut self) {
        if self.tick_scheduled
            || !self.visible()
            || self.tab != 0
            || !self.events().iter().any(|e| e["status"] == "running")
        {
            return;
        }
        self.tick_scheduled = true;
        slint::Timer::single_shot(Duration::from_millis(500), || {
            crate::with_app(|a| {
                a.tick_scheduled = false;
                if a.visible() && a.tab == 0 {
                    a.render();
                    a.schedule_tick();
                }
            })
        });
    }
    pub fn row(&mut self, id: &str) {
        if id.is_empty() {
            return;
        }
        if self.tab == 1 {
            if self.selected.is_some()
                && array(&self.changes["files"]).iter().any(|f| {
                    f["path"] == id
                        && (self.changes["source"] != "recorded" || f["diffAvailable"] == true)
                })
            {
                if self.diff_path.as_deref() == Some(id) {
                    self.diff_path = None;
                    self.pending_diff = None;
                    self.diff.clear();
                } else {
                    self.diff_path = Some(id.to_owned());
                    self.diff = "Loading diff…".into();
                    if self.busy {
                        self.pending_diff = Some(id.to_owned());
                    } else {
                        self.open_diff(id.to_owned());
                    }
                }
            }
        } else if self.tab == 0 && id.starts_with("poll-group:") {
            let exists = activity_runs(self.events())
                .into_iter()
                .any(|(start, end)| {
                    end - start > 1 && poll_group_id(&self.events()[start], start) == id
                });
            if exists {
                self.poll_group = if self.poll_group.as_deref() == Some(id) {
                    None
                } else {
                    Some(id.into())
                };
            }
        } else if self.tab == 0 && id.starts_with("inline-file:") {
            let file_id = &id["inline-file:".len()..];
            if array(&self.inline_data["files"])
                .iter()
                .any(|f| f["fileId"] == file_id && f["diffAvailable"] == true)
            {
                // File IDs are local to an activity. Only the currently open
                // file in this activity toggles the drawer closed.
                if self.editor_activity == self.inspector_id
                    && self.inline_file.as_deref() == Some(file_id)
                {
                    self.close_editor();
                    return;
                }
                self.editor_activity = self.inspector_id.clone();
                self.editor_files = self.inline_data["files"].clone();
                self.open_editor_file(file_id);
            }
        } else if self.tab == 0 && id.starts_with("editor-file:") {
            self.open_editor_file(&id["editor-file:".len()..]);
        } else if self.inspector_id.as_deref() == Some(id) {
            self.clear_details();
        } else if self.tab == 3
            && array(&self.detail()["evidence"])
                .iter()
                .any(|e| e["evidenceId"] == id)
        {
            self.clear_details();
            self.inspector_id = Some(id.into());
        } else if self.tab == 0 {
            if let Some(event) = self.current_event(id) {
                let available = can_expand(event);
                if !available {
                    return;
                }
                self.clear_details();
                self.inspector_id = Some(id.into());
                if available {
                    self.request_inline(id.into(), None);
                }
            }
        }
        self.render();
    }
    pub fn details(&mut self) {
        if self.inspector_id.as_deref() == Some("agent-details") {
            self.clear_details();
            self.render();
            return;
        }
        self.close_editor();
        self.clear_details();
        let d = self.detail();
        self.inspector = if self.selected.is_some() && !d.is_null() {
            format!("{}\n{}\n\n{}\n\nProject: {}\nWorkspace: {} ({})\nCurrent job: {}\nSession ID: {}\n\n{}",text(d,"title"),label(text(d,"status")),text(d,"summary"),text(d,"project"),text(&d["workspace"],"label"),text(&d["workspace"],"mode"),job_label(&d["job"]),text(d,"taskSessionId"),array(&d["blockers"]).iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"))
        } else {
            let m = &self.snapshot["monitor"];
            format!("Agent details\n\n{}\nVersion: {}\nRelay: {}\nConnection: {}\nCalls: {}\nErrors: {}\nActive: {}",text(m,"agentName"),text(m,"version"),text(m,"relayHost"),text(m,"connection"),m["calls"],m["errors"],m["active"])
        };
        self.inspector_id = Some("agent-details".into());
        self.render();
    }
    pub fn quit(&mut self) {
        if !self.available("agent.quit") || self.quitting {
            return;
        }
        if self.quit_tx.try_send(()).is_ok() {
            self.quitting = true;
            self.render();
        }
    }
    pub fn quit_failed(&mut self) {
        self.quitting = false;
        self.notice = "Quit was not acknowledged. Refresh before retrying.".into();
        self.render();
    }
    pub fn result(&mut self, intent: Intent, result: Result<Value, String>) {
        if !self.visible() || intent.generation != self.generation {
            return;
        }
        self.busy = false;
        match result {
            Err(code) => {
                if code == "full_presentation_permission_denied"
                    || code == "full_desktop_authorization_unavailable"
                {
                    self.saved = None;
                    self.selected = None;
                    self.scope.clear();
                    self.snapshot = Value::Null;
                    self.clear_content();
                    self.tab = 0;
                    self.connection = "Access unavailable".into();
                    self.notice = "Current access was denied. Displayed data was cleared.".into();
                } else if matches!(intent.operation, Operation::Snapshot { .. }) {
                    self.snapshot = Value::Null;
                    self.clear_content();
                    self.connection = "Agent unavailable".into();
                    self.notice = "Snapshot unavailable. Refresh to reconnect.".into();
                } else {
                    if let Operation::Command {
                        action: "changes.diff",
                        input,
                    } = &intent.operation
                    {
                        if self.diff_path.as_deref() == input["relativePath"].as_str() {
                            self.diff = format!(
                                "Diff unavailable: {}",
                                bounded(&code.replace('_', " "), 120)
                            );
                        }
                    }
                    if let Operation::Command { action, input } = &intent.operation {
                        if *action == "activity.diff"
                            && self.editor_activity.as_deref() == input["activityId"].as_str()
                            && self.inline_file.as_deref() == input["fileId"].as_str()
                        {
                            self.inline_diff =
                                json!({"state":"unavailable","reason":"Recorded diff unavailable"});
                        }
                        if self.inspector_id.as_deref() == input["activityId"].as_str() {
                            if *action == "activity.detail" {
                                self.inline_data = json!({"available":false});
                            }
                        }
                    }
                    self.notice = format!(
                        "Action unavailable: {}",
                        bounded(&code.replace('_', " "), 120)
                    );
                }
            }
            Ok(value) => match intent.operation {
                Operation::Snapshot { selected, .. } => {
                    let scope = text(&value, "scopeId").to_owned();
                    let authorized = value["sessionAccess"] != "unavailable";
                    let new_scope = scope != self.scope;
                    let sequence = value["cursor"]["sequence"].as_u64().unwrap_or(0);
                    if !new_scope
                        && sequence < self.snapshot["cursor"]["sequence"].as_u64().unwrap_or(0)
                    {
                        self.pending_refresh = true;
                    } else {
                        let mut follow = false;
                        if new_scope {
                            self.clear_content();
                            self.selected = None;
                            self.tab = 0;
                            if !self.scope.is_empty() {
                                self.pages.clear();
                                self.after.clear();
                                follow = true;
                            }
                            if !scope.is_empty() && authorized && value["monitorOnly"] != true {
                                if let Some((old, id, tab)) = &self.saved {
                                    if old == &scope {
                                        self.selected = Some(id.clone());
                                        self.tab = *tab;
                                        follow = true;
                                    }
                                }
                            }
                            self.scope = scope;
                        }
                        if !authorized
                            || (value["monitorOnly"] == true && self.selected.is_some())
                            || (value["selectedUnavailable"] == true && selected == self.selected)
                        {
                            self.selected = None;
                            self.saved = None;
                            self.tab = 0;
                            self.clear_content();
                        }
                        let previous_edits =
                            if self.tab == 1 && self.changes["source"] == "recorded" {
                                self.recorded_change_keys()
                                    .into_iter()
                                    .map(|(id, ready)| (id.to_owned(), ready))
                                    .collect::<Vec<_>>()
                            } else {
                                Vec::new()
                            };
                        self.snapshot = value;
                        self.snapshot_at = Instant::now();
                        if !self.output_job.is_empty() {
                            let position = self
                                .job_list()
                                .iter()
                                .position(|job| job["jobId"] == self.output_job);
                            if let Some(index) = position {
                                self.job_index = index as i32;
                            } else {
                                self.job_index = 0;
                                self.output_job.clear();
                                self.output.clear();
                                self.output_notice.clear();
                                self.next_seq = 0;
                            }
                        }
                        self.connection = if !authorized {
                            "Access unavailable"
                        } else {
                            match text(&self.snapshot["monitor"], "connection") {
                                "connected" => "Connected",
                                "reconnecting" | "connecting" => "Reconnecting",
                                "disconnected" | "offline" => "Relay offline",
                                _ => "Connected",
                            }
                        }
                        .into();
                        self.notice = if authorized {
                            match self.connection.as_str() {
                                "Relay offline" | "Reconnecting" => {
                                    "Showing local activity while the relay reconnects.".into()
                                }
                                _ => String::new(),
                            }
                        } else {
                            "Session access unavailable. Displayed data was cleared.".into()
                        };
                        self.remember();
                        if follow || (self.selected.is_some() && self.detail().is_null()) {
                            // A follow-up is only needed for a restored selection.
                            if selected != self.selected || follow {
                                self.refresh();
                                return;
                            }
                        }
                        if self.tab == 1
                            && self.changes["source"] == "recorded"
                            && !self.detail().is_null()
                            && self
                                .recorded_change_keys()
                                .into_iter()
                                .map(|(id, ready)| (id.to_owned(), ready))
                                .ne(previous_edits.into_iter())
                        {
                            if let Some(id) = self.selected.clone() {
                                self.command("changes.list", json!({"taskSessionId":id}));
                                if self.busy {
                                    return;
                                }
                            }
                        }
                        if !self.detail().is_null()
                            && ((self.tab == 1 && self.changes.is_null())
                                || (self.tab == 2 && self.output_job.is_empty()))
                        {
                            self.load_tab();
                            if self.busy {
                                return;
                            }
                        }
                    }
                }
                Operation::Command { action, input } => match action {
                    "activity.detail" => {
                        if self.tab == 0
                            && self.inspector_id.as_deref() == input["activityId"].as_str()
                            && value["activityId"] == input["activityId"]
                        {
                            self.inline_data = value;
                        }
                    }
                    "activity.diff" => {
                        if self.tab == 0
                            && self.editor_activity.as_deref() == input["activityId"].as_str()
                            && self.inline_file.as_deref() == input["fileId"].as_str()
                            && value["activityId"] == input["activityId"]
                            && value["fileId"] == input["fileId"]
                        {
                            self.inline_diff = value;
                        }
                    }
                    "changes.list"
                        if value["taskSessionId"] == input["taskSessionId"]
                            && matches!(text(&value, "state"), "ready" | "unavailable") =>
                    {
                        self.changes = value;
                        if self.changes["source"] == "recorded"
                            && self.diff_path.as_ref().is_some_and(|id| {
                                !array(&self.changes["files"])
                                    .iter()
                                    .any(|file| file["path"] == *id)
                            })
                        {
                            self.diff_path = None;
                            self.pending_diff = None;
                        }
                        if self.diff_path.is_none() {
                            self.diff.clear();
                        }
                    }
                    "changes.diff"
                        if value["taskSessionId"] == input["taskSessionId"]
                            && value["relativePath"] == input["relativePath"]
                            && self.diff_path.as_deref() == input["relativePath"].as_str() =>
                    {
                        self.diff = if value["state"] != "ready" {
                            format!("Diff unavailable: {}", text(&value, "reason"))
                        } else if value["binary"] == true {
                            "Binary file".into()
                        } else {
                            bounded(text(&value, "text"), 12000)
                        };
                        if value["truncated"] == true {
                            self.diff.push_str("\n[Diff truncated]");
                        }
                        if self.diff.is_empty() {
                            self.diff = "No textual diff".into();
                        }
                    }
                    "job.output" => {
                        if value["outputAvailable"] == true {
                            self.output = bounded_tail(
                                &(self.output.clone() + &bounded(text(&value, "text"), 12000)),
                                12000,
                            );
                            self.next_seq = value["nextSeq"].as_u64().unwrap_or(self.next_seq);
                            self.output_notice =
                                if value["source"] == "recorded" && value["truncated"] == true {
                                    "Recorded output · partial"
                                } else if value["source"] == "recorded" {
                                    "Recorded output"
                                } else if value["hasMore"] == true {
                                    "More output available"
                                } else if value["truncated"] == true {
                                    "Output truncated"
                                } else {
                                    ""
                                }
                                .into();
                        } else {
                            self.output.clear();
                            self.output_notice = "Output unavailable".into();
                        }
                    }
                    "changes.diff" => { /* A superseded diff must not reopen its panel. */ }
                    _ => self.notice = "Invalid presentation response.".into(),
                },
            },
        }
        if let Some((id, file)) = self.pending_inline.take() {
            self.request_inline(id, file);
            if self.busy {
                return;
            }
        }
        if let Some((activity, file)) = self.pending_editor.take() {
            self.request_inline(activity, Some(file));
            if self.busy {
                return;
            }
        }
        self.sync_inline();
        if self.busy {
            return;
        }
        self.schedule_tick();
        self.schedule_uptime_tick();
        if let Some(path) = self.pending_diff.take() {
            self.open_diff(path);
            if self.busy {
                return;
            }
        }
        self.render();
        if self.pending_refresh {
            self.pending_refresh = false;
            self.refresh();
        }
    }
    fn append_inline_activity(&self, event: &Value, rows: &mut Vec<Row>, _elapsed: u64) {
        if let Some(learn) = self.inline_data.get("learn") {
            if let Some(change) = learn.get("change") {
                rows.push(passive(
                    "learn-change",
                    text(change, "key"),
                    &format!("{} · {}", text(change, "kind"), text(change, "scope")),
                    "",
                    "meta",
                ));
                let summary = text(change, "summary");
                if !summary.is_empty() {
                    rows.push(passive("learn-summary", summary, "", "", "learn-summary"));
                } else {
                    rows.push(passive(
                        "learn-summary-unavailable",
                        "Content preview unavailable from this Learn event",
                        "",
                        "",
                        "meta",
                    ));
                }
                return;
            }
            let items = array(&learn["items"]);
            for (index, item) in items.iter().take(8).enumerate() {
                let name = text(item, "key");
                let scope = match text(item, "scope") {
                    "global" => "Global",
                    "project" => "Project",
                    "agent" => "Agent",
                    _ => continue,
                };
                rows.push(passive(
                    &format!("learn-item:{index}"),
                    name,
                    scope,
                    "",
                    "meta",
                ));
            }
            let omitted = learn["retrieved"]
                .as_u64()
                .unwrap_or(0)
                .saturating_sub(items.len() as u64);
            if omitted > 0 {
                rows.push(passive(
                    "learn-omitted",
                    &format!("{omitted} more memories"),
                    "",
                    "",
                    "meta",
                ));
            }
            return;
        }
        let status = activity_status(event);
        let files = array(&self.inline_data["files"]);
        let mut summary = label(status).to_owned();
        if !files.is_empty() {
            summary.push_str(&format!(" · {} files", files.len()));
        }
        let omitted = self.inline_data["omitted"].as_u64().unwrap_or(0);
        if omitted > 0 {
            summary.push_str(&format!(" · {omitted} omitted"));
        }
        // Duration and outcome already appear in the headline. Only show extra information.
        if !files.is_empty() || omitted > 0 {
            rows.push(passive("inline-summary", &summary, "", status, "meta"));
        }
        let error = text(event, "error");
        if status == "failed" && !error.is_empty() && files.is_empty() {
            rows.push(passive(
                "inline-error",
                &display_error(error),
                "",
                "failed",
                "meta",
            ));
        }
        for (id, key, title) in [
            ("inline-query", "query", "Search"),
            ("inline-scope", "searchScope", "Scope"),
        ] {
            let value = text(&self.inline_data, key);
            if !value.is_empty() {
                rows.push(passive(id, &format!("{title}: {value}"), "", "", "meta"));
            }
        }
        if let Some(code) = self.inline_data["exitCode"]
            .as_i64()
            .filter(|code| *code != 0)
        {
            rows.push(passive(
                "inline-exit",
                &format!("Exit code: {code}"),
                "",
                "",
                "meta",
            ));
        }
        if let Some(count) = self.inline_data["resultCount"].as_u64() {
            rows.push(passive(
                "inline-results",
                &format!("{count} results"),
                "",
                "",
                "meta",
            ));
        }
        if let Some(terminal) = self.inline_data.get("terminal") {
            let exit = terminal["exitCode"]
                .as_i64()
                .map(|n| format!(" · exit {n}"))
                .unwrap_or_default();
            let partial = if terminal["partial"] == true {
                " · bounded preview"
            } else {
                ""
            };
            rows.push(passive(
                "terminal-caption",
                &format!("Terminal output{exit}{partial}"),
                "",
                "",
                "meta",
            ));
            let output = text(terminal, "text");
            if !output.is_empty() {
                rows.push(passive(
                    "terminal-output",
                    output,
                    "",
                    "",
                    "terminal-output",
                ));
            }
        }
        if self.inline_data.is_null() && can_expand(event) {
            rows.push(passive(
                "inline-wait",
                "Loading call details…",
                "",
                "",
                "meta",
            ));
        } else if self.inline_data["available"] == false {
            rows.push(passive(
                "inline-unavailable",
                "Recorded details unavailable",
                "",
                "",
                "meta",
            ));
        }
        for file in files.iter().take(20) {
            let id = text(file, "fileId");
            let path = text(file, "path");
            if id.is_empty() || path.is_empty() {
                continue;
            }
            let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
            let kind = text(file, "kind");
            let outcome = text(file, "outcome");
            let status = if outcome == "failed" {
                "Failed"
            } else if outcome == "unknown" {
                "Unknown"
            } else {
                file_kind(kind)
            };
            let subtitle = if outcome == "failed" {
                display_error(text(file, "error"))
            } else if outcome == "completed" && kind != "read" && file["diffAvailable"] != true {
                let reason = text(file, "diffReason");
                if reason.is_empty() {
                    "Diff not captured".into()
                } else {
                    reason.into()
                }
            } else {
                parent.into()
            };
            let mut item = row(
                &format!("inline-file:{id}"),
                name,
                &subtitle,
                status,
                outcome,
            );
            item.kind = "file".into();
            item.depth = 1;
            item.icon = "file".into();
            item.interactive = file["diffAvailable"] == true;
            item.expandable = item.interactive;
            item.expanded = self.editor_activity == self.inspector_id
                && self.inline_file.as_deref() == Some(id);
            if let Some(n) = file["additions"].as_u64() {
                item.added = format!("+{n}").into();
            }
            if let Some(n) = file["deletions"].as_u64() {
                item.removed = format!("−{n}").into();
            }
            rows.push(item);
        }
        let target = if text(event, "detail").is_empty() {
            text(event, "path")
        } else {
            text(event, "detail")
        };
        if files.is_empty() && !target.is_empty() {
            rows.push(passive("inline-target", target, "", "", "meta"));
        }
    }
    fn append_inline_evidence(&self, event: &Value, rows: &mut Vec<Row>) {
        let status = text(event, "outcome");
        let outcome = event["exitCode"]
            .as_i64()
            .map(|code| format!("Exit code: {code}"))
            .unwrap_or_else(|| verification(status).to_owned());
        rows.push(passive("evidence-summary", &outcome, "", status, "meta"));
        for (id, key, title) in [
            ("evidence-kind", "kind", "Kind"),
            ("evidence-time", "observedAt", "Observed"),
        ] {
            let value = text(event, key);
            if !value.is_empty() {
                rows.push(passive(id, &format!("{title}: {value}"), "", "", "meta"));
            }
        }
    }
    fn render_editor(&self, w: &RelayWindow) {
        let call_file = self.inline_file.as_deref();
        let session_file = self.diff_path.as_deref();
        let active = if self.tab == 0 {
            call_file
        } else if self.tab == 1 {
            session_file
        } else {
            None
        };
        w.set_editor_open(active.is_some());
        let Some(id) = active else {
            if self.editor_rendered.borrow_mut().take().is_some() {
                w.set_editor_title("".into());
                w.set_editor_files(model(vec![]));
                w.set_editor_lines(model(vec![]));
            }
            return;
        };
        let (source, path, body) = if self.tab == 0 {
            let path = array(&self.editor_files)
                .iter()
                .find(|f| f["fileId"] == id)
                .map(|f| text(f, "path"))
                .unwrap_or("");
            ("Call diff", path, self.inline_diff.clone())
        } else {
            let file = array(&self.changes["files"])
                .iter()
                .find(|f| f["path"] == id);
            let recorded = self.changes["source"] == "recorded";
            let display = file
                .map(|f| text(f, "displayPath"))
                .filter(|s| !s.is_empty())
                .unwrap_or(id);
            (
                if recorded {
                    "Recorded edit"
                } else {
                    "Session changes"
                },
                display,
                json!({"state":"ready","text":self.diff,"additions":file.and_then(|f| f["additions"].as_u64()),"deletions":file.and_then(|f| f["deletions"].as_u64())}),
            )
        };
        let file_data = if self.tab == 0 {
            &self.editor_files
        } else {
            &self.changes["files"]
        };
        let identity = format!(
            "{source}:{}:{id}",
            self.editor_activity.as_deref().unwrap_or("")
        );
        let mut cache = self.editor_rendered.borrow_mut();
        if cache.as_ref().is_some_and(|(key, p, b, f)| {
            key == &identity && p == path && b == &body && f == file_data
        }) && w.get_editor_title().as_str() == path
        {
            return;
        }
        *cache = Some((identity, path.to_owned(), body.clone(), file_data.clone()));
        w.set_editor_title(path.into());
        let stats = match (body["additions"].as_u64(), body["deletions"].as_u64()) {
            (Some(a), Some(d)) => format!("{source} · +{a} −{d}"),
            _ => source.to_owned(),
        };
        w.set_editor_source(stats.into());
        w.set_editor_selected(id.into());
        let files = array(file_data);
        let rows = files
            .iter()
            .take(100)
            .filter(|f| f["kind"] != "read")
            .map(|f| {
                let path = text(f, "path");
                let file_id = if self.tab == 0 {
                    text(f, "fileId")
                } else {
                    path
                };
                let display = if text(f, "displayPath").is_empty() {
                    path
                } else {
                    text(f, "displayPath")
                };
                let (parent, name) = display.rsplit_once('/').unwrap_or(("", display));
                let mut item = row(file_id, name, parent, "", text(f, "outcome"));
                item.kind = "file".into();
                item.icon = "file".into();
                item.interactive = if self.tab == 1 && self.changes["source"] != "recorded" {
                    true
                } else {
                    f["diffAvailable"] == true
                };
                if let Some(n) = f["additions"].as_u64() {
                    item.added = format!("+{n}").into();
                }
                if let Some(n) = f["deletions"].as_u64() {
                    item.removed = format!("−{n}").into();
                }
                item
            })
            .collect::<Vec<_>>();
        if !update_rows(&w.get_editor_files(), &rows) {
            w.set_editor_files(model(rows));
        }
        let lines = diff_rows(&body);
        let width = lines
            .iter()
            .map(|r| {
                r.title
                    .chars()
                    .map(|c| {
                        if c == '\t' {
                            4
                        } else if c.is_ascii() {
                            1
                        } else {
                            2
                        }
                    })
                    .sum::<usize>()
            })
            .max()
            .unwrap_or(0)
            .min(48000)
            * 9
            + 110;
        w.set_editor_width(width as i32);
        if !update_rows(&w.get_editor_lines(), &lines) {
            w.set_editor_lines(model(lines));
        }
    }
    pub fn editor_file(&mut self, id: &str) {
        if self.tab == 0 {
            self.open_editor_file(id);
            self.render();
        } else if self.tab == 1 && self.diff_path.as_deref() != Some(id) {
            self.row(id);
        }
    }
    fn timeline_row(&self, event: &Value, index: usize, elapsed: u64) -> Row {
        let base_title = activity_title(event);
        let status = activity_status(event);
        let title = if status == "failed" && !base_title.to_lowercase().contains("failed") {
            format!("{base_title} failed")
        } else {
            base_title.to_owned()
        };
        let id = activity_id(event, index);
        let mut item = row(
            &id,
            &title,
            &activity_detail(event),
            text(event, "time"),
            status,
        );
        item.kind = "activity".into();
        item.icon = activity_icon(event).into();
        item.metrics = activity_metrics(event, elapsed).into();
        item.expandable = can_expand(event);
        item.interactive = item.expandable;
        item.expanded = item.expandable && self.inspector_id.as_deref() == Some(&id);
        if let (Some(add), Some(remove)) =
            (event["additions"].as_u64(), event["deletions"].as_u64())
        {
            item.added = format!("+{add}").into();
            item.removed = format!("−{remove}").into();
        }
        item
    }
    fn timeline_rows(&self, elapsed: u64) -> Vec<Row> {
        let events = self.events();
        let mut rows = Vec::new();
        for (start, end) in activity_runs(events) {
            let event = &events[end - 1];
            if self.issues_only && event["ok"] != false {
                continue;
            }
            if end - start > 1 {
                let id = poll_group_id(&events[start], start);
                let mut item = self.timeline_row(event, end - 1, elapsed);
                item.id = id.as_str().into();
                item.title = format!("{} ×{}", activity_title(event), end - start).into();
                item.metrics = events[start..end]
                    .iter()
                    .try_fold(0u64, |sum, e| {
                        e["durationMs"].as_u64().map(|n| sum.saturating_add(n))
                    })
                    .map(|ms| duration_label(&json!(ms)))
                    .unwrap_or_default()
                    .into();
                item.interactive = true;
                item.expandable = true;
                item.expanded = self.poll_group.as_deref() == Some(id.as_str());
                let expanded = item.expanded;
                rows.push(item);
                if expanded {
                    for index in (start..end).rev() {
                        let mut item = self.timeline_row(&events[index], index, elapsed);
                        item.depth = 1;
                        let expanded = item.expanded;
                        rows.push(item);
                        if expanded {
                            self.append_inline_activity(&events[index], &mut rows, elapsed);
                        }
                    }
                }
            } else {
                let item = self.timeline_row(event, end - 1, elapsed);
                let expanded = item.expanded;
                rows.push(item);
                if expanded {
                    self.append_inline_activity(event, &mut rows, elapsed);
                }
            }
        }
        rows
    }
    pub fn render(&self) {
        if !self.visible() {
            return;
        }
        let w = self.window.as_ref().unwrap();
        let d = self.detail();
        let selected = self.selected.as_deref().unwrap_or("");
        let session = self
            .sessions()
            .iter()
            .find(|s| s["taskSessionId"] == selected)
            .unwrap_or(d);
        let s = if d.is_null() { session } else { d };
        let elapsed_ms = self.snapshot_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let session_view =
            session_display_at(if session.is_null() { s } else { session }, elapsed_ms);
        w.set_heading(if selected.is_empty() {
            "Overview".into()
        } else if s.is_null() {
            "Loading session…".into()
        } else {
            session_view.title.clone()
        });
        w.set_metadata(if selected.is_empty() {
            text(&self.snapshot["monitor"], "agentName").into()
        } else if session_view.subtitle.is_empty() {
            session_view.trailing.clone()
        } else {
            format!("{} · {}", session_view.subtitle, session_view.trailing).into()
        });
        w.set_selected_id(selected.into());
        w.set_selected_row(
            if self.tab == 1 {
                self.diff_path.as_deref().unwrap_or("")
            } else {
                self.inspector_id.as_deref().unwrap_or("")
            }
            .into(),
        );
        let monitor = &self.snapshot["monitor"];
        self.update_activity_summary();
        w.set_errors(metric(monitor, "errors").into());
        w.set_tab(self.tab);
        w.set_issues_only(self.issues_only);
        w.set_connection(self.connection.as_str().into());
        w.set_connection_color(tone(match self.connection.as_str() {
            "Connected" => "connected",
            "Access unavailable" => "denied",
            "Connecting" => "connecting",
            _ => "disconnected",
        }));
        w.set_notice(self.notice.as_str().into());
        w.set_busy(self.busy || self.quitting);
        w.set_can_quit(self.available("agent.quit") && !self.quitting);
        w.set_inspector(self.inspector.as_str().into());
        let mut rows = vec![];
        let mut caption = String::new();
        if self.tab == 0 {
            let elapsed = self.snapshot_at.elapsed().as_millis().min(u64::MAX as u128) as u64;
            rows = self.timeline_rows(elapsed);
            if rows.is_empty() {
                caption = if self.busy {
                    "Loading activity…"
                } else {
                    "No activity to show"
                }
                .into();
            }
        } else if self.tab == 1 {
            for f in array(&self.changes["files"]).iter().take(100) {
                let stats = format!(
                    "+{}  -{}",
                    f["additions"]
                        .as_u64()
                        .map(|n| n.to_string())
                        .unwrap_or("-".into()),
                    f["deletions"]
                        .as_u64()
                        .map(|n| n.to_string())
                        .unwrap_or("-".into())
                );
                let path = text(f, "path");
                let display = text(f, "displayPath");
                let recorded = self.changes["source"] == "recorded";
                let subtitle = if recorded {
                    format!(
                        "{} · {}",
                        file_kind(text(f, "status")),
                        text(f, "sourceTime")
                    )
                } else {
                    text(f, "status").to_owned()
                };
                let mut item = row(
                    path,
                    if display.is_empty() { path } else { display },
                    &subtitle,
                    &stats,
                    if f["status"] == "deleted" {
                        "failed"
                    } else if f["status"] == "added" {
                        "completed"
                    } else {
                        ""
                    },
                );
                item.icon = "file".into();
                item.interactive = !recorded || f["diffAvailable"] == true;
                item.expandable = item.interactive;
                rows.push(item);
            }
            caption = if self.changes["state"] == "unavailable" {
                format!("Changes unavailable: {}", text(&self.changes, "reason"))
            } else if self.busy && rows.is_empty() {
                "Loading changes…".into()
            } else if rows.is_empty() {
                if self.changes["source"] == "recorded" {
                    "No recorded file edits".into()
                } else {
                    "No file changes".into()
                }
            } else {
                format!(
                    "{} {}{}",
                    rows.len(),
                    if self.changes["source"] == "recorded" {
                        "recorded file edits"
                    } else {
                        "files"
                    },
                    if self.changes["truncated"] == true {
                        " · partial"
                    } else {
                        ""
                    }
                )
            };
        } else if self.tab == 3 {
            for e in array(&d["evidence"]).iter().take(16) {
                let id = text(e, "evidenceId");
                let outcome = e["exitCode"]
                    .as_i64()
                    .map(|code| format!("Exit {code}"))
                    .unwrap_or_else(|| verification(text(e, "outcome")).to_owned());
                let mut item = row(
                    id,
                    text(e, "checkId"),
                    text(e, "kind"),
                    &outcome,
                    text(e, "outcome"),
                );
                item.icon = "activity".into();
                item.expandable = true;
                item.expanded = self.inspector_id.as_deref() == Some(id);
                let expanded = item.expanded;
                rows.push(item);
                if expanded {
                    self.append_inline_evidence(e, &mut rows);
                }
            }
            if rows.is_empty() {
                caption = "No verification recorded".into();
            }
        } else {
            caption = if self.job_list().is_empty() {
                "No recorded terminal output".into()
            } else if self.busy {
                "Reading output…".into()
            } else {
                self.output_notice.clone()
            };
        }
        if self.tab == 0 && self.snapshot["activityCompacted"] == true {
            if !caption.is_empty() {
                caption.push_str(" · ");
            }
            caption.push_str("Some activity labels shortened");
        }
        if self.tab == 0 && self.snapshot["monitorOnly"] == true && self.snapshot["partial"] == true {
            if !caption.is_empty() {
                caption.push_str(" · ");
            }
            caption.push_str("Some activity rows could not fit");
        }
        if d["historyGap"] == true || d["detailPartial"] == true {
            if !caption.is_empty() {
                caption.push_str(" · ");
            }
            caption.push_str("Some details are not shown");
        }
        let view = format!("{}:{}:{}", selected, self.tab, self.issues_only);
        let mut previous_view = self.scroll_scope.borrow_mut();
        let old = w.get_rows();
        let changed = !same_rows(&old, &rows);
        let reset = *previous_view != view;
        let y = if reset || self.tab != 0 {
            0.0
        } else {
            anchored_scroll(&old, &rows, w.get_activity_y())
        };
        if changed && !update_rows(&old, &rows) {
            w.set_rows(model(rows));
        }
        if reset || (changed && self.tab == 0) {
            w.set_activity_y(y);
        }
        *previous_view = view;
        w.set_panel_caption(caption.into());
        self.render_editor(w);
        w.set_content(if self.tab == 2 {
            self.output.as_str().into()
        } else {
            SharedString::default()
        });
        let jobs = self
            .job_list()
            .iter()
            .enumerate()
            .map(|(i, j)| {
                SharedString::from(if j["state"] == "recorded" {
                    format!("{} · {}", text(j, "time"), text(j, "label"))
                } else {
                    format!("Job {} · {}", i + 1, job_label(j))
                })
            })
            .collect::<Vec<_>>();
        if w.get_jobs().iter().ne(jobs.iter().cloned()) {
            w.set_jobs(model(jobs));
        }
        w.set_job_index(self.job_index);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn app() -> App {
        let (tx, _) = watch::channel(None);
        let (quit_tx, _) = mpsc::channel(1);
        App::new(tx, quit_tx)
    }
    #[test]
    fn long_diff_lines_are_preserved_for_horizontal_scrolling() {
        let long = format!("+{}", "a".repeat(3500));
        let rows =
            diff_rows(&json!({"state":"ready","text":format!("@@ -1,1 +1,1 @@\n-old\n{long}")}));
        assert_eq!(rows[2].title.as_str(), long);
        assert_eq!(rows[2].trailing.as_str(), "1");
        assert_eq!(rows.len(), 3);
    }
    #[test]
    fn uptime_uses_agent_lifetime_and_advances_during_idle() {
        let monitor = json!({"calls":264,"active":0,"uptimeSeconds":8040});
        assert_eq!(activity_summary(&monitor, 0), "264 calls  ·  Up 2h 14m");
        assert_eq!(activity_summary(&monitor, 59), "264 calls  ·  Up 2h 14m");
        assert_eq!(activity_summary(&monitor, 60), "264 calls  ·  Up 2h 15m");
        assert_eq!(
            activity_summary(&json!({"calls":1,"uptimeSeconds":0}), 1),
            "1 call  ·  Up <1m"
        );
        assert_eq!(
            activity_summary(&json!({"uptimeSeconds":90061}), 0),
            "Up 1d 1h"
        );
        assert_eq!(activity_summary(&json!({"calls":3}), 60), "3 calls");
        assert_eq!(activity_summary(&json!({"uptimeSeconds":-1}), 60), "");
        assert_eq!(activity_summary(&Value::Null, 60), "");
    }
    #[test]
    fn overview_uses_live_calls_without_session_and_details_toggle() {
        let mut a = app();
        a.snapshot = json!({"monitor":{"calls":3,"activity":[{"requestId":"monitor-1","operation":"Read Main.kt","action":"fs.read","project":"sample","ok":true,"hasDetails":true},{"requestId":"monitor-2","operation":"Check lifecycle","action":"agent.lifecycle.status","project":"sample","ok":true}]}});
        assert_eq!(metric(&a.snapshot["monitor"], "calls"), "3");
        assert_eq!(a.events().len(), 2);
        a.row("monitor-1");
        assert!(a.inspector.is_empty());
        let mut rows = vec![];
        a.append_inline_activity(a.current_event("monitor-1").unwrap(), &mut rows, 0);
        assert_eq!(rows[0].title.as_str(), "Recorded details unavailable");
        assert_eq!(a.inspector_id.as_deref(), Some("monitor-1"));
        a.row("monitor-2");
        assert_eq!(a.inspector_id.as_deref(), Some("monitor-1"));
        a.row("monitor-1");
        assert!(a.inspector.is_empty());
        assert!(a.inspector_id.is_none());
    }
    #[test]
    fn polling_groups_only_adjacent_successful_calls_of_the_same_job() {
        let mut a = app();
        a.snapshot = json!({"monitor":{"activity":[
            {"requestId":"a","action":"terminal.read","pollKey":"job-a","ok":true,"durationMs":20},
            {"requestId":"b","action":"terminal.read.compact","pollKey":"job-a","ok":true,"durationMs":30},
            {"requestId":"c","action":"terminal.read","pollKey":"job-a","ok":false,"status":"failed"},
            {"requestId":"d","action":"terminal.read","pollKey":"job-a","ok":true,"durationMs":40},
            {"requestId":"e","action":"terminal.read","pollKey":"job-b","ok":true,"durationMs":50}
        ]}});
        let rows = a.timeline_rows(0);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[3].id.as_str(), "poll-group:a");
        assert_eq!(rows[3].metrics.as_str(), "50 ms");
        assert!(rows[2].failed);
        a.row("poll-group:a");
        let rows = a.timeline_rows(0);
        assert_eq!(rows.len(), 6);
        assert_eq!(rows[4].id.as_str(), "b");
        assert_eq!(rows[5].id.as_str(), "a");
        a.issues_only = true;
        assert_eq!(a.timeline_rows(0).len(), 1);
    }
    #[test]
    fn scroll_anchor_tracks_retained_row_and_offset() {
        let mut one = row("one", "one", "", "", "");
        one.kind = "activity".into();
        let mut two = one.clone();
        two.id = "two".into();
        let mut three = one.clone();
        three.id = "three".into();
        let old = model(vec![one.clone(), two.clone()]);
        let new = vec![three, one, two];
        assert_eq!(anchored_scroll(&old, &new, -37.0), -69.0);
        assert_eq!(anchored_scroll(&old, &new, 0.0), 0.0);
    }
    #[test]
    fn session_status_uses_observed_activity_without_inventing_completion() {
        let idle = session_display(
            &json!({"taskSessionId":"s","title":"Chat deadbeef","project":"relay","status":"active","liveStatus":"idle"}),
        );
        assert_eq!(idle.title.as_str(), "relay");
        assert_eq!(idle.trailing.as_str(), "Idle");
        let running = session_display(
            &json!({"taskSessionId":"s","title":"Chat deadbeef","status":"active","liveStatus":"working"}),
        );
        assert_eq!(running.trailing.as_str(), "Active");
        let unknown = session_display(
            &json!({"taskSessionId":"s","title":"Chat deadbeef","status":"active"}),
        );
        assert_eq!(unknown.trailing.as_str(), "No activity");
        let recent = json!({"taskSessionId":"s","status":"active","liveStatus":"active","activeForMs":60000});
        assert_eq!(
            session_display_at(&recent, 59999).trailing.as_str(),
            "Active"
        );
        assert_eq!(session_display_at(&recent, 60000).trailing.as_str(), "Idle");
    }
    #[test]
    fn learn_inline_details_display_only_bounded_metadata() {
        let mut a = app();
        a.inline_data = json!({"learn":{"retrieved":3,"items":[{"key":"coding-style","scope":"global","kind":"coding_style"}]}});
        let mut rows = vec![];
        a.append_inline_activity(&json!({"ok":true,"hasDetails":true}), &mut rows, 0);
        assert_eq!(rows[0].title.as_str(), "coding-style");
        assert_eq!(rows[0].trailing.as_str(), "Global");
        assert_eq!(rows[1].title.as_str(), "2 more memories");
        a.inline_data = json!({"learn":{"change":{"key":"native-layout","scope":"project","summary":"Keep the session list compact"}}});
        rows.clear();
        a.append_inline_activity(&json!({"ok":true,"hasDetails":true}), &mut rows, 0);
        assert_eq!(rows[0].title.as_str(), "native-layout");
        assert_eq!(rows[1].title.as_str(), "Keep the session list compact");
        assert_eq!(rows[1].kind.as_str(), "learn-summary");
    }
    #[test]
    fn changes_click_queues_during_refresh_and_same_click_collapses() {
        let mut a = app();
        a.selected = Some("s".into());
        a.tab = 1;
        a.busy = true;
        a.changes = json!({"files":[{"path":"a.kt"},{"path":"b.kt"}]});
        a.row("a.kt");
        assert_eq!(a.pending_diff.as_deref(), Some("a.kt"));
        assert_eq!(a.diff_path.as_deref(), Some("a.kt"));
        a.row("b.kt");
        assert_eq!(a.pending_diff.as_deref(), Some("b.kt"));
        a.row("b.kt");
        assert!(a.pending_diff.is_none());
        assert!(a.diff.is_empty());
        assert!(a.diff_path.is_none());
    }
    #[test]
    fn evidence_row_toggles_without_changing_session() {
        let mut a = app();
        a.selected = Some("s".into());
        a.tab = 3;
        a.snapshot = json!({"detail":{"taskSessionId":"s","evidence":[{"evidenceId":"e","outcome":"pass","checkId":"test"}]}});
        a.row("e");
        let mut rows = vec![];
        a.append_inline_evidence(&a.detail()["evidence"][0], &mut rows);
        assert_eq!(rows[0].title.as_str(), "Passed");
        a.row("e");
        assert!(a.inspector.is_empty());
        assert_eq!(a.selected.as_deref(), Some("s"));
    }
    #[test]
    fn call_metadata_and_icons_use_measured_values() {
        let e = json!({"action":"full.workspace.read","operation":"Read 3 files","project":"sample","ok":false,"error":"full_workspace_unavailable","requestBytes":512,"responseBytes":2048,"durationMs":42});
        assert_eq!(activity_icon(&e), "read");
        assert_eq!(activity_metrics(&e, 0), "42 ms");
        assert_eq!(
            activity_metrics(&json!({"status":"running","elapsedMs":1000}), 500),
            "1.5 s"
        );
        assert_eq!(activity_detail(&e), "sample · full workspace unavailable");
        assert_eq!(activity_metrics(&json!({}), 0), "");
        assert_eq!(
            activity_icon(&json!({"action":"fs.editMany","operation":"Edit 2 files"})),
            "write"
        );
    }
    #[test]
    fn inline_files_and_recorded_diff_toggle_independently() {
        let mut a = app();
        a.snapshot = json!({"monitor":{"activity":[{"requestId":"monitor-1","operation":"Edit 2 files","status":"done","ok":true,"hasDetails":true}]}});
        a.row("monitor-1");
        a.inline_data = json!({"available":true,"files":[{"fileId":"0","path":"src/ภาษาไทย.kt","kind":"modified","outcome":"completed","diffAvailable":true,"additions":2,"deletions":1},{"fileId":"1","path":"src/b.kt","kind":"modified","outcome":"failed","diffAvailable":false,"error":"target_changed"}]});
        a.row("inline-file:0");
        a.inline_diff = json!({"state":"ready","text":"@@ -1 +1,2 @@\n-old\n+new\n+ไทย","additions":2,"deletions":1});
        let mut rows = vec![];
        a.append_inline_activity(a.current_event("monitor-1").unwrap(), &mut rows, 0);
        assert!(rows
            .iter()
            .any(|r| r.title.as_str() == "ภาษาไทย.kt" && r.added.as_str() == "+2"));
        assert!(!rows.iter().any(|r| r.kind.as_str().starts_with("diff-")));
        assert!(diff_rows(&a.inline_diff)
            .iter()
            .any(|r| r.kind.as_str() == "diff-add"
                && r.title.as_str() == "+ไทย"
                && r.trailing.as_str() == "2"));
        assert!(rows.iter().any(|r| r.title.as_str() == "b.kt" && r.failed));
        assert!(rows
            .iter()
            .any(|r| r.title.as_str() == "b.kt" && !r.interactive));
        a.row("monitor-1");
        assert!(a.inline_data.is_null());
        assert_eq!(a.inline_file.as_deref(), Some("0"));
        assert!(!a.inline_diff.is_null());
        a.close_editor();
        assert!(a.inline_file.is_none());
        assert!(a.inline_diff.is_null());
    }
    #[test]
    fn inline_file_click_toggles_drawer_without_collapsing_activity() {
        let mut a = app();
        a.snapshot = json!({"commands":{"activity.diff":{"available":true}},"monitor":{"activity":[
            {"requestId":"edit-a","hasDetails":true},
            {"requestId":"edit-b","hasDetails":true}
        ]}});
        a.inspector_id = Some("edit-a".into());
        a.inline_data = json!({"available":true,"files":[
            {"fileId":"0","path":"src/a.kt","diffAvailable":true},
            {"fileId":"1","path":"src/b.kt","diffAvailable":true}
        ]});
        let details = a.inline_data.clone();

        a.row("inline-file:0");
        a.inline_diff = json!({"activityId":"edit-a","fileId":"0","state":"ready","text":"+a"});
        a.row("inline-file:0");
        assert!(a.inline_file.is_none());
        assert!(a.editor_activity.is_none());
        assert!(a.inline_diff.is_null());
        assert_eq!(a.inspector_id.as_deref(), Some("edit-a"));
        assert_eq!(a.inline_data, details);

        a.row("inline-file:0");
        assert_eq!(a.inline_file.as_deref(), Some("0"));
        a.row("inline-file:1");
        assert_eq!(a.inline_file.as_deref(), Some("1"));
        a.inline_diff = json!({"activityId":"edit-a","fileId":"1","state":"ready","text":"+b"});
        // The drawer's own file navigator remains a selector, not a toggle.
        a.row("editor-file:1");
        assert_eq!(a.inline_file.as_deref(), Some("1"));

        // Another edit may reuse the same file ID. It must switch, not close.
        a.inspector_id = Some("edit-b".into());
        a.inline_data = json!({"available":true,"files":[
            {"fileId":"1","path":"src/c.kt","diffAvailable":true}
        ]});
        a.row("inline-file:1");
        assert_eq!(a.editor_activity.as_deref(), Some("edit-b"));
        assert_eq!(a.inline_file.as_deref(), Some("1"));
        assert_eq!(a.editor_files[0]["path"], "src/c.kt");
        assert!(a.inline_diff.is_null());

        // A second click while waiting for another request clears the queued
        // diff. Late replies are gated by editor_activity and inline_file.
        a.busy = true;
        a.row("inline-file:1");
        assert!(a.inline_file.is_none());
        a.row("inline-file:1");
        assert_eq!(a.pending_editor, Some(("edit-b".into(), "1".into())));
        a.row("inline-file:1");
        assert!(a.pending_editor.is_none());
        assert!(a.editor_activity.is_none());
        assert!(a.inline_file.is_none());
        assert_eq!(a.inspector_id.as_deref(), Some("edit-b"));
    }
    #[test]
    fn search_rows_have_query_and_semantic_icon() {
        let event = json!({"action":"terminal.exec","operation":"Search project files","project":"chat-relay","query":"refreshAuthority","ok":true});
        assert_eq!(activity_icon(&event), "search");
        assert_eq!(
            activity_detail(&event),
            "chat-relay · Query: “refreshAuthority”"
        );
        assert!(!can_expand(&event));
    }
    #[test]
    fn unicode_bounds_do_not_split_utf8() {
        assert_eq!(bounded("น้ำผึ้ง", 3), "น้ำ");
        assert_eq!(bounded_tail("abกุ้ง", 4), "กุ้ง");
    }
    #[test]
    fn failed_jobs_are_not_success() {
        assert_eq!(job_label(&json!({"state":"exited","exitCode":1})), "Failed");
        assert_eq!(
            job_label(&json!({"state":"exited","exitCode":0,"signal":"SIGTERM"})),
            "Failed"
        );
    }
    #[test]
    fn command_labels_do_not_infer_intent_from_user_text() {
        assert_eq!(
            event_title(&json!({"action":"terminal.exec","operation":"Delete files"})),
            "Run command"
        );
    }
}
