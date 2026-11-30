# First Full demo — Windows x64

**Candidate.14 below is historical.** The local Windows production agent now uses unified Full candidate.16 with a monitoring-only native GUI. Actual production MCP `full.session.list`, `full.intelligence.refresh`, `full.workspace.read` and `full.intelligence.search` have been observed. For current monitor behavior see [GUI demo](../../scripts/full-packaging/gui-demo.md) and [integration status](integration-status.md). The older loopback instructions below use disposable test trust and are retained as historical evidence; GUI creation/cancel steps no longer apply. Cross-platform P0 and public distribution remain open.

## Verified local candidate

Run from C:\Users\tatar\Projects\chat-relay\.workspace\worktrees\REL-60 with the pinned Node 24.22.1, repository dependencies, Git and PowerShell. The paths below refer to this development machine.

~~~powershell
$demoNode = (Resolve-Path '../../builds/rel60-node24/node_modules/node-win-x64/bin/node.exe').Path
$env:Path = (Split-Path $demoNode) + ';' + $env:Path
~~~

| Mode | Candidate directory | Archive bytes | SHA-256 |
| --- | --- | ---: | --- |
| headless | 1.0.0-candidate.14.headless-win32-x64 | 24,314,368 | 267331b2036a154b0aa28f43211fa43565c82d4bdaa83c77cdd6c5603f8ec032 |
| gui | 1.0.0-candidate.14.gui-win32-x64 | 24,700,928 | e976b633565dc7b667c86e22fb081865176cbf6eb9048734bbc929184c846501 |

Both artifacts use runtime/contracts fingerprint 9007e559a2298038c724965dca466938b03462a7d859ae4b38d426da43297b50. Source commit: 9a1c9a57e46590f03547028c7acd08a6192a8e7c.

The candidate root is ../../builds/rel60-candidate-check. Archive/build/source identities are recorded in [P0 verification](p0-verification.md). Keep candidates immutable; a rebuild requires a new version/output directory.

These are local release candidates with disposable test trust. Harnesses create a loopback Worker, temporary identity/configuration, signed fixture envelopes and owned temporary workspaces. They do not activate the production ChatGPT connector.

## Automated installed journey

~~~powershell
& $demoNode scripts/full-packaging/remote-smoke.mjs '../../builds/rel60-candidate-check/1.0.0-candidate.14.headless-win32-x64'
~~~

This executes the real CLI, installed supervised host and native helper through authenticated MCP full_session and the local Worker:

1. Create/resume an explicit task and isolated Git worktree; read/edit bounded files, refresh index/JS–TS graph, inspect impact and compose/ACK scoped context.
2. Declare checks/input paths, mark implementation/static-review readiness and run real Node assertions. Evidence is bound to durable jobs and relevant revision; pass, fail, stale and unknown remain distinct.
3. Inspect Normal/Debug/Profile diagnostics and a confirmed redacted export.
4. Create an owned artifact workspace, generate a document natively, read/edit it and resume metadata context without manufacturing a Git worktree.
5. Explicitly export all retained public metadata from a completed fixture session, inspect bounded pages and omissions, then logically delete it using current revision and confirmation. Wrong account, missing confirmation, active state, stale revision/cursor and read-only deletion fail. Retained output becomes unavailable while workspace files and unrelated sessions remain.
6. Use the real Core DesktopManager for window listing and a bounded safe wait action. An input delivery receipt does not claim application success.
7. Start duplicate CLI contenders and prove the original Core/host/connection continues. Crash the exact owned Full host through a held process handle, confirm recovery and independent terminal continuity, and verify no automatic effect replay.
8. Cancel native work, confirm tree stop and durable claim release, restart the CLI and resume persisted sessions/plans/evidence/context/desktop receipts. Confirm the deleted session stays absent and its workspace file still exists. Shut down the owned fixture.

A nonzero exit is a failed journey. Successful execution is local integration evidence with disposable trust.

## Interactive GUI demo

~~~powershell
& $demoNode scripts/full-packaging/gui-demo.mjs '../../builds/rel60-candidate-check/1.0.0-candidate.14.gui-win32-x64' --runtime-root '../../builds'
~~~

