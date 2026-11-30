# REL-60 integration status — 30 November 2026

## Current result

**Windows x64 candidate.14 is ready for the first scoped local demo. Full cross-platform P0 completion remains open on REL-59/60.** Authenticated session export and explicit logical deletion are now implemented and verified, including GUI output/saved-selection clearing and independent reopen. The current 16-row performance measurement completed with **45/48 provisional targets met, three idle-CPU misses and zero unknowns**. Original thresholds are unchanged; the three misses remain explicit.

The full authored P0 scope remains in place. Linux x64 native containment is now implemented and actually verified, but Linux packaged install is still an input/execution gate. macOS containment/recovery is still missing implementation, and unexecuted native targets remain unverified. REL-58 stays P1 and unchanged.

## Integrated behavior

- **Optional Full installation:** explicit opt-in, pinned headless/GUI artifacts, signature/digest/archive validation, exact Core/OS/architecture compatibility, verified offline reuse and concurrent/interrupted-install safety. Lite ships no private Full runtime, GUI or native binary.
- **One durable authority:** the existing Core keeps its cloud runner, scheduler and DesktopManager. A supervised Full host owns SQLite schema 3. Durable CAS, idempotent intents, tasks, workspaces and scoped context survive restart.
- **Session retention and deletion:** optional `full.sessions.lifecycle` provides confirmed, authenticated `full.session.export` and `full.session.delete`. Export includes all retained public records in scope/content/epoch-bound pages within 48 KiB. Logical deletion requires current revision, completed/cancelled state and no unsettled work/claims; it closes scoped idle caches, commits transactionally and clears retained Core/GUI data while preserving workspace files and other sessions. It does not promise forensic erasure.
- **Recovery truth:** Windows Job Objects and Linux owned PID namespaces/pidfds provide actual tree-stop proof. Claims release only after trusted stop and durable settlement; unknown semantic outcome remains unknown. Host restart preserves independent Core work, and effects are never automatically replayed.
- **Independent companion:** close/reopen the GUI on the same authenticated Core/host/connection without taking over the runner or changing account/root scope. GUI binary identity is verified before relaunch.
- **Workspaces and intelligence:** isolated Git is the default; shared/main are explicit. Exact edits, lazy scoped index, JS/TS syntax graph, impact candidates, context ACK and declared verification use current workspace authority. Kotlin remains lexical; unsupported semantics stay explicit.
- **Non-code work:** owned artifact directories support file creation/edits/native generation and metadata context without inventing a Git worktree. Desktop actions use the existing adapter and distinguish delivered input from application success.
- **Diagnostics:** Normal/Debug/Profile provide bounded, redacted, scoped activity and confirmed exports. Disposable telemetry cannot rewrite execution facts or add per-tool cloud polling.
- **Native Windows UI:** explicit duplicate-task selection, unassigned isolation, deliberate workspace choice, save errors, bounded output and honest job states. Selection/scope/authority generations prevent delayed private responses from appearing in the wrong view. Physical snapshot/command flights remain reserved until actual settlement; invalidations coalesce one current refresh, and an authenticated unavailable detail clears selection/output/saved ID without confusing off-page sessions with deletion.
- **Windows transport:** explicit UTF-8 JSON streams and streaming terminal decoding preserve Thai/emoji/quotes/newlines, persistent PowerShell scope and native-child stdin. Actual owned-window/terminal/native tests cover the corrected paths.
- **Packaging:** helpers compile outside archive staging; only declared validated native executables are copied. Strict closure rejects compiler PDB sideproducts and unknown executables.

## Current evidence

