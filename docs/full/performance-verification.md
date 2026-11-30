# Full performance verification — 30 November 2026

This document records REL-60 candidates and their original provisional budgets. REL-61 changes the Windows renderer and must report its own visible/tray, repeated-reopen and sustained-stream evidence; these historical numbers do not verify the redesign. Its approved acceptance has no agreed absolute memory cap.

Evidence paths are relative to `.workspace/p0-verification/` in the REL-60 worktree. The original provisional budget targets remain unchanged. Report completeness and target attainment are assessed separately against the authored criteria. See [P0 verification](p0-verification.md) for source, candidate, functional and platform scope.

## Candidate.14 R3 — complete measurement, three CPU targets unmet

Candidate.14 uses clean source `9a1c9a57e46590f03547028c7acd08a6192a8e7c`. The optional authenticated session export/logical-deletion capability and GUI invalidation changes required new runtime and GUI artifacts. The affected source batch passed 87/87 cases; build, package and installed functional journeys are recorded separately. R3 measures the same benchmark workload on that new revision. It does not replay export/deletion as part of the timed workload or reassign candidate.13 evidence.

The one authorized R3 matrix ran from **2026-11-30T07:37:59.420Z to 07:43:38.354Z**; the outer terminal observed actual exit 0 at 07:43:38.379Z. It completed **16/16 rows and all 48 checks: 45 met, 3 missed, 0 unknown**. `measurementCompleted=true` and `all48BudgetChecksMet=false` are separate results. The three misses are total managed idle CPU; no threshold, warmup, sample count or denominator was changed, and no row was rerun.

| Budget | Met | Missed | Recorded result |
|---|---:|---:|---|
| Incremental idle resident memory ≤150,000,000 B | 12 | 0 | Maximum 116,424,704 B; absolute Full-tree maximum 258,551,808 B |
| Total managed idle CPU <1% of one logical core | 9 | 3 | Misses 1.3273–3.2518% |
| Added legacy fs.stat P95 ≤5 ms | 12 | 0 | Maximum paired difference +4.7837 ms |
| Local event-processing P95 <1 ms | 12 | 0 | Maximum 0.1735 ms |

The resident-memory criterion is the incremental difference against the paired Lite observations, not a claim that the whole Full tree fits in 150 MB. The absolute observed Full-tree range is **238,878,720–258,551,808 B**. Memory and latency use the worse of the matching Lite-before and Lite-after comparisons. Added latency is a difference of P95 values, not a P95 of per-request differences.

| Variant / launch | Incremental idle RSS MB | CPU % of one core | Added legacy P95 ms | Local event P95 ms | Result |
|---|---:|---:|---:|---:|---|
| Headless Normal / initial | 106.717 | 3.2518 | 1.4276 | 0.0683 | CPU target missed |
| Headless Normal / verified cache | 104.464 | 1.3273 | 3.5878 | 0.0790 | CPU target missed |
| Headless Debug / initial | 96.543 | 0.4147 | 1.3543 | 0.1289 | 4/4 met |
| Headless Debug / verified cache | 108.470 | 0.2086 | 2.0912 | 0.1735 | 4/4 met |
| Headless Profile / initial | 107.536 | 0.0000 | -1.1209 | 0.1535 | 4/4 met |
| Headless Profile / verified cache | 108.442 | 0.2125 | 0.1086 | 0.1729 | 4/4 met |
| GUI Normal / initial | 108.302 | 0.0000 | 4.7837 | 0.0635 | 4/4 met |
| GUI Normal / verified cache | 108.925 | 0.0000 | 3.2657 | 0.0656 | 4/4 met |
| GUI Debug / initial | 111.362 | 0.4254 | 0.7405 | 0.1360 | 4/4 met |
| GUI Debug / verified cache | 116.425 | 0.0000 | 0.3866 | 0.1574 | 4/4 met |
| GUI Profile / initial | 109.879 | 0.2064 | -0.4823 | 0.1477 | 4/4 met |
| GUI Profile / verified cache | 114.909 | 2.5083 | 1.3840 | 0.1640 | CPU target missed |

