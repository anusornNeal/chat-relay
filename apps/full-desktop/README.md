# Full desktop companion

The monitor uses Rust/Tauri 2 with a Svelte 5 + TypeScript frontend on every target. Windows uses Microsoft Edge WebView2. Production loads only the packaged Vite assets and locally bundled fonts: LINE Seed Sans TH for human text, Inter for compact metadata, and the system Consolas monospace face with fallbacks. Font licenses are shipped alongside the assets. No remote font or application content is fetched.

## Read-only workspace

Core creates the authenticated local presentation endpoint after verified artifact resolution. The native process receives a private bootstrap; no account token or control credential enters JavaScript. The endpoint binds the verified account and agent. Snapshot reads revalidate authorization on demand (at most five seconds cached); output and Changes reads check current grants again. Cancelled or stale authorization cannot grant a late operation. Startup scopes remain an upper bound.

The compact sidebar and workspace provide Activity, Changes, Output and Evidence. Details opens on demand. Session titles preserve the user's text and fall back to `Untitled session`; technical IDs appear only in Details with an explicit copy action. Connection health, session lifecycle and job outcome are separate. A completed job is not proof of verification, and an unknown exit outcome remains `Outcome unknown`.

The GUI accepts only `job.output`, `changes.list`, `changes.diff` and explicit confirmed `agent.quit`. ChatGPT/MCP owns session creation, execution, cancellation and deletion. Navigation never mutates a task. Local connection and lifecycle controls remain available when account task access is unavailable.

Changes reads the current authorized Git workspace, including tracked, deleted, renamed and untracked files. It returns bounded metadata and lazily loads one expanded unified diff. It does not create checkpoints, stage files or run user Git filters, external diff drivers or text conversion. Sensitive paths, symlinks and path escapes are rejected. Binary, oversized, unavailable and truncated results are identified explicitly; unavailable counts are not presented as zero. The current working tree can change between reads, so refresh is explicit and inconsistent reads are discarded. If a running operation holds an exclusive workspace lease, the monitor uses a short bounded admission wait and reports that the workspace is busy; it never weakens the lease. Refresh after the operation finishes to read current changes. Closing the view also cancels queued read admission.

Session pages contain at most 32 rows plus selected detail. Recent activity and changed files are bounded to 100 rows; output and diff text to 12,000 characters. UTF-8 transport payloads are independently bounded. Output is fetched on demand and common credential patterns are redacted; arbitrary secrets cannot be reliably recognized. Evidence shows recorded outcomes without claiming current freshness. Production never falls back to synthetic sessions.

## Close, reopen and quit

`remote --full` starts the existing local agent and its detached monitor. `--full --plain` retains a foreground diagnostic runner, while `--full --headless` has neither GUI nor TUI.

X destroys the native window and its WebView. The native tray, existing Core, Full host and active jobs continue. Pending UI reads are cancelled on disposal, including server-side work when the local client disconnects. A small native event subscription listens for same-owner reopen requests; no hidden page, DOM, diff renderer or JavaScript timer remains. Open creates a new window, or focuses the existing one. A lifecycle state machine coalesces concurrent opens and close/reopen races.

Only scoped selection, active tab and scroll offsets are persisted in the WebView profile; content, output and diffs are not persisted. A new view restores valid metadata, obtains a current authorized snapshot and discards stale cursors/results. Deleted sessions and scope/authority changes clear private selection and detail. Window bounds are retained for the current native process.

Quit agent is separate from X and requires confirmation. It invokes the existing graceful agent shutdown path. Once confirmed, that shutdown request survives window disposal. A GUI crash alone does not stop Core or its jobs.

## Development and verification

Use a Node version supported by Full runtime policy, not an arbitrary `node` from PATH.

- Frontend: `npm ci` then `npm run build` in this directory.
- Native: `cargo build --locked --release --manifest-path apps/full-desktop/src-tauri/Cargo.toml` from the repository root, after building frontend assets. The executable remains `chat-relay-full-desktop[.exe]`.
- Focused contracts: `node --test test/full-desktop/*.test.mjs test/full-host/*.test.mjs`, plus affected integration suites.
- Native lifecycle tests: `cargo test --locked --release --manifest-path apps/full-desktop/src-tauri/Cargo.toml`.
- `scripts/full-packaging/webview-smoke.mjs --binary <release-exe> --output <evidence-directory> --playwright <playwright-entry> --cycles 20 --soak-minutes 0` drives the actual Windows release WebView against an authenticated, controlled provider. It captures layout/state screenshots and exercises disposal/restoration and close/reopen cycles. CDP is enabled only for that disposable test child. Add `--changes-edge-cases` to exercise added/deleted Git hunks, truncation, and controlled binary/unavailable source states. Add `--acceptance-details` for duplicate-title identity, clipboard copy, deterministic operation labels, the full session-state matrix, connection uncertainty, and invalid restoration across window disposal.
- For sustained resource measurement, use that harness with `--soak-only --soak-observer minimal --soak-minutes 30 --soak-tab-ticks 15`. This launches a fresh process/profile and does not attach Playwright until after the stream and idle measurements. A bounded raw observer samples heap/DOM counters and switches tabs without enabling Network/Debugger/Log event domains. The observer still has evaluation/serialization overhead; OS metrics and live counters must be interpreted together.
- `scripts/full-packaging/gui-overhaul-live.mjs` exercises an isolated installed candidate with a real loopback Worker, Core, Full host and owned jobs. Its report distinguishes live integration from controlled fault-state UI evidence. The older `gui-demo.mjs` documents the preceding Win32 renderer and is not a Tauri acceptance test.

If private committed memory grows during an observed run, `--cycles 1 --soak-minutes 0 --retention-probe-minutes 2` compares the same native window under a fixed Activity workload with CDP attached, fully detached, and reattached (two minutes each). It records process identities, request throughput, OS memory, and JS heap/DOM counters without forced garbage collection. That comparison reuses a previously instrumented page; use the fresh `--soak-only` mode when prior observer history is a confound. A successful script exit alone is not a memory acceptance verdict: distinguish live data retention, allocator behavior, and observer overhead before concluding.

Visual QA compares the actual build with the frozen approved preview, including compact and narrow viewports, loading, empty, denied and offline states. Unit tests, fixture screenshots and successful compilation do not establish live authorization, job continuity or graceful shutdown.

Measure the whole relevant process tree under the same workload with the window visible and disposed. Report resident working set, private working set and private commit separately: resident sums can double-count shared pages. There is no agreed absolute memory cap for this redesign. Tray measurements must show an actual reduction without continuing growth during repeated reopen and sustained activity. Windows evidence does not establish macOS or Linux runtime acceptance.

Candidate builds are local verification artifacts; publication and platform signing require their own authorization and evidence.