Use the printed repository/artifact paths and command directory. Follow [GUI demo and acceptance](../../scripts/full-packaging/gui-demo.md) for exact actions and finish/abort commands.

The main story is an independent companion: start a Full job, close only the GUI, then explicitly reopen it through another short-lived CLI command. The same Core PID/birth, Full host/epoch and connection should remain; the job is not replayed. Whole-CLI restart is a separate durability scenario.

Task selection is explicit. Duplicate titles show distinguishable identifiers and details expose the complete task ID. Never use project/title/time to adopt an unassigned task. Choose isolated, shared/main or artifact workspace deliberately; failed saves preserve input.

The focused installed selection scenario is also available:

~~~powershell
& $demoNode scripts/full-packaging/gui-demo.mjs '../../builds/rel60-candidate-check/1.0.0-candidate.14.gui-win32-x64' --scenario selection --runtime-root '../../builds'
~~~

Use seed-selection, inspect/select the expected full ID, then verify-selection. Create the instructed explicit shared Git binding and use verify-shared-gui. The following optional continuation exercises deletion of this disposable fixture session:

1. Submit `prepare-delete-selected` using the emitted commands directory. It runs a bounded native output fixture, completes the session and exports its retained public records.
2. In the GUI, refresh and open Output; confirm `GUI_DELETE_OUTPUT` is visible.
3. Submit `delete-selected`. The harness sends authenticated `full.session.delete` with explicit confirmation and the recorded current revision.
4. Observe that the selected detail/output disappears and the other two duplicate tasks remain. Submit `verify-deleted-selection` to check the saved ID and unchanged Core/host.
5. Close only the companion window, then submit `reopen-deleted-gui`. Confirm the reopened GUI has no selected deleted task and no old output.
6. Finish with the six observations actually performed: `ambiguous-selection,shared-workspace,unassigned-isolation,deleted-output,deleted-selection-cleared,deleted-selection-reopened`.

Each command uses the same control entry point:

~~~powershell
& $demoNode scripts/full-packaging/gui-demo.mjs --control '<emitted-commands-directory>' prepare-delete-selected
~~~

Replace the action for the subsequent steps. For `finish`, pass the comma-separated observations as the final argument. If the deletion continuation is not performed, use only the three original selection observations. The fixture prints a durable receipt path; inspect a timeout there before retrying a mutation.

The retained candidate.14 run used actual owned native controls and authenticated Core, including this complete deletion/reopen sequence. Historical candidate.11 remains separate lifecycle/visual/keyboard evidence.

## Acceptance boundary

Candidate.14 passed 87/87 affected source tests, nine frontend/native build steps, 55 native state observations with 59 checks, the actual installed MCP journey (21 scenarios), eleven installed GUI observation phases and six package/install/sign steps. The installed session export used four bounded pages; confirmed deletion preserved files and unrelated sessions, and reopening the GUI kept the deleted selection empty. Historical GUI lifecycle/keyboard/visual observations retain their exact revisions. Current and historical evidence are separated in [P0 verification](p0-verification.md).

The complete candidate.14 R3 matrix evaluated all 16 rows and 48 checks: **45 met, three idle-CPU misses, zero unknown**. All 12 incremental-RSS, legacy-tool P95-delta and event-P95 checks met their unchanged targets. The three strict CPU misses were Headless Normal initial/cache and GUI Profile cache.

The [performance report](performance-verification.md) keeps the original thresholds, complete cleanup and historical R2/CPU-GC observations separate. Functional demo readiness does not imply every provisional resource target or release requirement is satisfied.

Linux x64 native containment has actual provider/Core evidence, but a Linux packaged install is still open. Windows arm64, Linux arm64/GUI and macOS native support remain target gates. macOS owned-job containment/recovery is still missing implementation; it is not advertised.

Native job containment governs an owned process tree, not arbitrary filesystem access. Verification observes declared inputs and selected environment facts; it is not semantic completeness or release approval. Production signing/trust, publication and rollout require their own authorization and evidence. See [platform matrix](platform-matrix.md) and [integration status](integration-status.md).