The procedure retains eight variants—Lite before, headless and GUI Normal/Debug/Profile, and Lite after—each with initial installation and verified cache. Every Full row uses five legacy warmups, forty measured legacy calls, forty scoped reads, forty local event-processing observations and the requested 5,000 ms idle delay. All six GUI rows confirmed the same named GUI PID/birth identity at readiness and both idle boundaries. Visual correctness has separate GUI evidence.

This run used Node v24.22.1 on Windows x64, with 12 logical CPUs recorded. It added no stage observer, CPU profiler or forced GC. The loopback Worker and OS collector remain outside the measured CLI tree; their contention can still affect timing. Unrelated user workloads were not stopped or controlled, OS page caches were not flushed, and this is a 64-source-file fixture. Resident sums can double-count shared pages and two OS snapshots do not establish a lifetime memory peak. Usage persistence is disabled equally across fixture variants; default production usage I/O is outside this comparison.

### Current CPU findings and interpretation

The saved before/after PID and process-birth identities match in the three missed windows. Roles below are inferred from the unique parent graph and executable basenames. Summing their CPU-counter deltas reproduces the recorded aggregate percentages.

| CPU miss | Effective counter interval ms | CLI CPU delta ms | Core CPU delta ms | Full-host CPU delta ms | Native GUI CPU delta ms | Total CPU delta ms |
|---|---:|---:|---:|---:|---:|---:|
| Headless Normal / initial | 7,207.5594 | 109.375 | 62.500 | 62.500 | — | 234.375 |
| Headless Normal / verified cache | 7,063.35115 | 0 | 15.625 | 78.125 | — | 93.750 |
| GUI Profile / verified cache | 6,852.3493 | 0 | 78.125 | 78.125 | 15.625 | 171.875 |

The corresponding role identities are CLI/Core/Full 37764/38744/36264, 27984/384/13748, and 37756/8076/17712 with GUI 39932. Their exact birth timestamps, resident/private counters and ancestry remain in `performance-r3-analysis.json`; these numbers are historical observations, not later process-control authority. Console hosts contributed zero CPU delta in all three missed windows.

The effective intervals retain the original midpoint treatment of collection duration around the requested five-second delay. CPU is the complete managed-tree percentage of **one logical core**, without dividing by the machine's 12 CPUs or subtracting Lite CPU. Lite-before and Lite-after initial rows themselves recorded 2.3018% and 1.5141%; those observations do not waive the Full CPU limit.

In the same three windows, Full-host RSS fell by 16,388,096–19,623,936 B. That is a correlation with reclamation, not identification of a GC cause. R3 contains no CPU profile or GC observer, and the historical candidate.13 diagnostic below cannot identify R3's cause retrospectively. The later idle counters also do not establish causes for earlier tool-request latency.

RAM, latency and local event-processing targets were met for all twelve Full rows in this run. Compared with historical R2, R3 has three rather than six missed checks, but one uncontrolled run on a changed revision is not a causal regression experiment or a general improvement guarantee. The three CPU misses remain explicit findings. The existing native renderer, bounded preparation lifetime and awaited parser termination are retained; these counters alone justify no new runtime patch, engine flag, forced-GC shortcut or budget waiver. Further performance remediation should be tied to a demonstrated hot path and controlled, reproducible evidence. No additional measurement was run to obtain more favorable results.

### Current cleanup, source and evidence

All sixteen CLIs exited 0, all twelve Full SQLite owners released, and every pre-stop identity capture succeeded. Each completed identity check found zero remaining and zero unknown managed processes. All nine captured Worker-tree handles observed exit and closed, with zero unknown/late-unknown identities and no overflow. No managed-runner fallback was needed; the Worker tree used the documented held-handle teardown. The disposable fixture was removed. Source, artifacts, GUI inputs and all protected historical evidence were unchanged. This closure statement covers the owned QA fixtures, not unrelated user processes.

The current headless and GUI artifacts share runtime/contracts fingerprint `9007e559a2298038c724965dca466938b03462a7d859ae4b38d426da43297b50`. The package proof is `candidate14-package-evidence.json`, SHA-256 `c0f8579ec30ad12c520ec62b9507c15bde7fb91188db834b937c5389f7e54eb3`; the source-batch proof is `lifecycle-verification.json`, SHA-256 `3d2f60d8e7703a0800234bd06badf9d3a3e7c82c1946a40b0cc8cf68f60cad70`.

