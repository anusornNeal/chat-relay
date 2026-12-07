# REL-60 optimization evidence

Recorded 2026-11-30 UTC (30 November–1 December in Bangkok). Source, microbenchmarks, controlled GUI, installed GUI r2, performance r2, the 30-minute native GUI soak, and the bounded GC diagnostic are closed. Performance has 14 budget misses and native private-memory drift remains unresolved. This is evidence for the implemented optimization increment, not approval of all REL-60 acceptance gates or a public release. Final clean-package and local rollout evidence is recorded separately after this source commit.

Baseline: REL-61 commit `214db528aaf6c585bf034e6114d03920c1d7113c`. Candidate measurements used the REL-60 working tree, with per-artifact source hashes. Environment: Windows x64, Node 24.22.1. All evidence paths below are relative to the primary repository root; QA artifacts are local.

## Completed product changes

| Area | Change and preserved contract |
| --- | --- |
| Desktop frontend | Immutable model projections use raw Svelte state; activity presentation is reused across filtering/rendering; duplicate copying/counting is reduced. Cached time formatting reads current local clock fields and resets on `languagechange`. Unchanged view metadata writes are deduplicated; changed scroll positions still persist synchronously before native X destroys the renderer. |
| Terminal capture/replay | Completed legacy replay is bounded by 128 sessions and 4,194,304 JavaScript characters, with the existing 30-minute TTL. Running/draining captures are preserved. Exit-to-close output and admitted waiters retain their final page; late stdin errors cannot retain session buffers or crash the agent. |
| Explicit capture recovery | Killing an already-exited, draining legacy session disposes capture handles, preserves buffered output, and reports `captureAbandoned`, `outputIncomplete`, and unknown descendant state. It does not signal an exited PID or claim descendant termination; Full-owned sessions reject this legacy operation. |
| Windows desktop worker | Pending requests, parsers, and timers belong to a worker generation; late callbacks cannot settle replacement requests. Final replies may arrive after process exit. Timeout/uncertain input is never replayed. |
| Session store | Reuse prepared statements for fixed SQL while retaining live parameters, transaction behavior, and ownership/epoch fencing; no result-row cache. |
| Symbol lookup | Compute folded matching/ranking once per lookup instead of repeatedly inside comparison; preserve ordering and pagination. Temporary match/rank data remains proportional to matching symbols. |
| Intelligence context | Add criterion-linked declaration/file anchors, bounded lexical control/fallback snippets, literal import specifiers, and honest anchor/provenance metadata. Recompute delivered anchors after trimming and count metadata in the exact byte budget. Default/expanded/raw access remains available without model-tier gates. |

Historical implementation references (original checkout in Git history): `apps/full-desktop/src/{App.svelte,format.mjs,view-state.mjs}`, `agent/terminal-manager.mjs`, `agent/windows-desktop-runner.mjs`, and `packages/full-runtime/src/{session/store.mjs,intelligence/graph/index.mjs,context/task-focus.mjs,context/index.mjs}`. Replay behavior and compatibility boundaries are detailed in `docs/full/terminal-retention.md`.

## Closed verification

| Gate | Observed result | Evidence |
| --- | --- | --- |
| Source suite | 285 passed, 10 Linux-provider skips, 295 total; no unresolved source-test failure. | `.workspace/qa-REL-60-improve/source-verification.json` |
| Frontend/native build | Vite and native build exited 0; native binary SHA-256 `f7c6278beaa3d5646dcae91217604e673f9b93155391f9cdb60eeecb405b380d`. This is build evidence, not final clean-release attestation. | `.workspace/qa-REL-60-improve/frontend-build-r1-result.json`, `.workspace/qa-REL-60-improve/native-build-r1-result.json`, `.workspace/qa-REL-60-improve/native-artifact.json` |
| Windows worker, live | Actual Unicode window, fresh generation after explicit close, no pending request; form and workers stopped. | `.workspace/qa-REL-60-improve/windows-desktop-live-r2-report.json` |
| Controlled release WebView | 33 recorded checks, including 20 close/reopen cycles, language-change timestamp continuity, exact scroll 337 restoration after immediate native X, scope/denial clearing, redaction, and graceful quit. | `.workspace/qa-REL-60-improve/webview-r1/webview-report.json` |
| Installed candidate r2 | 24/24 checks, exit 0 at 16:52:15Z; real Full and legacy jobs, three reopen cycles, preserved identities/selection, both jobs completed once, confirmed quit, released owner, no remaining/unknown tracked processes, fixture removed. | `.workspace/qa-REL-60-improve/live-gui-r2-report.json`, `.workspace/qa-REL-60-improve/live-gui-r2-result.json` |

