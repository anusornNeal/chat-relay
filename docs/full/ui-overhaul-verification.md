# REL-61 UI overhaul verification

## Status and evidence scope

**Candidate 3 packaging, installed GUI verification, controlled runs r5/r6, final authored-case run r11, all 13 visual QA cases and the scoped fresh R9 resource gate passed.** This 2026-11-30 record separates source, release-GUI, visual and resource evidence. Historical failures and measurement limits remain recorded below.

Evidence paths are relative to the primary repository's `.workspace/qa-REL-61/`; implementation is in `.workspace/worktrees/REL-61/`. Source, controlled presentation, installed workflow, and approved visual QA are separate gates.

## Implementation covered

The presentation provides searchable sessions, readable activity, Changes, Output, Evidence, details, local fonts, and responsive layouts. Session status, host availability, Relay connectivity, and historical errors have separate meanings. Technical identifiers stay in details.

Only bounded, authority-scoped selection/tab/scroll metadata is persisted; snapshots, output, diffs, credentials, and authority tokens are excluded. Scope changes, denied access, and unavailable selections clear private state. A retained snapshot after a host read failure is marked **Last known data**; a cold failure shows unavailable content. The final controlled r5 run verifies both states.

Fixed private `changes.list`/`changes.diff` commands read authorized sessions. Actual Git status/counts replace checkpoint inference. Lazy bounded diffs represent binary, truncated, stale, omitted, and unavailable results explicitly. Canonical workspace/Git-root validation, literal path arguments, secret/metadata exclusions, symlink checks, redaction, and executable-filter rejection protect the read path.

Full jobs retain exclusive claims. Changes admission waits at most 250 ms; only a proven queue timeout becomes “Workspace is busy. Refresh Changes after the running operation finishes.” Authentication and other failures retain their handling.

Native generation cancellation and endpoint disconnect handling release pending reads. Cancellation reaches metadata lookup, queued admission, and Git work; accepted `agent.quit` remains exempt. Installed evidence below confirms X-to-tray continuity and post-job diff recovery.

## Executed checks

| Gate | Observed result | Evidence |
| --- | --- | --- |
| Initial source batch | 131 passed, 0 failed, 1 skipped | `source-tests-result.json`, `source-tests.log` |
| Affected backend batch | 41 passed, 0 failed, 1 cancelled | `backend-tests-r2-result.json`, `backend-tests-r2.log` |
| Corrected queued-cancel regression | 1 passed; 423.9405 ms test, 528.2078 ms total | `queued-cancel-r3-result.json`, `queued-cancel-r3.log` |
| Native release tests | 6/6 passed | `rust-release-test.log`, `rust-release-test.exit` |
| Frontend r4 build | Passed, exit 0; 123 modules transformed | `frontend-build-r4.log`, `frontend-build-r4.exit` |
| Isolated native r4 build | Passed, exit 0; 2m 21s | `rust-release-build-r4-isolated.log`, `rust-release-build-r4-isolated.exit` |
| Candidate 3 packaging | Passed, exit 0 | `candidate-pack-r3.log`, `candidate-pack-r3-result.json` |
| Installed GUI r4 | Passed, exit 0 | `live-gui-r4-report.json`, `live-gui-r4-result.json` |
| Final controlled r5 short-run | Passed; 22 recorded checks, 13 screenshots, graceful native quit | `webview-r5/webview-report.json` |
| Final controlled r6 edge cases | Passed; 23 checks, same final GUI binary | `webview-r6/webview-report.json` |
| Authored-case GUI r10 | Stopped after 26 recorded groups; harness role-selector failure | `webview-r10/webview-report.json` |
| Final authored-case GUI r11 | Passed; 32 checks, same final GUI binary and owned-tree cleanup | `webview-r11/webview-report.json` |
| Final harness/finalizer syntax | Passed; 5 files | `final-syntax-check-result.json` |
| 30-minute r3 execution | Completed; attached-streaming memory trend not accepted | `webview-r3/webview-report.json` |
| Fresh final-binary r9 | Completed; 1,800,008 ms; scoped resource gate accepted | `webview-r9/webview-report.json`, `performance-acceptance.json` |
| Approved visual QA | **13 PASS**, exact frozen-v4 case/revision links | `webview-r5/flowly-visual-receipts.json` |
| R7 attachment comparison | 23 harness checks passed; resource interpretation **Inconclusive** | `webview-r7/retention-analysis.json` |