| Artifact | Bytes | SHA-256 |
|---|---:|---|
| Candidate.14 headless archive | 24,314,368 | 267331b2036a154b0aa28f43211fa43565c82d4bdaa83c77cdd6c5603f8ec032 |
| Candidate.14 GUI archive | 24,700,928 | e976b633565dc7b667c86e22fb081865176cbf6eb9048734bbc929184c846501 |
| Packaged native GUI executable | 385,536 | e41410a477710f5583e3f2d16645c065524bac2bc489abc5aebf7d15a222aa31 |

| Evidence | Bytes | SHA-256 |
|---|---:|---|
| performance-r3.json | 142,924 | daa484d5cfa41403f10c5ed66a5417bf7b40706ba1d7b433e862fb2bf2daaed4 |
| performance-r3-evidence.json | 47,437 | 1eae43152876ab03b8869d5cbfcc60688d27c05cd3788382204bdcc3925e4478 |
| performance-r3.log | 2,879 | 514b39c4235c2cc824c55084e53b6ea70333a25559cd43f0a897b295ef0a4dee |
| performance-r3-analysis.json | 169,858 | 8bc05fb5af14676fe47f418f19a329fda4faee12cc7da5ad4713240cb35b4680 |

The analysis derives all sixteen rows, exact budget classifications and per-process deltas from immutable files. It verifies input hashes before and after derivation and runs no workload, observer or profiler. R3 remains Windows x64 fixture evidence, not production-network latency, cloud billing, universal performance, cross-platform qualification or release approval. Zero additional per-tool Durable Object calls is supported by the separate named no-quota regression/source review, not inferred from these latency values.

Historical candidate.13 R2, the instrumented CPU/GC diagnostic, and earlier failures below retain their original observations and source identities.

## Historical candidate.13 complete measurement — provisional targets unmet

The unchanged candidate.13 source `7df3a58f6e487199ff41c2104b5266013dcd54fa` completed the planned 16-row matrix at 2026-11-30T06:15:02.313Z–06:20:16.922Z. All 48 checks were evaluated: **42 met, 6 missed, 0 unknown**. Measurement exit 0 means the procedure and cleanup completed; `all48BudgetChecksMet=false` means six provisional targets remain unmet. It does not make a complete, honest measurement report incomplete. REL-44 and REL-57 require measured results and limits; REL-60 requires analysis/remediation for missed targets, with no silent waiver.

| Budget | Met | Missed | Recorded result |
|---|---:|---:|---|
| Incremental idle resident memory ≤150,000,000 B | 12 | 0 | Maximum 123,596,800 B; absolute tree maximum 266,240,000 B |
| Total managed idle CPU <1% of one logical core | 8 | 4 | Misses 2.1183–3.0480% |
| Added legacy fs.stat P95 ≤5 ms | 10 | 2 | Strict misses +5.0236 and +7.9251 ms |
| Local event-processing P95 <1 ms | 12 | 0 | Maximum 0.1822 ms |

| Variant / launch | CPU % | Worst paired added legacy P95 ms | Unmet checks |
|---|---:|---:|---|
| Headless Normal / initial | 3.0480 | 0.6466 | CPU |
| Headless Debug / verified cache | 2.1183 | 5.0236 | CPU and latency |
| Headless Profile / verified cache | 2.2815 | 1.8869 | CPU |
| GUI Normal / initial | 0.2142 | 7.9251 | Latency |
| GUI Normal / verified cache | 2.2518 | 2.5901 | CPU |

The +5.0236 ms result is not rounded into a pass. GUI Normal initial exceeds the limit against both paired Lite values: +7.5276 to +7.9251 ms. No thresholds, sample count, CPU denominator or warmup were changed.

### Recorded CPU attribution

The following roles are inferred from the observed parent graph and executable basename. Before/after PID and process-birth identities match, and the per-process deltas reproduce the original aggregate CPU percentages exactly.