The first source run remains recorded as 284 pass / 1 fail / 10 skip. Its sole failing real inherited-pipe fixture needed a Windows-detached descendant to survive root exit; assertions were unchanged and only that test reran successfully in r2. A separate live-desktop r1 harness used incorrect raw worker field casing; its corrected r2 passed. Historical failures were retained, not overwritten.

Controlled WebView checks use an authenticated controlled provider and CDP observation. Installed GUI checks use ephemeral local test trust, a loopback Worker, real Core/host/jobs, and UIAutomation. Neither is a production-account acceptance claim, and UIAutomation text/action evidence is distinct from visual design review.

## Paired timing evidence

Runtime: four counterbalanced baseline/candidate pairs in eight fresh processes; 6 sessions, 24 jobs/claims and 64 history entries per session, plus 12,000 symbols in 120 files. Sources were unchanged before/after; store digests, full symbol pages/cursors, and timed checksums matched. All 24 runtime case-pairs were faster in this sample.

Frontend: five alternating rounds in one Node process; 100 rows and 50 frames. Actual timestamp strings and full projected rows matched before timing. Medians below are total milliseconds for the listed workload, not per-request latency.

| Workload | Iterations | Baseline median ms | Candidate median ms | Wall-time reduction |
| --- | ---: | ---: | ---: | ---: |
| 100 timestamp labels | 50 frames | 243.302 | 6.264 | 97.43% |
| 100 activity rows, three filter/render passes | 50 frames | 4.274 | 2.808 | 34.31% |
| Workspace snapshot | 10,000 | 423.681 | 134.899 | 68.16% |
| Full session snapshot | 2,000 | 656.713 | 528.653 | 19.50% |
| Symbol broad match, first page | 120 | 625.707 | 239.903 | 61.66% |
| Symbol sparse match, first page | 1,200 | 1,026.596 | 437.073 | 57.42% |
| Symbol miss | 1,200 | 954.185 | 383.078 | 59.85% |
| Symbol Thai match, first page | 300 | 353.007 | 143.074 | 59.47% |

Evidence: `.workspace/qa-REL-60-improve/runtime-paired-r1.json` and `.workspace/qa-REL-60-improve/frontend-benchmark-r1.json`; methodology is retained in `.workspace/qa-REL-60-improve/runtime-paired-benchmark.mjs` and `scripts/full-packaging/frontend-benchmark.mjs`.

Metadata fixture writes fell from 100 to 10 for 100 operations at 10 distinct positions; every changed position remained synchronous. This measures logical writes to in-memory storage, not disk latency.

These are warmed source-path microbenchmarks. Symbol timing covers first-page lookup; full-pagination parity is checked separately. Frontend timing does not measure Svelte/DOM/WebView rendering. There was no forced GC; neither study proves whole-app latency, idle CPU, leak removal, or lower RAM. Frontend outliers and natural-GC variation remain in the raw results.

Memory observations are mixed: post-full-snapshot median heap was 8.19 -> 20.62 MiB while median RSS was 71.20 -> 70.16 MiB. Broad-match post-heap was 21.85 -> 26.73 MiB; one candidate RSS sample reached 103.75 MiB versus a baseline maximum of 95.11 MiB. Endpoint samples are not allocation rates or lifetime peaks, and do not establish the cause of these differences.

## Installed process performance (r2)

The run closed at 17:07:10Z with 16 variant/launch rows, 12 Full budget rows, and 48 checks: **34 met, 14 missed, 0 unknown**. Performance acceptance remains open despite successful measurement and teardown.

| Missed budget | Cases | Observed | Target |
| --- | ---: | --- | --- |
| GUI incremental RSS versus Lite | 6 | 517.112-519.676 MB | <=150 MB |
| Total managed idle CPU | 7 | 1.241-2.704% of one logical core | <1% |
| Added legacy-tool P95, GUI profile / initial install | 1 | +6.2429 ms | <=5 ms |

MB is decimal. RSS covers the complete managed CLI tree and can double-count shared pages; private-memory counters do not replace this RSS gate. These comparisons use Lite before/after observations for the matching launch type; added latency is a difference of P95s. External load and short-window CPU quantization remain limitations.

All 16 runners exited, all 12 Full store owners released, tracked managed/Worker remaining and unknown identities were zero, and the fixture was removed; no managed-runner fallback was used. Evidence: `.workspace/qa-REL-60-improve/performance-r2.json`, `.workspace/qa-REL-60-improve/performance-r2-summary.json`, and `.workspace/qa-REL-60-improve/performance-r2-result.json`.

