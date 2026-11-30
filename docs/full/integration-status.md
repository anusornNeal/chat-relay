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

**Applied and read back: REL-43–57 are Done (15 cards); REL-59/60 remain open.** All 84 original authored scenarios are preserved: 82 pass and two REL-59 target-execution scenarios remain blocked. The three current idle-CPU target misses and the six historical R2 misses remain explicit; reporting-case acceptance does not turn them into numeric passes.

The applied sequence recorded 84 testcase outcomes, 17 implementation reports, eight existing checklist changes and 17 aggregate test states, followed by 15 actual root technical reviews and 15 Done transitions. Report contents were compared field-by-field with the reviewed payload before closure. REL-43–57 and REL-59 have implementation report revision 2; REL-60 has revision 6. No authored requirement, case definition or checklist text was rewritten.

The final readback made 34 actual task/case queries and found zero differences, with actual process exit 0 at 2026-11-30T08:08:13.397Z (15:08:13 Asia/Bangkok). REL-59 remains ready-for-review with testsPassed=false and reviewApproved=false; REL-60 remains in-progress with its six authored reporting/scenario cases passed but reviewApproved=false. Its Linux packaged-artifact, intended OS/architecture and missing macOS provider implementation gates still prevent completion. Parent REL-42 and P1 REL-58 were not included in any closure operation.

These are scoped implementation reviews. Product QA, native signing/notarization, production trust/distribution and release authorization are not created by the board transitions. Historical failures, unavailable runners and all source-specific limitations remain attached.

Readback: `.workspace/p0-verification/flowly-p0-final-candidate14-complete-r3.json`, SHA-256 `678e97e4434fc862e482eb5e37e6e8301cee47936aab105b7f6807c7e98564ef`. The [P0 verification](p0-verification.md) ledger records the immutable reviewed draft and application receipts. The runtime candidate remains source `9a1c9a57e46590f03547028c7acd08a6192a8e7c`; this status update changes documentation only.

## Remaining gates

1. Obtain the provenance-preserving final source/release closure and exact parser asset for actual Linux package/install verification, then run the remaining native OS/architecture matrix.
2. Implement and prove macOS owned-job containment/recovery; this is an actual missing provider, not a CI checkbox.
3. Complete native platform dependency, signing/notarization and intended production trust/distribution/rollout evidence.

Production connector, WAN latency, production resource/quota evidence and screen-reader speech are not implied by local loopback or UI Automation results. No missing platform was relabelled as supported. No push, merge, publication or deployment was performed.

[First demo](first-demo.md) provides the current Windows candidate commands. [Platform matrix](platform-matrix.md) distinguishes actual support evidence from implementation and environment gates.

## Windows-first production dogfood — candidate.16 (30 November 2026)

Current scope supersedes the earlier demo-only statement for this Windows device: one Production Relay agent identity, one runner and Core, one supervised Full host and native monitor. Live Activity is the default view, reuses TUI operation/project projection, retains bounded request rows with status/duration, and clears private labels on authority loss. Session selection and output remain monitoring-only. Tray close keeps the Core running; confirmed Quit stops the supervisor. Windows x64 first; macOS then Linux; performance budget optimization deferred.