| CPU miss | Effective observed interval ms | CLI CPU delta ms | Core CPU delta ms | Full-host CPU delta ms | Native GUI / console-host delta |
|---|---:|---:|---:|---:|---|
| Headless Normal initial | 7,176.8282 | 78.125 | 109.375 | 31.250 | 0 |
| Headless Debug cache | 7,376.0583 | 0 | 78.125 | 78.125 | 0 |
| Headless Profile cache | 7,533.5429 | 78.125 | 78.125 | 15.625 | 0 |
| GUI Normal cache | 6,938.9782 | 15.625 | 78.125 | 62.500 | 0 |

These intervals include the original midpoint treatment of OS-collector duration around the requested 5,000 ms delay; the procedure and formula were unchanged. The first miss, for example, has 218.750 CPU-ms over 7,176.8282 ms.

Across those same four windows, Full-host RSS fell from 85.000–86.659 MB to 66.200–66.638 MB; CLI and Core also reclaimed resident memory. This motivates CPU/GC investigation but does not establish a GC cause by itself. Native GUI and console hosts contributed no CPU delta in the CPU-miss windows. The GUI Normal initial latency samples occurred before the later idle interval, so those idle counters cannot identify the latency cause.

### Cleanup and provenance

All 16 CLIs exited 0, all 12 Full SQLite owners released, and all 16 pre-stop identity captures succeeded. Each subsequent check observed zero remaining and zero unknown identities. All nine held Worker-tree handles observed actual exit and were closed, with zero unknown/late-unknown identities and no late overflow. The fixture was removed, no managed fallback ran, and source/artifacts/protected prior reports were unchanged. Unrelated user workloads were left running and uncontrolled.

| Evidence | Bytes | SHA-256 |
|---|---:|---|
| performance-r2.json | 142,932 | 0a238812a211c4a1f7df69357d83227ad7675faa5c4c3c0a38c76aea3d7d88a1 |
| performance-r2-evidence.json | 32,990 | 72d7e609b727b085ba87753b5ec789deda0016ed6f606a793096933cfe035e39 |
| performance-r2.log | 2,853 | f641bb9162dcd4bfbb928f958d248e85beeb40761bd2d989bdb140cb52ade15b |
| performance-r2-analysis.json | 116,908 | 90f6a0fa052c7dead859df5c682a9b1cfcf661f0cc61ddabea92a41ac78c6f6d |

The analysis file derives all 16 rows and process deltas from the original reports; it ran no new measurements. Historical incomplete and diagnostic attempts below remain unchanged.


### Decision and remediation

The Windows candidate retains native Win32 controls. The measured incremental idle RSS target is satisfied on every R2 Full row; the chosen renderer also has actual installed lifecycle and native-control evidence. This supports the current Windows implementation decision. It does not establish that the renderer alone caused the difference from the historical Tauri/WebView prototype, which used a different revision and procedure.

Two confirmed implementation defects were corrected before R2: the long-lived CLI no longer retains heavyweight artifact preparation, and graph cancellation waits for actual parser Worker termination before releasing admission. The first cancellation verification failure was diagnosed and fixed; its failed attempt remains in the ledger below. R2 then completed all 16 rows without a refresh failure.

The remaining short-window CPU and legacy latency misses stay recorded. Static review did not identify an idle spin in the CLI, Core resource sampler, diagnostics or parser/workspace paths. The existing resource sampler is active only while work requires it; control/authority checks and the second workspace freshness check are retained. A counter/RSS correlation alone is insufficient justification to remove these checks, disable GC or alter engine flags.

The diagnostic below is the bounded next investigation. Any later performance change should be based on a demonstrated hot path, preserve authorization/lifetime semantics, and be followed by an uninstrumented paired measurement using the unchanged targets. A settled idle window can help distinguish startup reclamation from sustained idle activity, but cannot retroactively replace the original window. Stable repeated trials on a controlled target are needed before claiming general latency or CPU behavior. No provisional threshold is revised by this report.

## Bounded CPU/GC diagnostic — investigation completed