The initial skip is the Linux-only owned-Node-child collector test on Windows. Two admission regressions were added afterward: busy/recovery passed in the affected batch; queued cancellation passed in its corrected rerun. Both now have passing evidence. The 41-pass batch overlaps earlier coverage and must not be added to the initial 131 plus two new regressions.

Native tests cover creation retry, close/exit/reopen races, repeated-open coalescing, command allowlisting, and pending-read disposal. Mental/static review is **Simulated / Not Executed**, not an empirical pass.

## Final candidate and installed evidence

Candidate `1.9.0-rel61.candidate.3.gui` is an unsigned Windows x64 candidate installed with ephemeral local test trust, not the production account.

- GUI binary SHA-256: `3d7b5d294054c3026a1e7828587f33f6db621da533edc16ac5893dbefb2f62d2`.
- Archive SHA-256: `883d295301bb3e2dee4cac0e9097b9394e688f3d31ca11d99918f9b532ee41cc`.
- Build input: `.workspace/builds/rel61-final-cargo/release/chat-relay-full-desktop.exe`.
- Installed run: `2026-11-30T13:50:25.502Z`–`13:51:43.685Z`.

The live report confirms owned Git diff, redacted output, busy Changes during a Full job, two Full-job close/reopen cycles, retained Core/host/GUI identities, selection restoration, diff recovery, recorded job evidence, and legacy-terminal continuity. Full and legacy workloads run in separate phases because their effects cannot overlap. Both jobs complete exactly once. Cancelled quit preserves the runner; confirmed quit stops Core/host/GUI/jobs, releases the store owner, and completes clean fixture teardown. UIAutomation verifies accessible text/actions; visual fidelity is a separate gate.

## Controlled renderer evidence

The r3 authenticated controlled-provider measurement started `2026-11-30T13:33:00.153Z`, using `.workspace/builds/rel44-cargo/release/chat-relay-full-desktop.exe`, SHA-256 `341035e18c92156f23374028535136c3138e6e587df4c2f0ce3cf5ae5f212c27`. This is not the final candidate hash.

R3 completed 1,800,015 ms of streaming, 1,628 updates and 108 samples, plus 20 single-window close/reopen cycles and clean confirmed quit, exit 0. Hidden snapshot work stayed absent; metadata restoration, local fonts, output bounds/redaction and keyboard navigation passed. Stable DOM counts do not establish memory acceptance. Controlled states do not prove real authorization faults.

Final r5 used the final candidate GUI hash above and passed `2026-11-30T13:56:23.654Z`–`13:56:58.553Z`: 22 recorded checks, 13 screenshots, retained-snapshot versus cold-error behavior, one close/reopen cycle, and one explicit quit with native graceful exit/owned-tree cleanup. All 13 screenshots now have recorded **PASS** verdicts against exact cases and frozen revision `rev_40ee5dad-82a5-4a35-a19b-2fbc21db470f`; `webview-r5/flowly-visual-receipts.json` retains the links and verdicts.

Same-binary r6 passed 23 checks, including actual added/deleted Git hunks and truncated stress diffs. Controlled binary/unavailable responses rendered no stale diff rows, then normal Changes recovered. These synthetic states are distinguished from real Git text evidence in `webview-r6/webview-report.json`.