- Source worktree base `3ac0d60e2e43325293eaa28049cdc96cd6278ad4`, dirty candidate.16 development build. 81/81 affected tests; Svelte/native release builds pass. Native state initial Win32 pointer cast failure corrected; second run observed unexplained selection change; serial R3 passed 49 checks. Native smoke/UIA passed. Installed GUI authenticated loopback MCP: 35 calls, same Core/host lifecycle, confirmed Quit and clean teardown. Installed headless MCP passed complete journey, recovery and retention. No-quota and Worker dry-run passed.
- GUI archive SHA-256 `9d3ba05ce641ef6bb8f9e566546349907d48d4a908653f85193fa7eb5bb84680`; headless `d1b155f362f8b628b50af9fb19cb3a09f71faeed7ae9585acdea0d3ca01f7630`. Explicit local development signer, prior trusted key retained, previous settings backed up. Not a public signed distribution.
- Actual production cutover: old Lite drained and stopped; same agent `desktop-5iqpssc-003f1899` reconnected 09:30:12Z. Runner 32160 > Core 30676 > Full host 15180 + GUI 28764. Old demo aborted. One-time cutover task removed; no new startup persistence. Production Worker deployed version `00b6787a-7c0e-41d6-b35d-87d088a5432d` (rollback version `43f36c70-e150-4e12-8e00-9bd1d8902f00`). Actual legacy MCP ping and filesystem stat passed after deployment; 12 Full capabilities advertised. New `full_session` connector tool is absent from this chat's loaded schema; direct HTTP verification was blocked by safety checks and was not retried. New route's production call remains unverified; loopback is not a substitute.
- Production samples: six pings 34–44 ms (median 38); four file stats 37–39 ms (median 37.5), zero queue wait. Four-process RSS 203.8 MB, private memory 159.7 MB, short two-second CPU sample 1.53% of one logical core. Snapshot measurements, not a controlled benchmark. Earlier candidate.15 loopback quick headless baseline recorded in `.workspace/p0-verification/perf-monitor-candidate15-headless-quick.json`; no claim of coding benefit or budget pass.
- Remaining: refresh connector to verify actual new Full tool, longer matched measurements and qualitative coding evaluation; Windows public release/signing and deferred platforms. No Git push or package publication. REL-60 stays in-progress.

## Windows PowerShell native exit propagation fix (30 November 2026)

- Root cause: PowerShell's host exit code defaulted to 0 when a final native Application (notably `node --test`) returned non-zero without an explicit `exit $LASTEXITCODE`. Full Jobs could therefore report success and Verification Intelligence could record false-positive evidence.
- `agent/windows-powershell.mjs` now inspects the parsed final pipeline and resolves the final command (direct name, literal path, variable/environment path, alias). It propagates `$LASTEXITCODE` only for a final native Application; explicit `exit`, cmdlet/pipeline semantics, PowerShell terminating errors and UTF-8/using/param scope are preserved. Unknown final commands fail with 1.
- Tests on Windows x64: 14 PowerShell/native scenarios passed; `test/full-resources/native-job.test.mjs` 20/20; Full preparation and remote-session tests passed; terminal-manager regressions 9/9. Exact `node --test` passing and failing child fixtures return 0 and 1 respectively.
- Production dogfood: updated Core source copied to the existing `feat/REL-60-full-integration` worktree and Agent restarted after a zero-work drain. Same Agent ID reconnected in Full Mode. A real Production Full Job `node -e "process.exit(17)"` returned `exitCode=17`; the regression suite also passed when run through Production Full Job. Full Verification assessment: `checks-passed`, current evidence.
- Scope: local Windows Core fix only. No Worker deployment, public package publication, or push. Overall REL-60 remains in-progress for other platform/release gates.

## Candidate 18: intelligence, admission and native monitor (2026-11-30)