A single diagnostic ran on unchanged candidate.13 from 2026-11-30T06:34:41.046Z to 06:36:33.079Z and exited 0. It covered headless Normal and GUI Normal, each with initial installation and verified cache. It retained the original five legacy warmups, 40 legacy requests, 40 scoped requests and first requested 5,000 ms idle window. A separately labeled later 5,000 ms window reused the first after-snapshot and added one subsequent snapshot.

Standard Node CPU profiling and a bounded passive GC observer covered the exact owned CLI, Core and Full host. All **12 main-thread profiles, 12 main-thread GC receipts and four separately declared parser Worker profiles** were present; GC records dropped zero entries. Profiles and metadata totalled 3,286,477 bytes outside the disposable fixture. The adapter recorded per-request wall/monotonic boundaries without raw request payloads, credentials, environment or command-line values. Standard CPU profiles still contain function/module metadata.

**These are instrumented diagnostic observations, not a new acceptance run.** There is no Lite baseline, and profiler/observer/native-thread cost cannot be subtracted or estimated as a budget correction.

| Normal mode / launch | First counter-window CPU % | Later counter-window CPU % | GC entries / major events in first counter window | GC entries in later window | Scoped requests overlapping minor GC |
|---|---:|---:|---:|---:|---:|
| Headless / initial | 6.4154 | 4.1261 | 12 / 6 | 0 | 4 / 40 |
| Headless / verified cache | 5.4964 | 3.6193 | 12 / 6 | 0 | 4 / 40 |
| GUI / initial | 5.1349 | 6.0671 | 12 / 6 | 0 | 5 / 40 |
| GUI / verified cache | 6.1901 | 3.1034 | 12 / 6 | 0 | 5 / 40 |

All 160 measured legacy requests had zero observed GC overlap, including the stated sensitivity check. Eighteen of 160 scoped reads overlapped minor GC; none overlapped major GC. These are observations of this instrumented run and cannot explain or exclude causes for the earlier R2 latency misses.

Major GC occurred after the measured tool-request phase, supporting automatic memory reclamation as an observed mechanism. In the independently cross-checked headless-initial row, each Node role recorded four GC entries within the pure first idle delay, with observed durations of approximately 4.242 ms (CLI), 4.489 ms (Core) and 3.387 ms (Full). Those durations are not total GC CPU; concurrent/background native work is not measured by summing main-thread pause events.

In every pure later idle delay, main-thread CPU samples were entirely `(idle)`, except GUI-cache Core, which was 99.9921% idle and had about 0.398 ms of Node-internal sampled wall weight. There were no GC entries in those later windows, yet OS process-tree CPU remained 3.103–6.067% under profiling. All four parser Worker profiles ended before the measured tool phase. This does not demonstrate a sustained application JavaScript hot loop, and GC alone does not account for all observed process CPU.

### Clock and sampling limits

CPU-profile `timeDeltas` are sampled wall-interval weights, not OS CPU milliseconds or exact execution durations. The analysis conditionally maps profile timestamps using captured start/end hrtime-to-performance brackets; both anchors must lie within the profile span. It does not claim exact cross-clock epoch alignment.

GC epoch timestamps use each process's `performance.timeOrigin + startTime`. Request-overlap sensitivity expands the boundary by the adapter's observed wall/performance discrepancy plus the role's observed discrepancy plus 1 ms. This is an explicit sensitivity exercise, not a calibrated confidence interval. OS counter windows retain midpoint collection timing and its half-collection boundary uncertainty. The first idle counter window and pure five-second wait remain separate quantities.

Profiling and background native threads, observer callbacks and uncontrolled external workloads can all affect process CPU. Main-thread sampled stacks do not quantify their individual costs. Therefore this diagnostic supplies no proven sole cause for the six R2 misses and no justified new runtime patch, engine flag, forced-GC shortcut or threshold waiver. The R2 result remains **42 met / six missed / zero unknown**.

### Diagnostic cleanup and evidence

All four CLIs exited 0 and all four Full store owners released. Every captured managed-tree check observed zero remaining and zero unknown identities. Nine held Worker-tree handles observed actual exit and were closed, with no unknown or late-unknown identities. The fixture was removed. Source, candidate archives and all protected R2 files remained unchanged.