Performance r1 is retained unchanged with 14 rows, an incomplete shutdown-identity check, and budget evaluation not run (`.workspace/qa-REL-60-improve/performance-r1.json`). The harness now reconciles the same captured PID/birth identities with a 5-second polling budget and 250-ms spacing, preserves bounded initial/intermediate/final observations, and checkpoints failure before strict zero-remaining/zero-unknown assertions. Collector time may extend past the polling budget. This changes evidence collection, not performance targets or required cleanup outcomes.

Microsoft's [memory target API](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2_19) offers best-effort inactive-memory reduction with possible swap/response costs; [TrySuspend](https://learn.microsoft.com/en-us/microsoft-edge/webview2/reference/win32/icorewebview2_3) requires a hidden controller and pauses scripts. Neither establishes a foreground RSS fix, and close already destroys this renderer. No memory-policy override, forced GC, or API experiment was used in these performance measurements.

## Natural GC observation (diagnostic only)

One passive QA-only observation ran from 17:39:40Z to 17:41:19.981Z across six Full headless cases. All 12 CLI/Core main-thread traces, matched OS CPU evidence, fixture completion, and graceful teardown were complete. Each observed role recorded four GC entries wholly inside its idle window and none in collector boundary bands: 48 inside entries out of 120 lifetime entries, with no recorded omission. These instrumented measurements do not replace the performance matrix.

| Mode / launch | Tree CPU % | CLI CPU ms | Core CPU ms | Full host CPU ms | CLI / Core inside GC wall ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| normal / initial | 1.727 | 0.000 | 15.625 | 93.750 | 4.402 / 3.958 |
| normal / cache | 0.245 | 0.000 | 15.625 | 0.000 | 3.516 / 4.376 |
| debug / initial | 3.922 | 78.125 | 93.750 | 78.125 | 4.107 / 4.262 |
| debug / cache | 0.495 | 0.000 | 31.250 | 0.000 | 4.306 / 4.197 |
| profile / initial | 2.965 | 78.125 | 78.125 | 31.250 | 3.008 / 4.021 |
| profile / cache | 2.681 | 0.000 | 78.125 | 93.750 | 3.478 / 3.890 |

The same entry counts and 3.008-4.402 ms of GC wall time per role occurred with materially different CPU counters; four CLI samples recorded zero CPU ticks despite GC entries. GC wall time cannot be translated into or subtracted from process CPU. CPU deltas were quantized in 15.625 ms steps; collector calls took 1.297-1.414 s, observer overhead is unremoved, and the GC observer did not cover Full host or background-engine work (Full host OS CPU was measured). This establishes temporal overlap, not CPU causation, and justifies no GC-policy change or new product fix. The original 14 matrix misses and unexplained native private-memory drift remain open. Evidence: `.workspace/qa-REL-60-improve/gc-idle-probe.json` (SHA-256 `c12e35e07db364b708fdf904d5b3f8969e6b0fcff1d0ddc565d97d5a81865f23`) and `.workspace/qa-REL-60-improve/gc-idle-probe-analysis.json`.

## Closed native GUI soak

The fresh-profile minimal-observer run completed 1,800,003 ms with 1,643 events, 109 soak samples and two post-soak idle snapshots. All 111 resource snapshots were complete with the same seven PID/birth identities; explicit quit occurred once and the owned tree stopped gracefully. No Playwright was attached during measurement; minimal CDP sampling still adds overhead.

Native-tree private commit was 246.137 -> 246.871 MiB (observed range 229.840-247.090), with ordinary-least-squares slopes of +0.227 MiB/min overall and +0.155 in the final five minutes (18 samples). WebView2 PID 8884 contributed the largest positive private slope, +0.185 / +0.182 MiB/min; this report does not identify its child role. RSS was 399.344 -> 237.500 MiB, with slopes -5.970 / -0.108 MiB/min. The early RSS reduction is not evidence of an optimization gain or lower live allocations; positive private drift remains unexplained.

Sampled JS used heap was 2.475-4.879 MiB with a final-five-minute slope of -0.008 MiB/min; visible DOM counts were fixed by tab at 84/87/791/2,220, DOM counters ranged 1,649-6,435 nodes, and listeners stayed at 12. These bounded observations do not prove universal leak freedom, a native-memory plateau, installed Core/host stability, or the foreground RSS gate. Evidence: `.workspace/qa-REL-60-improve/webview-soak-r1/webview-report.json` and `.workspace/qa-REL-60-improve/soak-r1-summary.json`; the summary records actual elapsed-time slope methodology, per-process trends, initial/final counters, and scope limits.

## Retention and Intelligence trade-offs