Final r11 passed all 32 recorded groups, adding exact real clipboard comparisons for two identically titled sessions in different projects, Untitled timestamp, a selected full Thai title at 390 px, deterministic operation labels and failed-search Details. It exercised ten session states/fallbacks in sidebar/header/Details, nine scoped job transitions, active monitoring without a job, and Completed with **Not verified** evidence. Controlled Relay reconnecting/unknown, session-search miss, keyboard focus, fresh activity after reopen, unavailable selection and changed scope while hidden, denial clearing loaded Output, and absence of mutation controls across four tabs also passed. These controlled states do not claim a live network outage. R11 used the same final GUI hash and ended with confirmed native exit and owned-process cleanup.

Captures use 1440×800, 1024×768, and emulated 390×844 CSS viewports. The native minimum width is 760 px: 390 px demonstrates CSS behavior, not a native narrow window or mobile OS. CDP adds observer overhead.

## Retained failures and corrections

- Initial Rust compilation failed with E0308: `theme` required `Option<Theme>`. Corrected to `Some(Theme::Dark)`; `rust-release-build.log` remains.
- Installed r1 found no actionable session through UI automation. R2 reached real Changes but attempted legacy work during a Full effect and received `full_scoped_effect_active`. Both reports remain failed.
- Installed r3 showed owned diff/redacted output, then its 10-second wait ended while Changes queued behind an exclusive Full job. Bounded busy handling and cancellation fixed this path; installed r4 confirms busy/recovery.
- The first queued-cancel test waited for an enqueue notification from a subscription intended for later state changes. Only its barrier changed to observe actual ticket registration; no timeout increase or product workaround. Failed batch and passing rerun remain separate.
- Authored-case r10 stopped after 26 recorded groups when the harness queried a `type=search` field using the `textbox` role. Corrected the locator to `searchbox` and excluded the legitimate Activity search from the mutation-input assertion; no product or binary change. Failed r10 and successful 32-group r11 remain separate. A read-only scan of r10's unique run path found no remaining owned process.
- Controlled r4 failed after WebView2 browser `msedgewebview2.exe` 158.0.4370.45, PID 36612, crashed at 13:50:03–04Z, before harness cleanup. Crashpad metadata identifies a read access violation `0xc0000005` inside RivaTuner Statistics Server's `RTSSHooks64.dll` at offset `0x1490af` (`webview-r4/crash-diagnosis.json`). The triggering call/full causal stack remain unproven. No RTSS settings changed. Same-binary r5 and installed passes do not establish that this environment compatibility issue is fixed or measure recurrence.

## Resource measurements and limits

Installed r4 samples the whole CLI/Core/host/GUI/job tree with **one running Full job**; the observer and loopback Worker are excluded. Tray observations follow a five-second settle. Values below are observed sample maxima, not lifetime peaks; MiB uses 1,048,576 bytes.

| Metric | Visible, 17 processes | Tray, 11 processes |
| --- | ---: | ---: |
| Resident / working set | 777.19 MiB | 409.25 MiB |
| Private working set | 220.10 MiB | 115.05 MiB |
| Private committed bytes | 534.51 MiB | 308.01 MiB |

The respective observation windows were 6.435 and 6.616 seconds. Resident sums can double-count shared pages. Private working set counts private resident pages; private bytes count private committed memory, not RAM residency. WebView2 may retain subprocesses after window disposal. These installed measurements must remain separate from controlled GUI-only measurements.

### Final fresh measurement: R9

**The observed 30-minute Windows resource gate is accepted with the limits below**, recorded in `performance-acceptance.json` and independently reviewed in `webview-r9/memory-findings.json`. Detailed per-process, per-tab and time-window statistics are in `webview-r9/memory-trend-analysis.json`. No absolute RAM or CPU ceiling was invented.

R9 used the final candidate GUI hash, a fresh native process and WebView profile, and `--soak-only --soak-observer minimal --soak-tab-ticks 15`. Playwright did not attach before or during streaming or idle measurement. The bounded raw observer called only Runtime evaluation, heap usage and DOM counters, without enabling Network, Debugger, Log or Runtime event domains. It still adds measurement overhead; no forced GC was used. Playwright connected afterward for confirmed Quit.