- Local commits `4447ab6`, `fc777de`, `75bce25` preserve initial integration work, improve bounded file/graph reuse and scoped admission, and restore the native Live Activity default. File-only verification avoids graph construction; graph resolution remains syntactic/lexical and reports partial coverage and unresolved/ambiguous candidates. Legacy paths remain available. No persistent authorization cache.
- Paired local workload: identical 371-file fixture, Node 24.22.1, three alternating trials per version, identical search result hashes and response sizes. Candidate 16 to 18 median cold 1779 -> 1454 ms, warm 818 -> 215 ms, no-change 791 -> 207 ms, changed file 882 -> 445 ms. Parsed files 240 -> 283, edges 1391 -> 1596, budget omissions 43 -> 0. Warm graph processing 386 -> 0.09 ms. CPU (ms) cold 2594 -> 2423, warm 876 -> 250, no-change 953 -> 141, changed 875 -> 500. Main-process RSS (MiB) cold 176.1 -> 172.9, warm 182.5 -> 180.0, no-change 187.0 -> 180.3, changed 187.1 -> 189.1. Search p95 3.960 -> 3.638 ms, read p95 1.827 -> 1.586 ms (60 samples per version). No semantic precision ground truth.
- Regression: 218 passed in broad run, 6 preparation cases failed with unsupported Node 24.16.0, all six passed with pinned 24.22.1; 14 platform skips. Native state 49/49 after fixing initially failing default-view case. Svelte and Rust release builds pass. Candidate 18 installed MCP loopback journey passes 21 scenarios including ACL/junction isolation, durable recovery, native job exit, context delta, verification freshness, drain and restart.
- Candidate 18 packaged from clean `75bce25a839e5f79d1143a208e3754a3fdb302bf`. Runtime fingerprint `1c5686bf5092a2cca95eacad5307c9531f3a396af5b6fb2d5ff408c5661bd603`; tested GUI binary SHA256 `10ecb0b6f8b4d65ab1958e86ef606f07f5ccac4940cf7c8e9fc25293336cff24`. Both packages verified with local-development signing, existing trust retained; no publication. Previous Candidate 16 release settings preserved.
- Production cutover completed at 2026-11-30T10:40:15Z after zero-work drain and graceful Quit; same Agent ID reconnected with verified Candidate 18 GUI artifact `93fea8e8fa36be1cf5df272ce7d922428fc08f593810c22c6136d6953287780a`. One runner, Core, Full Host and native GUI; no duplicate Lite. One-time cutover task removed. Native job exit 17 observed with no live owner remaining.
- Production matched workspace/session (371 files, 4000591 bytes): cold Relay RTT 2020 -> 1675 ms, warm 1105 -> 433 ms; parsed files 241 -> 283, edges 1394 -> 1599, budget omissions 42 -> 0. Read RTT median/P95 196/230 -> 156.5/175 ms, search 199.5/230 -> 160/178 ms (8 samples each per version); identical file fingerprint, search locations and response chars. Observed connector-wall read median/P95 1383/1935 -> 1541.5/2394 ms, search 1331.5/1484 -> 1584.5/2171 ms: wall latency regressed in this small run despite lower Relay RTT. Cold/warm connector-wall 3715/2217 -> 3470/1697 ms (single samples). Do not claim whole-task speedup from these measurements. Actual production context full -> acknowledged delta: 16921 -> 12325 serialized characters, 22 -> 12 items; not actual model tokens or a before/after comparison. Post-run four-process RSS sum 235.8 MiB (not matched to historical baseline).
- Evidence in ignored local `.workspace/p0-verification/`: rel60-perf-local-paired.json, rel60-perf-local-summary.json, rel60-perf-production-before.json, rel60-perf-production-after.json, rel60-perf-production-summary.json, rel60-production-context18.json, production-cutover18.jsonl, native-state-candidate18.json, remote-smoke-candidate18.log, rel60-perf-regression.log, rel60-perf-preparation-pinned.log. Candidate 16 rollback settings retained locally under `.workspace/backups/`.
- Remaining gates: controlled independent whole-task model A/B and actual token/reasoning measurement unavailable here; dependency semantic precision not established; host/connector overhead needs further profiling; macOS/Linux release verification pending. Windows local implementation and production dogfood verified, REL-60 remains in-progress rather than claiming all release/whole-task performance gates closed.


## Candidate 19: coding E2E optimization (2026-11-30)

Implementation `73ca858` adds optional scoped retrieval batching, bounded durable job waits and Windows long guard-path support. Counterbalanced harness `5ca477d` changes benchmark order only. Full call-pattern control and optimized paths use the same installed GUI Candidate 19.