Closed-capture fixtures retained 512 -> 128 small sessions (32,768 -> 8,192 characters) and 64 -> 16 dense sessions (16,777,216 -> 4,194,304 characters). Oldest completed output can now be evicted before TTL under pressure; callers must collect needed replay. Character counts are deterministic retained payload, not RAM bytes or a whole-agent memory guarantee.

Evidence: `.workspace/qa-REL-60-improve/terminal-retention-baseline-r1.log` and `.workspace/qa-REL-60-improve/terminal-retention-optimized-r1.log`. These inject already-closed captures; native child execution and containment are outside that benchmark.

Six compact/expanded composition cases retained requirements and fit their 12,000/16,000-byte budgets. Additional context cost 447-1,049 bytes and 0.011-0.115 ms of median composition time. Later cancellation received 2/3 guard snippets instead of 1; inline fallback received 1 instead of 0; shared-output consistency received 2 instead of 0. Exact trimming, import ordering, and scope/provenance are also covered by the independent regression suite.

Evidence: `.workspace/qa-REL-60-improve/task-focus-baseline-r1.log`, `.workspace/qa-REL-60-improve/task-focus-optimized-r1.log`, and `test/full-context/task-focus-review.test.mjs`. These are synthetic retrieval/composition regressions, not untouched model-quality holdouts. No native Instant, High, or Extra High task-success improvement is established; the retained Candidate23 evidence discussed in `docs/full/task-success.md` already contained relevant files/guards, so missing retrieval is not an established cause.

## Installed r1 failure and recovery

Installed r1 passed both Full-job reopen cycles, then its third reopen during legacy work produced empty UIAutomation text/elements. The retained profile records a WebView2 browser crash: PID 20404, `RTSSHooks64.dll`, module offset `0x1490b6`, exception `0xc0000005`. BrowserMetrics was created at 16:36:24.706Z, dump at 16:36:27.042Z, metadata at 16:36:28.225Z, before failed UIA observation at 16:36:37.286Z.

Evidence: `.workspace/qa-REL-60-improve/live-gui-r1-report.json`; original metadata remains under `.workspace/builds/go-KEZYbv/home/full-state/fa2a7102134f27aa1cb1f705ad3d46affbaded6152f7d18c8c93044729b9e7e3/webview/EBWebView/Crashpad/watson_metadata`. Review read metadata/statistics only, not dump contents.

The old cleanup path left two known fixture processes. Writing only the fixture's private release marker completed it and left no remaining identities; no PID signal was sent. `.workspace/qa-REL-60-improve/live-gui-r1-recovery.json` records that recovery and explicitly leaves the UI failure unresolved.

The harness now captures bounded/redacted CLI output, native HWND class, owned processes, allowlisted Crashpad fields and dump statistics before cleanup; handles unknown RPC delivery with a private release marker; and retains failed-run artifacts even after clean process teardown. No Tauri/application/GPU/RTSS behavior was changed for r2.

R2 passed on the same candidate, but one passing retry does not establish that the RTSS-associated crash is fixed. The faulting module is observed evidence; sole causation and any lifecycle trigger remain unproven. R1 remains a failed historical run.

## Remaining acceptance and post-commit evidence

| Gate | Status / evidence boundary |
| --- | --- |
| Installed GUI r2 | Closed: passed as recorded above; no claim that r1's intermittent crash was fixed. |
| Installed process performance matrix | Measurement CLOSED; budget gate OPEN: 34/48 checks met, 14 missed, 0 unknown. All stated targets and the r1 failure history remain. |
| Fresh-profile 30-minute GUI soak | CLOSED: workload and graceful teardown passed, with stable sampled identities and bounded JS/DOM observations. Positive native private-memory drift remains unresolved; this is not installed Core/host or universal leak-freedom proof. |
| Native Instant / High / Extra High quality | OPEN: no available native-model execution path established actual task-success improvement. Deterministic context evidence is scoped as above. |
| Final clean package | Recorded after the source commit in `.workspace/qa-REL-60-improve/local-finalization.json`: commit, clean manifests, artifact hashes, installed checks and verified local signature. The earlier working-tree candidates alone do not attest the final package. |
| Local main integration / agent rollout | Recorded in the same finalization file and its referenced cutover plan/result: actual commit, PID/birth/image evidence, connectivity, UI and any rollback. A prepared controller alone is not execution evidence. |
| Broader REL-60 / parent acceptance | Remains open for platform, signing, product checks and REL-58 backlog. A local code merge or signed local runtime update does not mark those tasks Done or authorize publication. |

If the post-commit finalization record is absent or incomplete, those actions have not been established by this document. Do not infer completed rollout, all budgets passing, or release approval from source-test success.
