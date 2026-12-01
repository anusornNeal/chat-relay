use crate::{transport, RelayWindow, Row};
use serde_json::{json, Value};
use slint::{Color, Model, ModelRc, SharedString, VecModel};
use std::time::Duration;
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
        "active" | "running" | "connected" | "completed" | "passed" | "pass" => (131, 198, 163),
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
    }
}
fn model<T: Clone + 'static>(items: Vec<T>) -> ModelRc<T> {
    ModelRc::new(VecModel::from(items))
}
// Do not recreate delegates on every live event: a refresh during a click
// must not remove the pressed row or reset the scroll position.
fn same_rows(old: &ModelRc<Row>, new: &[Row]) -> bool {
    old.row_count() == new.len()
        && old.iter().zip(new).all(|(a, b)| {
            a.id == b.id
                && a.title == b.title
                && a.subtitle == b.subtitle
                && a.trailing == b.trailing
                && a.tone == b.tone
                && a.icon == b.icon
                && a.metrics == b.metrics
                && a.failed == b.failed
        })
}
fn contains(query: &str, parts: &[&str]) -> bool {
    query.is_empty()
        || parts
            .iter()
            .any(|part| part.to_lowercase().contains(&query.to_lowercase()))
}
fn metric(v: &Value, key: &str) -> String {
    v[key]
        .as_u64()
        .map(|n| n.to_string())
        .unwrap_or_else(|| "—".into())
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
    } else if action.contains("search") || action.contains("symbols") {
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
fn byte_label(value: &Value) -> String {
    let Some(n) = value.as_u64() else {
        return "—".into();
    };
    if n < 1024 {
        format!("{n} B")
    } else if n < 1048576 {
        format!("{:.1} KB", n as f64 / 1024.)
    } else {
        format!("{:.1} MB", n as f64 / 1048576.)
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
fn activity_metrics(event: &Value) -> String {
    if event["requestBytes"].is_u64() || event["responseBytes"].is_u64() {
        format!(
            "↑{}  ↓{}",
            byte_label(&event["requestBytes"]),
            byte_label(&event["responseBytes"])
        )
    } else {
        duration_label(&event["durationMs"])
    }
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
    if event["ok"] == false {
        if error.is_empty() {
            parts.push("Failed");
        } else {
            parts.push(error);
        }
    }
    if text(event, "status") == "running" {
        parts.push("Running");
    }
    parts.join(" · ")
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
    pub session_search: String,
    pub activity_search: String,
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
            session_search: String::new(),
            activity_search: String::new(),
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
        self.changes = Value::Null;
        self.diff.clear();
        self.diff_path = None;
        self.pending_diff = None;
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
    pub fn close(&mut self) {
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
        self.session_search.clear();
        self.activity_search.clear();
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
        self.activity_search.clear();
        self.issues_only = false;
        self.remember();
        self.refresh();
    }
    pub fn clear_details(&mut self) {
        self.inspector.clear();
        self.inspector_id = None;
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
        self.activity_search.clear();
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
    pub fn row(&mut self, id: &str) {
        if id.is_empty() {
            return;
        }
        if self.tab == 1 {
            if self.selected.is_some()
                && array(&self.changes["files"])
                    .iter()
                    .any(|f| f["path"] == id)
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
        } else if self.inspector_id.as_deref() == Some(id) {
            self.clear_details();
        } else if self.tab == 3 {
            if let Some(e) = array(&self.detail()["evidence"])
                .iter()
                .find(|e| e["evidenceId"] == id)
            {
                self.inspector=format!("Verification record\n{}\n\nCheck: {}\nKind: {}\nObserved: {}\nEvidence ID: {}\n\nRecorded result; current inputs may have changed.",verification(text(e,"outcome")),text(e,"checkId"),text(e,"kind"),text(e,"observedAt"),id);
                self.inspector_id = Some(id.to_owned());
            }
        } else if self.tab == 0 {
            if let Some(e) = self
                .events()
                .iter()
                .enumerate()
                .find_map(|(index, e)| (activity_id(e, index) == id).then_some(e))
            {
                self.inspector = format!(
                    "{}\n\nAction: {}\nProject: {}\nTarget: {}\nTime: {}\nStatus: {}\nDuration: {}\nSent: {}\nReceived: {}\nError: {}\nRequest ID: {}",
                    activity_title(e),
                    text(e, "action"),
                    text(e, "project"),
                    if text(e,"detail").is_empty(){text(e,"path")}else{text(e,"detail")},
                    text(e, "at"),
                    if e["ok"]==false { "Failed" } else if e["ok"]==true { "Completed" } else {label(text(e,"status"))},
                    duration_label(&e["durationMs"]),
                    byte_label(&e["requestBytes"]),byte_label(&e["responseBytes"]),text(e,"error"),
                    text(e,"requestId")
                );
                self.inspector_id = Some(id.to_owned());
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
                            if !scope.is_empty() && authorized {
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
                            || (value["selectedUnavailable"] == true && selected == self.selected)
                        {
                            self.selected = None;
                            self.saved = None;
                            self.tab = 0;
                            self.clear_content();
                        }
                        self.snapshot = value;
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
                            String::new()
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
                    "changes.list"
                        if value["taskSessionId"] == input["taskSessionId"]
                            && matches!(text(&value, "state"), "ready" | "unavailable") =>
                    {
                        self.changes = value;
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
                            self.output_notice = if value["hasMore"] == true {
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
        let heading = if selected.is_empty() {
            "Overview"
        } else if text(s, "title").is_empty() {
            "Loading session…"
        } else {
            text(s, "title")
        };
        w.set_heading(heading.into());
        w.set_metadata(if selected.is_empty() {
            text(&self.snapshot["monitor"], "agentName").into()
        } else {
            format!("{} · {}", text(s, "project"), label(text(s, "status"))).into()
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
        w.set_calls(metric(monitor, "calls").into());
        w.set_active_calls(metric(monitor, "active").into());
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
        w.set_has_next(!text(&self.snapshot, "next").is_empty());
        w.set_has_previous(!self.pages.is_empty());
        w.set_inspector(self.inspector.as_str().into());
        let sessions = self
            .sessions()
            .iter()
            .take(100)
            .filter(|s| {
                transport::valid_id(text(s, "taskSessionId"))
                    && contains(
                        &self.session_search,
                        &[text(s, "title"), text(s, "project"), text(s, "taskKey")],
                    )
            })
            .map(|s| {
                row(
                    text(s, "taskSessionId"),
                    if text(s, "title").is_empty() {
                        "Untitled session"
                    } else {
                        text(s, "title")
                    },
                    text(s, "project"),
                    label(text(s, "status")),
                    text(s, "status"),
                )
            })
            .collect::<Vec<_>>();
        if !same_rows(&w.get_sessions(), &sessions) {
            w.set_sessions(model(sessions));
        }
        let mut rows = vec![];
        let mut caption = String::new();
        if self.tab == 0 {
            for (index, e) in self.events().iter().enumerate().rev().take(100) {
                let title = activity_title(e);
                let detail = activity_detail(e);
                if (!self.issues_only || e["ok"] == false)
                    && contains(
                        &self.activity_search,
                        &[title, &detail, text(e, "project"), text(e, "action")],
                    )
                {
                    let status = if e["ok"] == false {
                        "failed"
                    } else if e["ok"] == true {
                        "completed"
                    } else {
                        text(e, "status")
                    };
                    let mut item = row(
                        &activity_id(e, index),
                        title,
                        &detail,
                        text(e, "time"),
                        status,
                    );
                    item.icon = activity_icon(e).into();
                    item.metrics = activity_metrics(e).into();
                    rows.push(item);
                }
            }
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
                rows.push(row(
                    path,
                    path,
                    text(f, "status"),
                    &stats,
                    if f["status"] == "deleted" {
                        "failed"
                    } else if f["status"] == "added" {
                        "completed"
                    } else {
                        ""
                    },
                ));
            }
            caption = if self.changes["state"] == "unavailable" {
                format!("Changes unavailable: {}", text(&self.changes, "reason"))
            } else if self.busy && rows.is_empty() {
                "Loading changes…".into()
            } else if rows.is_empty() {
                "No file changes".into()
            } else {
                format!(
                    "{} files{}",
                    rows.len(),
                    if self.changes["truncated"] == true {
                        " · partial"
                    } else {
                        ""
                    }
                )
            };
        } else if self.tab == 3 {
            for e in array(&d["evidence"]).iter().take(16) {
                rows.push(row(
                    text(e, "evidenceId"),
                    text(e, "checkId"),
                    text(e, "kind"),
                    verification(text(e, "outcome")),
                    text(e, "outcome"),
                ));
            }
            if rows.is_empty() {
                caption = "No verification recorded".into();
            }
        } else {
            caption = if self.job_list().is_empty() {
                "No job output".into()
            } else if self.busy {
                "Reading output…".into()
            } else {
                self.output_notice.clone()
            };
        }
        if d["historyGap"] == true || d["detailPartial"] == true {
            if !caption.is_empty() {
                caption.push_str(" · ");
            }
            caption.push_str("Some details are not shown");
        }
        if !same_rows(&w.get_rows(), &rows) {
            w.set_rows(model(rows));
        }
        w.set_panel_caption(caption.into());
        w.set_content(if self.tab == 1 {
            self.diff.as_str().into()
        } else if self.tab == 2 {
            self.output.as_str().into()
        } else {
            SharedString::default()
        });
        let jobs = self
            .job_list()
            .iter()
            .enumerate()
            .map(|(i, j)| SharedString::from(format!("Job {} · {}", i + 1, job_label(j))))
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
    fn overview_uses_live_calls_without_session_and_details_toggle() {
        let mut a = app();
        a.snapshot = json!({"monitor":{"calls":3,"activity":[{"requestId":"monitor-1","operation":"Read Main.kt","action":"fs.read","project":"sample","ok":true},{"requestId":"monitor-2","operation":"Read Main.kt","action":"fs.read","project":"sample","ok":false}]}});
        assert_eq!(metric(&a.snapshot["monitor"], "calls"), "3");
        assert_eq!(a.events().len(), 2);
        a.row("monitor-1");
        assert!(a.inspector.contains("Read Main.kt"));
        assert_eq!(a.inspector_id.as_deref(), Some("monitor-1"));
        a.row("monitor-2");
        assert!(a.inspector.contains("Failed"));
        a.row("monitor-2");
        assert!(a.inspector.is_empty());
        assert!(a.inspector_id.is_none());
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
        assert!(a.inspector.contains("Passed"));
        a.row("e");
        assert!(a.inspector.is_empty());
        assert_eq!(a.selected.as_deref(), Some("s"));
    }
    #[test]
    fn call_metadata_and_icons_use_measured_values() {
        let e = json!({"action":"full.workspace.read","operation":"Read 3 files","project":"sample","ok":false,"error":"full_workspace_unavailable","requestBytes":512,"responseBytes":2048,"durationMs":42});
        assert_eq!(activity_icon(&e), "read");
        assert_eq!(activity_metrics(&e), "↑512 B  ↓2.0 KB");
        assert_eq!(activity_detail(&e), "sample · full_workspace_unavailable");
        assert_eq!(activity_metrics(&json!({})), "");
        assert_eq!(
            activity_icon(&json!({"action":"fs.editMany","operation":"Edit 2 files"})),
            "write"
        );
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