- Two real loopback MCP blocks, reversing Full order: combined warm median **1342.95 → 894.79 ms (−33.37%)**, median calls **17 → 3 (−82.35%)**, result bytes **7939 → 5854 (−26.26%)**. All 56 workflows pass; warm sample counts are 12 per Full pattern and 24 Lite.
- Lite warm median **328.24 ms**; Full/Lite ratio **4.09× → 2.73×** for this small fixture. This does not measure model planning, WAN latency or production connector wall time. Initialization/cold setup is separate.
- 69/69 selected regression tests, separate no-quota regression and 23 installed MCP scenarios pass. Actual Windows 362-unit guard path preserves live ownership, exit17, recovery and no replay.
- Both benchmark teardowns confirmed; all owned runners/store owners released, no remaining or unknown observed processes. First serial control has one auxiliary Legacy-P95 budget miss; reverse block has none.
- Full job start-through-completion remains the largest optimized measured phase (~560 ms); source reconciliation/query/read is ~254 ms. Stage attribution does not isolate internal process-launch/test/durability costs.
- Full report, API behavior, limitations, artifacts and evidence hashes: [e2e-performance.md](e2e-performance.md), [e2e-candidate19.json](e2e-candidate19.json). Raw reports: `.workspace/p0-verification/e2e19-mcp-performance.json`, `e2e19-mcp-reverse.json`, `e2e19-summary.json`.
- Candidate 19 is locally packaged and verified with ephemeral fixture trust. Production remains Candidate 18; no Worker deployment/public publication was performed. REL-60 remains open for its separately recorded wider platform/release scope.

## Candidate 21 — Instant-first task workflow (2026-11-30)

Task-focused one-shot retrieval and scoped multi-file reads implemented in `eb72538`; compact pack in `012bf01`. Candidate 21 matched warm Full discovery 1458.80 -> 1168.52 ms, calls 7 -> 4; focused payload 8632 -> 5927.5 bytes versus Candidate 20. Both blocks pass 40/40 workflows, final targeted regression 19/19, no-quota and installed MCP 24 scenarios. Detailed results, limitations, observed budget misses and raw evidence: [instant-first.md](instant-first.md). Production remains Candidate 18; local Candidate 21 fixture-verified only. Independent Instant model A/B remains unmeasured.

## Candidate 21 — task success proxy (2026-11-30)

Independent Qwen 3.5 4B non-thinking paired local patch-selection benchmark: Lite 1/8 vs Full 3/8 success; acceptance 12/24 -> 18/24, retrieval 6/8 -> 8/8, regression 37/48 -> 39/48. Full still over-edits preview/legacy and misses multi-card scope. Four synthetic tasks, not an actual Instant or free-form coding-agent A/B. See [task-success.md](task-success.md) for controls, per-case failures, token counts, limitations, and remaining quality gates. No production deploy.

## Candidate 22 — scope-aware task-success optimization (2026-11-30)

`ec113ea` adds exact identifier and current import-backed ranking, advisory implementation/reference roles, bounded reference deferral, and preserve-constraint guidance. Same Qwen 4B constrained task/seed follow-up: Full 21 3/8 -> Full 22 6/8 (prior Lite 1/8), 3 improved/0 regressed; acceptance 18/24 -> 20/24; regression 39/48 -> 47/48; four -> three retrieved files; prompt tokens +5.1%. Broad 127 passed, one overprescriptive assertion revised, four platform skips; targeted 22/22, no-quota, installed MCP 24/24 passed. Local unsigned headless/GUI packages built. Actual Instant/free-form/held-out model A/B, controlled latency, and two residual requirement failures remain open. [Evidence and limitations](task-success.md). No production deploy.

## Candidate 23 — adaptive criterion review and recovery (2026-11-30)

`25a34d0` adds criterion declaration/guard hints, opt-in expanded context and bounded observed import deltas. Broad regression 132 passed/4 skipped, affected rerun 32/32, no-quota PASS; six oracle cases and 32 decoys validated; local unsigned headless/GUI packages built and installed MCP 24/24. Qwen 4B recovery proxy: both Lite/Full 1/4 first-attempt and 2/4 final, Full acceptance 11/14 vs 8/14, regression 20/23 vs 23/23; quality gate remains open. Headless scripted MCP warm Full serial 1519.73 -> focused 1199.27 ms (7 -> 4 calls); Lite 392.76 ms. 20/20 workflows and teardown pass; serial idle CPU 1.766% exceeds 1% target. Model timing confounded by host variability; no native Instant/High A/B. [Evidence and limitations](task-success.md). No production deployment; REL-60 in progress.
