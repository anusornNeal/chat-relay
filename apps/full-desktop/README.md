# Full desktop companion

The companion uses the same account-bound presentation contract on every target. Windows uses a small Rust Win32 renderer with standard keyboard-accessible controls; it does not start WebView2. macOS and Linux use the existing Tauri + Svelte renderer. The Windows change removes the browser process tree rather than substituting private bytes for the total working-set budget. Actual process-tree measurements are required before reporting the <=150 MB target as passed.

## Live data and actions

Core creates the local authenticated presentation endpoint only after verified artifact resolution. The native process receives a private bootstrap; no account token or control credential enters JavaScript. The server binds the local verified account and agent. Snapshot reads revalidate authorization on demand (at most five seconds cached); every typed mutation checks current grants again. Out-of-order or cancelled authorization cannot grant a late operation. Startup scopes remain an upper bound.

The command set is session create / resume / new attempt, explicit workspace choice (Git isolated by default, main/shared opt-in, isolated artifacts under an allowed local directory, or a task without a worktree), owned job output, and cancellation request. There is no shell, file-edit, job-start or generic Core operation endpoint. Each command uses Core's current permissions, roots, scheduler and sole session writer. Artifact provisioning requires read/write permission and an existing allowed absolute directory; it does not require terminal permission. Its path field is separate from the Git repository field. Cancel acknowledgement is never displayed as confirmed stop.

Session pages contain at most 32 rows plus the selected detail. UTF-8 JSON is bounded before transport; omitted detail and output gaps remain visible. Session search applies to the current page. Activity shows recent local operations, changes show declared checkpoint paths, and evidence shows historical recorded outcomes without claiming current freshness. Output is fetched only on request, bounded to 12,000 characters and redacted for common credential patterns; this is not a guarantee to recognize arbitrary secrets.

Selection is explicit and scoped to the authenticated account/agent; the selected ID survives reconnect/reopen. Native Windows stores only scoped selection/tab metadata in the private Full state directory. Webview targets use scoped local storage. Refresh preserves list position and detail scroll; stale responses and output from previous selections are discarded. Closing/crashing the window leaves Core, the Full host and jobs running.

## Reusable local demo

Run `node scripts/full-packaging/gui-demo.mjs <gui-candidate> --runtime-root <short-writable-directory>` from the repository with the supported Full Node runtime. The harness creates a separate loopback Worker and private fixture home, prints GUI setup/control paths, and tears down its own processes. [The control sequence and evidence boundaries](../../scripts/full-packaging/gui-demo.md) cover explicit same-Core reopening during both a Full-owned job and an independent Core terminal.

## Development and verification

- Frontend: `npm ci` then `npm run build` in this directory.
- Native executable: `cargo build --locked --release --manifest-path apps/full-desktop/src-tauri/Cargo.toml` from the repository root. The output name remains `chat-relay-full-desktop[.exe]` for packaging.
- Focused contracts: `node --test test/full-desktop/*.test.mjs test/full-host/*.test.mjs`.
- An explicit `?fixture=1` is available only in frontend development. Production never falls back to synthetic sessions.
- Verify actual authenticated projection, current grant denial, real task mutation, active-job close/reopen, keyboard navigation, narrow layout and total process-tree memory using the installed candidate. Unit tests, fixture rendering and successful compilation alone do not establish those outcomes.

No second chat composer, editor, session database, cloud connection or job owner is introduced. Candidate builds are local verification artifacts; platform support and signing require their own evidence.