Streaming ran from `2026-11-30T14:33:33.452Z` to `15:03:33.460Z`: **1,800,008 ms, 1,640 events and 109 samples/tab selections**, about 0.91 observed requests/s. All seven PID-plus-birth identities stayed constant. Every OS/JS/DOM metric was finite and complete. Activity had 100 rows at each Activity sample, Changes had 418 diff rows at each Changes sample, and rendered DOM peaked at 2,220 nodes.

| Private commit trend | Whole run | Last 10 minutes | Last 5 minutes |
| --- | ---: | ---: | ---: |
| GUI + WebView2 tree, MiB/min | +0.087 | +0.220 | −0.272 |
| Renderer, MiB/min | +0.127 | +0.129 | −0.250 |

Last-ten-minute private commit ranged from **238.79 to 256.11 MiB** for the GUI tree and **63.17 to 76.45 MiB** for its renderer. Native Rust GUI private commit ranged from 6.40 to 7.20 MiB over the run. These are GUI-only measurements; Core/host/jobs are excluded and must not be compared directly with the installed whole-tree table above.

The positive whole-run and last-ten-minute slopes are real descriptive estimates, not zero. Renderer five-minute means were 67.78, 68.26, 69.56, 68.33, 70.63 and 71.08 MiB: a small few-MiB drift within an oscillating envelope. Whole-run/last-ten/last-five r² values were 0.035/0.046/0.012 for total commit and 0.067/0.014/0.012 for the renderer. Autocorrelated samples and only 4–5 tail observations per tab do not support strong statistical extrapolation.

Used JS heap repeatedly returned to about 2.67–3.20 MiB; five-minute DOM low-water counts were 441, 441, 448, 448, 448 and 448. Documents settled from an initial four to two, and event listeners stayed exactly 11 in all samples. These recurring low-water levels and the negative last-five-minute commit slopes support bounded behavior in this workload. Private commit alone cannot distinguish allocator caches from retained native allocations, and this finite run cannot exclude a slower leak or different-workload behavior.

The subsequent 6.358-second idle interval measured **0% of one logical core**, with all seven process identities matched. Explicit Quit then exited the native monitor with code 0 and confirmed the owned GUI tree stopped. A sampled idle interval is not a lifetime zero-CPU guarantee.

### Earlier measurements retained

R3 streaming had predictable live DOM counts of 793/2,220/87/84 and bounded rows, but private commit did not plateau: total OLS slopes were +2.3768 MiB/min overall, +2.1145 in the last ten minutes and +2.2948 in the last five. Growth concentrated in one WebView2 child. This remains contrary evidence (`webview-r3/memory-trend-analysis.json`); the larger ramp was not reproduced by fresh R9, but its precise mechanism is unproven. Falling RSS alone is not the acceptance argument.

R3's separate reopen/5/10/15/20-cycle samples each had seven processes, private commit 196.06–200.35 MiB and RSS 350.24–352.32 MiB; final cycle private commit was 197.32 MiB. This supports bounded disposal/reopen on its explicitly recorded earlier GUI hash. Reopen median was 830.46 ms, p95 981.23 ms, range 806.45–1,014.73 ms; no latency SLA was invented.

R7's two-minute attached/detached/reattached phases were **Inconclusive**: similar throughput with GC/allocator sawtooth prevented a clean observer contrast (`webview-r7/retention-analysis.json`). R8's ten-minute minimal-observer diagnostic showed recurring low-water levels and a late renderer/allocated-heap reset, but used a previously instrumented page and a faster three-tick tab cadence. It is diagnostic evidence, not the fresh acceptance run (`webview-r8/memory-findings.json`).

The source audit found bounded collections and fixed listener counts, not a proved heap-retainer mechanism (`frontend-retention-audit.json`). [REL-60 measurements](performance-verification.md) remain historical context. Windows evidence does not establish macOS or Linux runtime acceptance.
