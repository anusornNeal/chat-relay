# First Full demo — Windows x64

**Ready for a scoped local Windows x64 demo with candidate.13.** This is an installed, authenticated loopback demonstration using disposable test trust. Complete cross-platform P0 and production release remain open; no production connector is activated.

## Verified local candidate

Run from C:\Users\tatar\Projects\chat-relay\.workspace\worktrees\REL-60 with the pinned Node 24.22.1, repository dependencies, Git and PowerShell. The paths below refer to this development machine.

~~~powershell
$demoNode = (Resolve-Path '../../builds/rel60-node24/node_modules/node-win-x64/bin/node.exe').Path
$env:Path = (Split-Path $demoNode) + ';' + $env:Path
~~~

| Mode | Candidate directory | Archive bytes | SHA-256 |
| --- | --- | ---: | --- |
| headless | 1.0.0-candidate.13.headless-win32-x64 | 24,296,448 | f2ee38f487e73e3f3932487a9ebfec2f564dcab752968342805a4460838c8e5f |
| gui | 1.0.0-candidate.13.gui-win32-x64 | 24,680,448 | 19053c5693f3857dfc4caa3ec63319a0acb93ea50ca90c786788b1f5e9ed1d42 |

Both artifacts use runtime/contracts fingerprint 67a6efac8c0e735f5bcba63db4cddb99eaccf522a6585c56cf173c5321282a11. Source commit: 7df3a58f6e487199ff41c2104b5266013dcd54fa.

The candidate root is ../../builds/rel60-candidate-check. Archive/build/source identities are recorded in [P0 verification](p0-verification.md). Keep candidates immutable; a rebuild requires a new version/output directory.

These are local release candidates with disposable test trust. Harnesses create a loopback Worker, temporary identity/configuration, signed fixture envelopes and owned temporary workspaces. They do not activate the production ChatGPT connector.

## Automated installed journey

~~~powershell
& $demoNode scripts/full-packaging/remote-smoke.mjs '../../builds/rel60-candidate-check/1.0.0-candidate.13.headless-win32-x64'
~~~

This executes the real CLI, installed supervised host and native helper through authenticated MCP full_session and the local Worker:

1. Create/resume an explicit task and isolated Git worktree; read/edit bounded files, refresh index/JS–TS graph, inspect impact and compose/ACK scoped context.
2. Declare checks/input paths, mark implementation/static-review readiness and run real Node assertions. Evidence is bound to durable jobs and relevant revision; pass, fail, stale and unknown remain distinct.
3. Inspect Normal/Debug/Profile diagnostics and a confirmed redacted export.
4. Create an owned artifact workspace, generate a document natively, read/edit it and resume metadata context without manufacturing a Git worktree.
5. Use the real Core DesktopManager for window listing and a bounded safe wait action. An input delivery receipt does not claim application success.
6. Start duplicate CLI contenders and prove the original Core/host/connection continues. Crash the exact owned Full host through a held process handle, confirm recovery and independent terminal continuity, and verify no automatic effect replay.
7. Cancel native work, confirm tree stop and durable claim release, restart the CLI and resume persisted sessions/plans/evidence/context/desktop receipts. Shut down the owned fixture.

A nonzero exit is a failed journey. Successful execution is local integration evidence with disposable trust.

## Interactive GUI demo

~~~powershell
& $demoNode scripts/full-packaging/gui-demo.mjs '../../builds/rel60-candidate-check/1.0.0-candidate.13.gui-win32-x64' --runtime-root '../../builds'
~~~

Use the printed repository/artifact paths and command directory. Follow [GUI demo and acceptance](../../scripts/full-packaging/gui-demo.md) for exact actions and finish/abort commands.

The main story is an independent companion: start a Full job, close only the GUI, then explicitly reopen it through another short-lived CLI command. The same Core PID/birth, Full host/epoch and connection should remain; the job is not replayed. Whole-CLI restart is a separate durability scenario.

Task selection is explicit. Duplicate titles show distinguishable identifiers and details expose the complete task ID. Never use project/title/time to adopt an unassigned task. Choose isolated, shared/main or artifact workspace deliberately; failed saves preserve input.

The focused installed selection scenario is also available:

~~~powershell
& $demoNode scripts/full-packaging/gui-demo.mjs '../../builds/rel60-candidate-check/1.0.0-candidate.13.gui-win32-x64' --scenario selection --runtime-root '../../builds'
~~~

Use seed-selection, inspect/select the expected full ID, then verify-selection. Create the instructed explicit shared Git binding and use verify-shared-gui; finish with only observations actually performed. The retained candidate.13 recheck used actual owned native controls and authenticated Core, not a manual keyboard/visual session. Historical candidate.11 supplies separate lifecycle/visual/keyboard evidence.

## Acceptance boundary

Candidate.13 passed the actual installed MCP journey (19 scenarios), the native GUI exact-selection/shared-workspace recheck, six package/install/sign steps and the affected preparation/parser verification. Historical GUI lifecycle/keyboard/visual observations retain their exact revisions. Current and historical evidence are separated in [P0 verification](p0-verification.md).

The complete 16-row uninstrumented performance matrix met 42 of 48 provisional checks, with six CPU/legacy-latency misses and zero unknowns. All incremental idle RSS and local event-P95 checks met their targets. The [performance report](performance-verification.md) preserves these misses and the follow-up analysis. A useful functional demo is not a claim that every provisional resource target or release requirement is satisfied.

Linux x64 native containment has actual provider/Core evidence, but a Linux packaged install is still open. Windows arm64, Linux arm64/GUI and macOS native support remain target gates. macOS owned-job containment/recovery is still missing implementation; it is not advertised.

Native job containment governs an owned process tree, not arbitrary filesystem access. Verification observes declared inputs and selected environment facts; it is not semantic completeness or release approval. Production signing/trust, publication and rollout require their own authorization and evidence. See [platform matrix](platform-matrix.md) and [integration status](integration-status.md).