| Area | Result |
| --- | --- |
| Current lifecycle and GUI-model source | 87/87 affected tests and 37 syntax checks passed on clean 9a1c9a57e46590f03547028c7acd08a6192a8e7c; actual child close 0, no skip/todo/fail |
| Historical preparation and parser lifetime | 32 distinct cases satisfied: 17 unchanged earlier passes + 15/15 targeted follow-up; actual preparer/Worker exit confirmed |
| Source and packaging | Clean candidate source 9a1c9a57e46590f03547028c7acd08a6192a8e7c; fresh candidate.14 headless/GUI; six pack/install/Lite/sign steps passed |
| Windows affected transport/native | 21 affected native/terminal cases passed; separate actual Desktop Unicode case passed in R7 |
| Linux native provider | 17 distinct cases satisfied: 16 initial passes + one corrected fixture follow-up; no observed survivors |
| Linux process identity | One targeted collector follow-up passed with renamed comm; initial failure and diagnosis retained |
| Native GUI build/states | Nine build/syntax steps passed; actual IPC/UIA on four dashboard controls, 55 synthetic-provider HWND observations / 59 checks, normal exit and cleanup |
| Actual installed MCP | Candidate.14: actual child close 0, 21 scenario messages; four-page session export, ACL/confirmation/CAS, logical deletion and absence after CLI restart; prior native/crash/recovery scenarios retained in this execution |
| Installed GUI selection/shared/deletion | Candidate.14: eleven native-control phases, 17 fixture flags and 11 wrapper checks; retained output observed before deletion, output/saved selection cleared, same-Core/host reopen stays empty; workspace files and other tasks preserved |
| Resource/latency budgets | 16 rows complete; 45/48 targets met, three CPU misses, zero unknown; all 12 incremental-RSS, legacy-tool-delta and event-P95 checks met; measurement and cleanup complete |
| Lite boundary | 61 files, 167,140 compressed bytes / 636,531 unpacked; no Full runtime/GUI/native artifacts |
| Signing | Actual offline signer and verified install/cache reuse passed with disposable local trust; private key/cache cleaned |
| Earlier regression/GUI | Full 176/176, Core 73/73, two real fault cases, GUI.11 25 functional checks and eleven UIA inspections; source-specific historical evidence |
| Cloud boundary | No-quota regression and Worker deployment dry-run passed; no deployment |

The earlier broader Windows batch initially had failures. Those attempts are preserved and resolved through targeted follow-ups; the counts above do not claim a single new full-suite rerun. The detailed [P0 verification](p0-verification.md) report retains exact sources, attempts, hashes, limits and cleanup observations.

## Flowly reconciliation

The evidence mapping preserves 17 P0 cards and all 84 authored test scenarios; REL-58 remains P1 and the parent REL-42 is not automatically completed. Reporting-case acceptance is independent of the numeric provisional target result. The final mapping resolves 82 scenarios and retains two target-execution scenarios on REL-59 as blocked; it does not rename measured resource-target misses as passes.

REL-43–57 are the 15 cards with completed in-scope implementation and verification evidence, including the newly completed REL-48 description §7 export/delete policy. REL-59 packaging and REL-60 final integration retain unfinished intended-target scope. A complete REL-60 platform report is compatible with the integration card staying open. Eligible status changes require the actual report review and are recorded in the final reconciliation/application/readback receipts; this evidence classification alone is not a claim of product approval.

All board evidence and implementation reports are revision-bound. Previous failure attempts, unavailable runners, unsupported macOS containment, native signing and release limitations remain attached. No authored acceptance text, P1 scope or production release authorization is changed.

## Remaining gates

1. Obtain the provenance-preserving final source/release closure and exact parser asset for actual Linux package/install verification, then run the remaining native OS/architecture matrix.
2. Implement and prove macOS owned-job containment/recovery; this is an actual missing provider, not a CI checkbox.
3. Complete native platform dependency, signing/notarization and intended production trust/distribution/rollout evidence.

Production connector, WAN latency, production resource/quota evidence and screen-reader speech are not implied by local loopback or UI Automation results. No missing platform was relabelled as supported. No push, merge, publication or deployment was performed.

[First demo](first-demo.md) provides the current Windows candidate commands. [Platform matrix](platform-matrix.md) distinguishes actual support evidence from implementation and environment gates.