The derived analysis ran no new workloads and verified all input/profile hashes. The preload, adapter and wrapper remain ignored diagnostic code, with no product changes.

| Evidence | Bytes | SHA-256 |
|---|---:|---|
| performance-cpu-gc-diagnostic.json | 248,633 | eb0f155acb45f8c4548132d2e400ba027d0e0296daef0e4a452128274a8bf64e |
| performance-cpu-gc-diagnostic-evidence.json | 146,646 | 03f510bfa569d083a6c10007122fe8ff5d499c20487d343e37e5da1f12ce28c7 |
| performance-cpu-gc-diagnostic.log | 1,010 | 6a3de6862b1a1f5a2100dafab8c843d0b83b4fca01cbc046f7198189bdc557e4 |
| performance-cpu-gc-analysis.json | 976,594 | 23422c045786286de3478427439b83a22164745d97ee1ffc737578f4a6b621bd |

The diagnostic uses the documented Node 24.22.1 [CPU profiler](https://nodejs.org/download/release/v24.22.1/docs/api/cli.html#--cpu-prof) and [performance/GC observer](https://nodejs.org/download/release/v24.22.1/docs/api/perf_hooks.html). No process-wide NODE_OPTIONS change or arbitrary child-process instrumentation was introduced.


## Authored acceptance and remaining scope

The current Flowly criteria were read from the board on 30 November 2026, rather than inferred from a generic budget gate. REL-44 explicitly calls the four numbers provisional targets. Its measurement and stack-decision cases require actual results, a concrete recommendation and visible limits. REL-57 requires measured mode overhead without additional per-tool cloud calls or per-task polling. REL-60 requires a revision-bound platform report plus analysis/remediation of missed targets.

Accordingly, an honest, complete report may satisfy those four reporting cases while `all48BudgetChecksMet=false` remains the numeric outcome. This is not a threshold waiver or a new support claim. Unexecuted intended targets, missing macOS containment, production trust and release evidence remain visible. REL-59 and REL-60 retain unfinished card-level scope even when the reporting case passes.

The current Flowly workflow treats status lanes and verification as independent; it does not impose a universal all-targets-pass transition gate. We still write concrete evidence and implementation reports before eligible Done transitions because completed-card reports become immutable. Technical report review is distinct from product QA or release approval.

Read-only authored snapshot: `flowly-performance-authored-current.json`, SHA-256 `87301264b663cfa3ef38d9dcaf0f5a748487e489161806f67bd7e00eb94e1259`. The final reconciliation preserves all 84 authored scenarios and their original definitions; its classification and board readback are recorded separately.

## Earlier attempts and diagnosed corrections

### First final-matrix attempt — incomplete, retained

The first candidate.12 matrix used clean harness `fc797844148257ead12f288eae04ef30034838a7` and unchanged candidate source `1e5e61830f34f0109e0bc03bc6de6b9db542a2da`. It ran from 2026-11-30T05:31:04.913Z to 05:35:13.776Z, exited 1, and recorded 13 of 16 rows. Setup for GUI/Profile verified-cache returned `published:false` from `full.intelligence.refresh`; the assertion did not retain the response error code. The Profile mode switch occurs after refresh, so this failure is not evidence of a Profile-specific product defect. The final GUI/Profile cached row and both Lite-after baselines are absent.

| Variant | Launch | Managed RSS MB (decimal) | Idle CPU % of one core | Legacy fs.stat P95 ms | Local event P95 ms |
|---|---|---:|---:|---:|---:|
| lite-before | initial-install | 119.402 | 0.0000 | 13.882 | N/A |
| lite-before | verified-cache | 143.077 | 2.0483 | 17.034 | N/A |
| headless-normal | initial-install | 297.800 | 0.0000 | 15.001 | 0.0709 |
| headless-normal | verified-cache | 288.649 | 0.0000 | 12.191 | 0.0760 |
| headless-debug | initial-install | 316.060 | 0.2335 | 13.770 | 0.1573 |
| headless-debug | verified-cache | 282.366 | 2.3320 | 13.340 | 0.2048 |
| headless-profile | initial-install | 285.639 | 1.2782 | 14.908 | 0.1667 |
| headless-profile | verified-cache | 235.229 | 0.0000 | 15.570 | 0.1910 |
| gui-normal | initial-install | 334.795 | 3.8368 | 14.289 | 0.0697 |
| gui-normal | verified-cache | 261.607 | 0.0000 | 15.890 | 0.0839 |
| gui-debug | initial-install | 255.812 | 0.0000 | 13.026 | 0.1411 |
| gui-debug | verified-cache | 255.197 | 0.0000 | 20.684 | 0.1605 |
| gui-profile | initial-install | 253.784 | 0.0000 | 15.334 | 0.1636 |

This is not a complete paired-budget result. In particular, headless Normal initial already exceeded the 150 MB incremental target by observing +178,397,184 bytes against Lite-before initial, and several Full idle CPU readings exceeded 1%. The output's zero budget counts mean aggregation was never reached, not zero misses or 48 passing checks. Per-process identities were retained, but numeric counters were aggregated and cannot retrospectively attribute these allocations or CPU costs to CLI, Core, or Full host.

All 14 CLI runners exited through graceful shutdown and all 12 Full store owners released. The 13 measured identity sets had zero remaining/unknown observations; the loopback Worker tree had nine validated held handles closed and no late unknown identities. The failed fourteenth setup had no saved descendant measurement set, so its full descendant closure is not retroactively asserted. The fixture was retained intentionally on failure; the old overall `cleanup.confirmed:false` also includes measurement failure. Original evidence is immutable: `performance-final.json` SHA-256 08c125108cc999e7f79084217caa8427c756746861e268cbe6a2b6cac6a46891; `performance-final.log` SHA-256 fcf79d62cffab06b907f094ba0fe8e3120cbc9102bac97b509c3fcd0d2e58f84; `performance-final-evidence.json` contains provenance and these limitations.

Read-only postmortem copied the closed GUI/Profile session database before SELECT. Original SHA-256 remained `e47578aec12bec87f038b195c68fc823f0438ca25abd7e9cf2df3fc9210f338b` and WAL size was zero. Generation 2 / complete coverage and a ready Git binding prove the second file-index publication occurred; this narrows the failure to the graph/post-publication stage but does not recover its error code. Evidence: `.workspace/p0-verification/refresh-retained-8mlmsZ/report.json`. The Worker does not durably store the original response payload, so authentication databases were not searched for it.


### Focused process attribution — diagnostic only

A separate four-row candidate.12 diagnostic completed at 2026-11-30T05:51:35.848Z with 20 observed stages and unchanged source/artifacts. It added process snapshots at readiness, after refresh, and after the 80 tool requests; these observers change timing. It has no Lite baseline and is not budget acceptance.

| Variant | Launch | CLI RSS at readiness MB | CLI RSS at idle end MB | Tree idle max MB | Idle CPU % |
|---|---|---:|---:|---:|---:|
| headless-normal | initial-install | 133.018 | 65.733 | 218.915 | 0.0000 |
| headless-normal | verified-cache | 107.434 | 66.183 | 220.283 | 0.0000 |
| gui-profile | initial-install | 124.391 | 66.286 | 244.634 | 0.2257 |
| gui-profile | verified-cache | 119.566 | 67.580 | 243.327 | 0.0000 |

All four file/graph refreshes published; the original graph failure was not reproduced or retrospectively explained. The observed CLI high-water and its later reclamation support bounding preparation lifetime; they do not establish allocation ownership by heap profile or prove the later fix meets budgets. Full-host idle RSS was about 67–69 MB. The only nonzero idle CPU observation was 15.625 CPU-ms in Core during the GUI initial row; CLI, host and GUI counters were unchanged in that window. Sampled free system memory ranged 0.859–1.606 GB, with external user workloads uncontrolled.

All four CLIs exited 0, four SQLite owners released, pre-stop identity captures 5/5/6/6 each had zero remaining/unknown identities, and nine Worker handles had confirmed exits and were closed. The diagnostic fixture was removed. Evidence: `performance-stage-diagnostic.json` SHA-256 77237e6d6c3a33d1867739cb18404189f45a8d1b7b0fec7cb251b3e73fe6adde; `performance-stage-diagnostic-evidence.json` SHA-256 20056221ea27608d02965d4e797da154c56febbd952fb069c1e3af6f5dc5df4c; `performance-stage-diagnostic.log` SHA-256 3de120f788c79c316cff1f96a3775611dec248be1939d76950e0069fcfabb652; derived `performance-stage-diagnostic-summary.json` SHA-256 031fad33e5300ade0c95e8bc1b65ceb6ae587aad07543c153f627080767beafd.


### Preparation lifetime and parser shutdown correction

The first 16-row attempt and the four-row diagnostic motivated a bounded preparer lifetime: the fixed first-party CLI helper performs the unchanged signature, target, archive and complete extracted-cache verification, sends a bounded typed result over private inherited IPC, and exits. The long-lived launcher proceeds only after a valid reply and actual aggregate child close with status 0. Configured proxy/CA settings are explicitly forwarded; parent identity, Relay credentials, arbitrary NODE_OPTIONS/preloads and parent IPC configuration are not forwarded. GUI authorization still precedes preparation, and cancellation after canonical cache resolution cannot activate Full. Transport-setting tests check forwarding/local installation, not an actual enterprise proxy or remote TLS endpoint.

Parser termination now returns one shared promise. Timeout/abort and the build's finally path await the same actual native Worker termination before callers settle and the Core reservation can release. This fixes a deterministic lifetime race; it does not retrospectively establish the cause of the missing graph response in the first performance attempt.

The initial affected verification ran 21 passing cases before the cancellation case failed. Source review identified a parent-side IPC disconnect path that can suppress Node 24.22.1 aggregate-close accounting; the initial attempt did not separately record that helper's OS exit. The targeted follow-up verified the corrected path. The final virtual-clock case in the initial attempt could not finish. The five-minute watchdog stopped three owned processes through validated held handles, observed each exit and closed the handles; unknown and late-unknown counts were zero. The failed attempt remains failed with incomplete aggregate counts. See Node's [pinned IPC implementation](https://raw.githubusercontent.com/nodejs/node/v24.22.1/lib/internal/child_process.js): the IPC EOF path accounts for close, while explicit parent disconnect closes the channel without the same counter increment.

The correction keeps IPC open after the owned-process kill, arms the bounded stop deadline before a possible synchronous error, and prevents repeated kill reentry. If shutdown remains unconfirmed after five seconds, activation still fails closed. Fixtures distinguish OS exit, IPC disconnect and aggregate close, and retain a real watchdog when only the product deadline clock is simulated.

Affected follow-up at 2026-11-30T06:09:24.827Z–06:09:29.849Z passed 15/15 cases (TAP duration 4,008.4913 ms; no failures, cancellations or skips) with unchanged input hashes: six preparation, two authority, five graph and two actual Worker termination cases. Fourteen owned preparers had actual OS exit and IPC disconnect observed; thirteen also emitted aggregate close. The intentionally parent-disconnected helper exited 1 and closed IPC without aggregate close, exactly the separately tested protocol. All six preparation fixtures were removed. Both Worker cases observed one actual exit, one termination call, the same host PID, queued-writer resumption and normal host exit 0; the abort case shared one Worker across two callers.

The combined gate carries only the 17 unaffected named distribution/fault passes from the first attempt and the 15 follow-up passes: 32 distinct satisfied cases, not a claim that the failed batch passed. Its producer verifies the two changed inputs and all preserved current file hashes.

| Evidence | SHA-256 |
|---|---|
| performance-fixes-verification.json | e37e6d48eb78ec50900ba97e4b46fc93eb9bf3b9ec603086fbc64ac3b17de215 |
| performance-fixes-verification.log | ff47608f3559b319d6c2af3b7bd3477bf948e9f1d588424d98d5408061f7cd4b |
| performance-fixes-followup-verification.json | dad1fd1b6c86acf873db8a17d7c5a8e7301c41cd7289e1aac0b60e85980405eb |
| performance-fixes-followup-verification.log | f41c2b7e817807953eaf5593e30c8db4f3315ad7cfcb9a56a6e565a18afc4b7a |
