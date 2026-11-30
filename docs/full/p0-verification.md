# Full P0 verification — 30 November 2026

## Decision and scope

**Windows x64 candidate.14 is ready for a scoped local demo. The complete cross-platform P0 scope is not yet finished.** Current installed export/delete, native GUI clearing/reopen, package/signature/cache and recovery evidence is recorded first. The current 16-row performance measurement completed with **45/48 provisional targets met, three idle-CPU misses and zero unknowns**. Original thresholds are unchanged; the three misses remain explicit. Linux x64 has actual native-provider proof; remaining packaged/native target gates stay explicit.

The authored REL-42 / REL-43–60 baseline remains unchanged, excluding P1 REL-58. Evidence paths below are relative to .workspace/p0-verification/ in the REL-60 worktree. Failed attempts are retained. No push, merge, publication or deployment was performed.

## Current candidate.14 — completed session lifecycle

The current runtime source is **9a1c9a57e46590f03547028c7acd08a6192a8e7c**. It adds
the missing REL-48 description §7 adapter: authenticated, confirmed retained-session
export and explicit logical deletion. It also closes the resulting GUI data-lifetime
gap and the shared renderer's physical single-flight refresh race. All known scoped
implementation and independent static review completed before the batch below.

| Mode | Candidate directory | Archive bytes | SHA-256 |
| --- | --- | ---: | --- |
| headless | 1.0.0-candidate.14.headless-win32-x64 | 24,314,368 | 267331b2036a154b0aa28f43211fa43565c82d4bdaa83c77cdd6c5603f8ec032 |
| gui | 1.0.0-candidate.14.gui-win32-x64 | 24,700,928 | e976b633565dc7b667c86e22fb081865176cbf6eb9048734bbc929184c846501 |

Both modes bind runtime/contracts fingerprint 9007e559a2298038c724965dca466938b03462a7d859ae4b38d426da43297b50,
Core 1.9.0, SQLite schema 3, Node 24.22.1 and exact TypeScript 5.9.3. Both advertise
the optional `full.sessions.lifecycle` capability. The original mandatory session
operation set and old signed-artifact negotiation remain compatible.

The newly built native GUI is **385,536 bytes**, SHA-256
e41410a477710f5583e3f2d16645c065524bac2bc489abc5aebf7d15a222aa31. Its build ran on the clean current source and all recorded
source hashes stayed unchanged. This is fresh build provenance; the older
candidate.13 binary and executions below are retained as history.

### Current actual verification

| Evidence | Actual result | Scope |
| --- | --- | --- |
| lifecycle-verification.json | **87/87** tests; zero fail/cancelled/skipped/todo; 37 syntax checks passed; actual test child close 0 | Fourteen affected contract/store/host/Core/distribution/diagnostic/GUI-model test files, clean current source |
| gui14-build-evidence.json | Nine build/syntax steps, all actual child closes 0 | Frontend build, native release build, script/driver syntax; no UI acceptance inferred from build alone |
| gui14-native-evidence.json and native-state-candidate14.json | IPC/UIA passed; four dashboard names/patterns; **55 HWND observations / 59 checks**, all true; normal GUI close 0 | Actual current native binary/authenticated IPC with deterministic synthetic provider states; includes ten deletion/stale-response/saved-ID checks |
| candidate14-package-evidence.json | Six pack/install/Lite/sign steps, all actual closes 0; source, GUI and implementation proof unchanged | Headless/GUI archive closure, verified installation, offline signing/cache and Lite boundary |
| candidate14-installed-mcp-evidence.json | Actual child close 0; **21 scenario messages**; 50,808.8172 ms; source/archive unchanged | Fresh installed CLI/Core/Full/native helpers through authenticated local Worker and MCP, including export/delete and restart durability |
| gui-candidate14-recheck-r1-evidence.json | **11 HWND phases / 11 wrapper checks / 17 fixture checks**, all passed; normal cleanup | Actual installed session selection/shared-workspace/output/export/delete and same-Core/host reopen |
| performance-r3.json and performance-r3-evidence.json | 16 rows complete; 45/48 targets met, three CPU misses, zero unknown; all 12 incremental-RSS, legacy-tool-delta and event-P95 checks met; measurement and cleanup complete | Current paired managed-process-tree matrix; original thresholds and denominator unchanged |

The source batch ran **2026-11-30T07:33:02.623Z–2026-11-30T07:33:31.533Z**, with
25,576.398 ms TAP duration. Its raw input hashes,
clean HEAD, historical proof digests and actual child closure matched before/after.
The installed MCP journey ran **2026-11-30T07:35:30.008Z–2026-11-30T07:36:20.821Z**.
The installed GUI wrapper closed at **2026-11-30T07:36:31.914Z**.
These are separate executions and scenario/observation counts, not a combined
number of `node:test` cases.

### Export and logical deletion outcomes

`full.session.export` requires authenticated read scope and explicit confirmation.
The contract/host/store cases verified all retained rows beyond the small snapshot
projection, deterministic order, up to 64 records per page, full UTF-8 JSON responses
within 49,152 bytes, scope/epoch/content-bound cursor checks and stale cursor rejection.
Snapshot and export use the same narrow public projection. Private root references,
launch/recovery data, raw output, file contents, internal deduplication/bindings and
context deliveries are excluded. Retained/pruned history and omissions are explicit.
The byte limit is exact; no exact-token-budget claim is made.

`full.session.delete` requires read/write scope, explicit confirmation and the
current positive revision. It accepts completed/cancelled sessions only after jobs
settle and claims release. Core refuses in-flight operations, starting/live/held jobs
and quarantined admission; a session-local delete fence leaves other sessions usable.
The host refuses active intelligence work, closes the scoped idle cache, then
rechecks all guards inside the final transaction. An abort before commit leaves
the session intact. Only COMMIT produces the logical-delete ACK. Unknown settlement
fails closed and a later retry cannot manufacture an earlier successful ACK.

Actual forked-host/Core/SQLite cases exercised file-edit contention, same-turn
session fencing and a genuinely retained admission claim. The installed MCP journey
also exercised missing confirmation, foreign account, read-only deletion, active state,
stale CAS/cursor and current root authority. It exported **four pages**, deleted the
session, rejected subsequent detail/export/diagnostic/job-output access and confirmed
that actual CLI restart did not restore it. Workspace files, successors and unrelated
sessions remain; this is not file deletion or forensic WAL/free-page/backup erasure.

### Actual GUI deletion and reopen

The installed GUI run first resumed the exact intended ID among duplicate titles,
kept unassigned activity separate and explicitly saved a shared Git binding. A real
native job produced retained `GUI_DELETE_OUTPUT`; phase 8 observed it in the actual
window. Confirmed export produced **four pages**, maximum **2,238 UTF-8 JSON bytes**
in this fixture, and omitted the output marker and private workspace root.

After the public logical-delete ACK, phase 9 observed two remaining rows, selected
index **-1**, the empty-detail prompt and no deleted ID/output. The saved selection
was empty. Phase 10 closed the companion normally; phase 11 reopened a new GUI
process on the same authenticated Core PID/birth, Full host PID/birth, host epoch and
connection. Selection remained **-1** and old output did not return. The original
workspace file and both unrelated duplicate sessions were unchanged. The fixture
used a path containing Thai text, then closed its owned processes/store owner and
removed its temporary data.

The native synthetic-state run separately exercised delayed snapshot/output delivery,
a deletion invalidation during each pending request, saved-ID clearing, form dismissal
and valid off-page selection. Shared-model regressions used a genuinely single-permit
fake transport: one event drained the old request and scheduled exactly one current
snapshot without overlap. Neither synthetic states nor model tests are relabelled
as actual installed Core fault injection. Fresh UIA checked four stock-control names
and patterns; historical GUI.11 remains the source of the broader manual
visual/keyboard/active-job window-lifecycle observations. Screen-reader speech is
still unverified.

### Current package and proof identities

Lite contains **61 files**, **167,140 compressed bytes**
and **636,531 unpacked bytes**, including all four preparation modules.
It contains no private Full runtime, GUI or native binary. The offline signer used
a disposable local Ed25519 key, verified the real installed artifact and reused
the verified cache with zero offline source calls. Private key and verification
cache cleanup succeeded. Native signing and production trust remain unverified.

| File | SHA-256 |
| --- | --- |
| lifecycle-verification.json | 3d2f60d8e7703a0800234bd06badf9d3a3e7c82c1946a40b0cc8cf68f60cad70 |
| lifecycle-verification.log | 30a64227a032bab2851f99e6066e66784b87a842e8b5a0b2b07a6e5810ebbfc0 |
| candidate14-package-evidence.json | c0f8579ec30ad12c520ec62b9507c15bde7fb91188db834b937c5389f7e54eb3 |
| candidate14-offline-signer-evidence.json | c5405992e4a8bcb943bc23a2ff20245c75eb22a9b81a55a0421ac92b686e8dec |
| candidate14-installed-mcp-evidence.json | 436e44985dfaea05476fdfc7c722e9383ca6e83df515ef36ecd45684db217a38 |
| candidate14-installed-mcp.log | 42af52414c1703e9d1e80d5d9923792322ab37c4a4434e4bd882dd5eec9a2188 |
| gui14-build-evidence.json | a4bd294ff477dcef9ce2d027b8ae41a12a37fe823c4ee0bff27548d424a1350e |
| gui14-native-evidence.json | 0f06b94cb0392972c83bed76de6d79ce911c9c9d1e9cff5e99a69279c7c7f2ce |
| native-state-candidate14.json | f3437dd60646016c788c0e15d3bc9f439ea4d3222e6fcc24a371eb40727dbe08 |
| gui-candidate14-recheck-r1-evidence.json | c72ae37cd8d90e997651f20632586465443a90a13c42e40bc341f1fc3f54c228 |
| gui-candidate14-recheck-r1-demo.json | 3469027c6141cf71e252d13a314d13be568d27adb923cde55f8dbad291b5ec3e |
| gui-candidate14-final-overlay.json | 0eaded267df89e42c1d8326dea0dca0a2ffb1cd2ebec96bcab4ffcae1589d6bd |
| performance-r3.json | daa484d5cfa41403f10c5ed66a5417bf7b40706ba1d7b433e862fb2bf2daaed4 |
| performance-r3-evidence.json | 1eae43152876ab03b8869d5cbfcc60688d27c05cd3788382204bdcc3925e4478 |
| performance-r3.log | 514b39c4235c2cc824c55084e53b6ea70333a25559cd43f0a897b295ef0a4dee |

### Current R3 resource result and remaining findings

Candidate.14 R3 ran **2026-11-30T07:37:59.420Z–2026-11-30T07:43:38.354Z**,
after all other owned QA stopped. All 16 rows and 48 checks completed:
**45 met, three missed, zero unknown**. Each of the 12 incremental idle-RSS,
legacy-tool P95-delta and event-processing checks met its original target.
Maximum incremental RSS was **116,424,704 B**; maximum absolute Full tree RSS
was **258,551,808 B**. Maximum added legacy-tool P95 was **4.7837 ms**
and maximum local event P95 was **0.1735 ms**.

| Missed CPU check | Observed percent of one logical core | Original target |
| --- | ---: | --- |
| Headless Normal / initial install | 3.2517942203847814% | Strictly below 1% |
| Headless Normal / verified cache | 1.3272736695244152% | Strictly below 1% |
| GUI Profile / verified cache | 2.5082638446350067% | Strictly below 1% |

Recorded counter windows for these rows were 7,207.5594, 7,063.35115 and
6,852.3493 ms respectively; the procedure requested 5,000 ms of idle time,
and OS counter collection has its own duration. The saved process ancestry
reproduced total CPU of 234.375, 93.75 and 171.875 ms. The first row included
CLI/Core/Full CPU, the second Core/Full, and the third Core/Full/GUI. The raw
counter evidence identifies owners, not executing functions. Falling Full-host
RSS during these windows is a correlation and does not prove GC caused a miss.
The older candidate.13 CPU/GC diagnostic remains separately qualified history.

All 16 CLIs closed with exit 0; all 12 Full store owners released. Every captured
identity was observed stopped with zero remaining/unknown identities. Worker
held-handle teardown succeeded and the fixture was removed. The source/artifacts
and historical R2/diagnostic proofs stayed unchanged. No extra observer,
profiler or repeat-to-pass run was added. External user workload was not controlled.

The metadata-only raw-counter analysis is `performance-r3-analysis.json`,
SHA-256 8bc05fb5af14676fe47f418f19a329fda4faee12cc7da5ad4713240cb35b4680. Its exact matrix, process deltas,
baseline ranges and limits are in [Performance verification](performance-verification.md).
These observations satisfy the authored measurement/reporting requirement; they
do not turn the three missed numeric targets into passes, revise thresholds or
complete unimplemented platform scope.

The authored 17-card/84-case scope is unchanged. The new lifecycle evidence resolves
the REL-48 description §7 gap before eligibility is restored. REL-43–57 have the
completed in-scope evidence for technical review; REL-59/60 retain the Linux packaged
artifact, intended OS/architecture execution and missing macOS provider gates.
Board state is established only by the separately recorded application/readback;
an evidence table is not a claim that a transition already happened.

## Historical source and candidates through candidate.13

| Item | Exact commit |
| --- | --- |
| Runtime/recovery/non-code integration | 049498c678b1c28e1a20fa92813befce2441eee3 |
| Companion reopening on the same Core | 7b73f9d6c4c1995077270fcda22b5a35cd616ea1 |
| Performance identity and teardown | 56fc255aa3547cb21eff40e02b598fa6dde6179e |
| Native accessible labels and real fault cases | 471a22d0b5b86d6df16d172d7d49fd4e07cc6271 |
| Linux containment, transport and native demo fixes | e4ce780293f4a4a1e42698fa9cd3be77df63a6e9 |
| Windows fault injection through an owned handle | b94ea8e11e31b1be5d7301f0f6b19f49c93507a9 |
| Candidate.12 source; isolated compiler staging | 1e5e61830f34f0109e0bc03bc6de6b9db542a2da |
| Held-handle benchmark fixture teardown | fc797844148257ead12f288eae04ef30034838a7 |
| Candidate.13; bounded preparation and awaited parser termination | 7df3a58f6e487199ff41c2104b5266013dcd54fa |

| Mode | Candidate directory | Archive bytes | SHA-256 |
| --- | --- | ---: | --- |
| headless | 1.0.0-candidate.13.headless-win32-x64 | 24,296,448 | f2ee38f487e73e3f3932487a9ebfec2f564dcab752968342805a4460838c8e5f |
| gui | 1.0.0-candidate.13.gui-win32-x64 | 24,680,448 | 19053c5693f3857dfc4caa3ec63319a0acb93ea50ca90c786788b1f5e9ed1d42 |

Both artifacts use runtime/contracts fingerprint 67a6efac8c0e735f5bcba63db4cddb99eaccf522a6585c56cf173c5321282a11. Source commit: 7df3a58f6e487199ff41c2104b5266013dcd54fa.

Windows verification uses Node 24.22.1, Rust 1.99.1, SQLite schema 3 and Core package version 1.9.0 from the local source commits identified here. Version equality alone does not prove another installed build contains these integrations; release promotion must preserve the tested Core/artifact pairing. Candidate.13 binds a clean source commit and identical tracked runtime/contracts fingerprint across its two modes.

GUI build provenance separately checks six recorded frontend/native inputs and the actual executable. Its 382,976-byte SHA-256 is 66d9c24269ebdfb0f2ecb86aa13497ea34b6548f752b2b02a01414018b26ff0d. The build originally ran on a dirty reviewed tree; its recorded raw input hashes match the later clean commits. A binary digest alone is not source provenance.

Historical headless.9 and GUI.11 preserve their original functional evidence. Both archives contain an undeclared compiler PDB and do not satisfy the newly enforced strict native archive closure. They are not the current demo packages. Their historical runtime fingerprint was c8c6529bee4b9d8afda4f31f153ecf45d7b0bb55906dc0a9214af0589379f118.

## Historical verification ledger through candidate.13

| Evidence | Actual result | Scope |
| --- | --- | --- |
| performance-fixes-combined-verification.json | 32 distinct satisfied cases: 17 retained named passes + 15/15 targeted follow-up | First cancellation failure and watchdog interruption remain preserved |
| candidate13-package-evidence.json | Six steps exit 0; source, GUI and verified input hashes unchanged | Fresh candidate.13, installed closure, Lite and offline signature/cache |
| candidate13-installed-mcp-evidence.json | Exit 0; 19 scenario PASS messages; 46,198.5856 ms; source/archive unchanged | Historical candidate.13 through real local authenticated MCP |
| gui-candidate13-recheck-r1-evidence.json | Pass: six actual native-control phases, nine fixture flags and eight wrapper checks; normal cleanup | New preparer plus current installed selection/shared flow; same GUI binary |
| windows-final12-evidence.json | Initial Full: 192 pass, 2 fail, 13 Linux-specific skips / 207; Core Unicode: 13 pass, 4 fail / 17 | Initial failures preserved, then resolved by affected follow-ups |
| windows-affected-final12r2-evidence.json | 21 native/terminal cases passed; one Desktop case still failed | PowerShell, streaming UTF-8, terminal/native lifecycle |
| windows-desktop-final12r7-evidence.json | 1/1 pass, child exit 0; 3,136.2244 ms TAP | Actual Core and Full owned-window Unicode/newline/selection/idempotency |
| linux-native-verification-summary.json | 17 distinct cases satisfied as 16 initial passes + 1 targeted follow-up | Actual Linux provider, Core/private IPC, contracts and store |
| linux-collector-followup-evidence.json | 1/1 pass, child exit 0; 281.438 ms TAP | PID/birth/executable identity with renamed thread comm |
| gui12-build-evidence.json | Seven steps exit 0, source stable | Syntax, frontend and native release build |
| gui12-native-evidence.json | IPC/UIA pass; initial state fixture failed | Actual accessible names/patterns, event refresh and normal close |
| gui12-native-state-r2-evidence.json | 41 actual HWND observations + normal exit + cleanup = 43 true flags | Real native controls/authenticated IPC, deterministic synthetic provider |
| package-native-scratch-followup.log and addendum | 8/8 tests pass, child exit 0; 1,875.003 ms | Pack/sign affected batch; original reporter-only wrapper failure preserved |
| candidate12-r2-package-evidence.json | Six steps passed, exit 0; source and GUI unchanged | Fresh artifacts, installed closure, Lite boundary, actual offline signer/cache |
| candidate12-installed-mcp-evidence.json | Exit 0; 37,136.2681 ms; 19 scenario PASS messages (18 line-start matches); source/archive unchanged | Actual installed Worker/MCP/CLI/Core/Full/native path |
| gui-live-candidate12-selection-report.json | Pass; 9/9 flags (4 functional + 5 teardown), four commands and six owned-HWND observation phases | Actual duplicate-task selection, explicit shared workspace, unassigned isolation |
| performance-r2.json and performance-r2-evidence.json | 16 rows complete; 42/48 targets met, six missed, zero unknown; full observed cleanup | Paired 16-row managed process-tree matrix |

The earlier 176/176 Full and 73/73 Core runs are documented in the historical section below. Independent runs are not added into a fictitious combined all-green batch. Each later follow-up targets affected source; raw before/after hashes, clean candidate commits and teardown observations remain separate.

The combined 32-case evidence verified recorded source content before it was committed as 7df3a58: 17 unchanged named passes from the interrupted first batch plus all 15 targeted follow-up passes. The package step checked those final raw source hashes against the clean candidate.13 commit. This is source-content provenance carried into the commit, not a claim that all 32 cases were rerun on that clean commit.

### Installed MCP evidence reconciliation

candidate12-installed-mcp-addendum.json preserves the original log/report and records two actual owned Windows host crashes through held process handles. OpenProcess, identity validation, termination and exit waiting use the same handle. The trusted durable native journal separately proves tree stop and claim release; host death alone is insufficient.

One QA-only orphan observer used PowerShell EncodedCommand and emitted module-initialization CLIXML without a final newline. The following successful contender message shares that XML line, so the wrapper recorded 18 line-start messages while the preserved log contains 19 scenario PASS messages. This is a reporting distinction, not a second run or a product Unicode failure. Cleanup confirms managed-runner exit 0, SQLite owner release, Worker exit and owned fixture removal; it is not an independent whole-machine descendant sweep, and the two held-handle fault receipts do not describe every historical cleanup mechanism.

### Candidate.13 installed MCP and GUI recheck

The fresh headless candidate completed the actual local Worker/MCP/CLI/Core/Full journey at 2026-11-30T06:13:09.541Z–06:13:56.371Z. The owned child closed with exit 0; all 19 scenario PASS messages and the matching artifact completion receipt were observed. Source and archive hashes were unchanged. The wrapper correctly includes the PASS following PowerShell's CLIXML closing tag, preserving candidate.12's separate count addendum.

Coverage includes exact authenticated authority and cross-account denial; isolated/shared/artifact workspaces; bounded reads and edits; index, graph, context and verification; desktop receipt semantics; simultaneous CLI contenders; real host crashes and native-job recovery without replay; drain and verified-cache restart with persisted SQLite state. The two actual host-crash receipts used held handles for PID 14456 / birth 2026-11-30T06:13:14.0316160Z and PID 19724 / birth 2026-11-30T06:13:31.6755279Z. Normal harness cleanup covers its CLI, store owner, Worker and fixture; this remains scoped cleanup evidence, not a whole-machine or lifetime descendant audit.

MCP evidence: `candidate13-installed-mcp-evidence.json`, SHA-256 `97c9af85bca841cdf360d8677387fc81f9228dbe92e54d45e2782a94fe467541`; log SHA-256 `8c38c7f835cade3ad257ce062dff9ef1f0115873d0e362ae33edf2d239a96e24`; duration 46,198.5856 ms.

The current GUI archive also completed a fresh signed-fixture install and selection/shared recheck at 06:13:09.736Z–06:13:24.748Z. Six native-control observation phases, four unique command receipts, nine fixture flags (four functional plus five teardown) and eight wrapper checks passed. These are overlapping assertions, not a sum of independent cases. The exact selected duplicate task received one Resume receipt; the alternate received zero. Unassigned Core terminal activity stayed unadopted, the explicit shared Git binding passed a real scoped read, and the Thai-path fixture was removed.

GUI PID 868 / birth 2026-11-30T06:13:14.3317339Z / Core parent 33236 was validated by its held process handle, exact image and owned HWND before input. There were no global keyboard actions, action retries or forced cleanup. The wrapper's actual child close was exit 0, all owner/process/fixture checks passed, and source/archive hashes stayed unchanged. The same GUI executable and six source inputs preserve the prior source-specific visual, keyboard and synthetic-state evidence; those older observations were not rerun or relabeled as candidate.13.

GUI evidence: `gui-candidate13-recheck-r1-evidence.json`, SHA-256 `ae299bf7fa913580af83072e9efc8442646e81194028e41ad808880a70acdb6f`; fixture report `gui-candidate13-recheck-r1-demo.json`, SHA-256 `b87d077f40aa2296f80146b2916c2ecea255198ee195877ef7d0c06ca40d8cc1`.

A later static review identified a latent failure-path issue in this ignored GUI QA wrapper: it assigns readiness data before validating every fixture path, so its failure cleanup should gate the abort receipt on fully validated readiness if reused. This run passed every readiness guard before any action and used normal cleanup; its immutable result is unaffected. This is not a product issue or a reason to rerun the completed demo.

## Windows Unicode and owned-input correction

The fixes cover the shared Core boundary. Desktop JSON uses explicit UTF-8 readers/writers. Terminal output uses streaming decoding so multibyte characters split across chunks stay intact. PowerShell startup uses an ASCII -Command with a base64 inner script block, preserving persistent scope, working directories, native-child stdin and exit semantics while avoiding the observed redirected EncodedCommand CLIXML behavior. Interactive raw input is unchanged; the fixture supplies its required blank line to submit multiline input. There is no output filtering or global code-page change.

UnicodeText treats CRLF as one newline while preserving lone CR/LF and surrogate pairs. Actual Core and Full tests read back Thai, emoji, quotes and the newline matrix. The Full test observes Ctrl+A selection before text-only input; retrying the same request does not append/replay text, and claims return to zero.

Earlier Desktop attempts remain retained. Findings included the WinForms publisher's null backup argument, CRLF duplication, old multiline Ctrl+A compatibility, and foreign-window/focus preconditions. Fixture input is guarded by fresh physical-point hit testing to the exact owned PID/HWND and clear modifiers. Passing R7 already had the owned foreground window; it did not exercise the newly added one-shot ordinary window-raise fallback. All owned fixture/window/worker processes closed.

## Linux native provider and process collector

Actual Linux x64 verification ran non-root with kernel 6.18.57, UID/GID 1000, CapEff 0, NoNewPrivs 1, Seccomp 2, GCC 14.2.0 and Node 24.22.3. No host namespace setting, mount or privilege escalation was changed.

The provider uses an owned user/PID/private mount namespace, private procfs, a separate trusted PID 1 and pidfds. Payload code is never PID 1. Its regular owner-only durable guard binds boot, namespace and exact process start identity. State is synced before launch. Recovery uses an already opened kernel process object and proves the namespace tree stopped before claims release; it never signals a rediscovered numeric PID. Actual double-fork/setsid descendants, host/helper loss, recovery and output backpressure were exercised.

A tree can be confirmed stopped while its semantic outcome remains outcome-unknown. Trusted stopConfirmed allows durable claim release without inventing an exit code, verification PASS or automatic replay. Public caller events cannot forge that proof.

The initial 17-case run at 04:13:15–04:13:27 UTC passed 16 and failed one backpressure fixture on a missing semicolon. It observed 78 owned tasks and no survivors. After correcting that fixture, the single affected case passed at 04:24:31–04:24:34 UTC, with 11 owned tasks and no survivors. Both source snapshots remained stable. This is 17 distinct satisfied cases, not a second all-17 run.

- linux-native-final-2026-11-30T04-13-15.265Z.json/.log
- linux-native-backpressure-followup-2026-11-30T04-24-31.473Z.json/.log
- linux-native-verification-summary.json

The separate collector initially assumed /proc/PID/stat comm was an executable name. Node 24 reported MainThread while /proc/PID/exe identified node. Bounded readlink now retains only the executable basename; failure preserves numeric identity with unknown image name. The regression deliberately renames only its owned child's comm. Follow-up passed at 04:47:32–04:47:33 UTC, with all children closed and original source/evidence hashes preserved. The first report's ownedChildClosed:false was incorrectly tied to test failure; its diagnosis records no observed remaining process-group member. It is neither proof of an orphan nor a passing initial case.

Linux provider proof on this host does not establish a release archive, another libc, arm64, GUI or desktop automation.

## Candidate.12 native GUI evidence

The frozen executable passed authenticated IPC/UIA checks. The initial state fixture expected a nine-character suffix although the contract uses eight; actual task IDs were distinct and selection remained empty. Only the fixture expectation changed. R2 at 04:52:03–04:52:27 UTC passed 41 observed states plus normal exit and cleanup.

Coverage includes duplicate IDs/unassigned/no-auto-selection, lifecycle truth, delayed selection/output/cancel responses, stale/history gaps, offline/read-only/denied authority, failed saves preserving input and bounded redacted output. Output is limited to 23,000 UTF-16 units with intact surrogate pairs and a pruning footer. Scope/authority changes clear private metadata and cached output; late operation notices cannot overwrite the new selection.

These observations use actual HWND controls and authenticated presentation IPC with a deterministic synthetic provider. They are not 41 independent Core fault injections or a manual screen-reader session.

The installed candidate.12 selection scenario ran at 05:13:13–05:19:46 UTC on clean Core 1e5e618. Two same-title/project tasks produced an explicit choose-session result, two distinguishable visible ID hints and no automatic selection. An observer selected the exact expected full ID and clicked Resume through the owned native controls. Durable receipts showed exactly one Resume for that task and zero for the other; the unassigned Core terminal was not adopted.

A separate task was created in the GUI with an explicit Git/shared binding under a Thai U+0E17 path. The binding became ready and a real scoped Core read passed; the duplicate tasks stayed unchanged. Four harness commands succeeded. The report records four functional plus five teardown flags, all true; six actual owned-HWND observation phases are retained. CLI shutdown, sole store-owner release, GUI/host/Worker stop and fixture removal were confirmed. Source and archive remained unchanged.

An intermittent Relay transport error had unknown action delivery. Before retry, the observer confirmed zero durable Resume receipts, no matching pending driver/session, no observation file and unchanged exact owned process/UI state. The subsequent single bounded action produced exactly one receipt. This is documented in gui-candidate12-resume-probe.json and gui-final-overlay.json. This run used actual owned controls and authenticated Core, not a new manual keyboard/visual session or a rerun of the historical 25-phase lifecycle journey.

The historical GUI.11 lifecycle/visual/keyboard proof below remains source-specific. UI Automation Name, role, focusability and stock Value/Text patterns have actual evidence; Narrator/NVDA speech was not tested.

## Packaging correction and actual signing

The first candidate.12 pack failed before creating an artifact because Windows rustc placed an undeclared PDB inside archive staging. The separately inspected historical candidate.9 and candidate.11 archives each contain a 1,429,504-byte PDB; that size was not retained from the failed candidate.12 stage. The strict validator correctly rejected it. Helpers now compile in an owned external temporary directory; only the header-validated declared executable enters the archive, and compiler sideproducts are removed in finally. Unknown native records and extra executables remain rejected.

Actual encodeArchive/readArchive regressions cover Windows headless and GUI. All eight pack/sign tests passed once. The outer wrapper expected TAP while Node emitted spec format, so its exit 1 and null counters remain unchanged. A separate addendum parses the preserved 8/8 case names/counters; no test rerun was needed for that reporting defect.

Candidate.12 R2 ran at 05:10:34–05:10:48 UTC with all six steps exiting 0: offline headless pack, GUI pack, installed closure for both, Lite dry-run and actual offline signer. Source and GUI hashes stayed unchanged.

Lite contains 58 files, 162,296 compressed bytes and 619,086 unpacked bytes. The new Windows transport module and native-job contract are present; Full runtime, GUI, native binaries and private dependencies are absent. This was npm pack --dry-run, not publication.

Offline signing used a disposable Ed25519 fixture key and the actual signer CLI. Fresh verified install succeeded; cache reuse made zero provider calls. The private key and verification cache were removed, with no cleanup errors. Public signed fixture output is retained. Production trust and native signing/notarization are not established.

### Candidate.13 package and signing follow-up

The clean candidate source is `7df3a58f6e487199ff41c2104b5266013dcd54fa`. Packaging ran 2026-11-30T06:12:24.074Z–06:12:43.630Z: six actual child processes closed with exit 0. It reused the exact six verified GUI inputs and executable, checked all combined-verification inputs against current bytes, and produced new immutable headless and GUI archives. Source, GUI and implementation evidence remained unchanged. It did not rebuild the GUI or treat old candidate.12 archive identities as current.

Lite now contains **61 files**, **165,894 compressed bytes** and **631,600 unpacked bytes**. The launcher and three preparation modules are present; private Full runtime, GUI and native artifacts remain absent. The npm operation is a dry-run package inspection.

The actual offline signer CLI verified a disposable Ed25519 signature and installed the fresh candidate; offline reuse made zero source calls. The temporary private key and verification cache were removed. Native platform signing and production trust remain unverified. Package evidence SHA-256: `45ce9db839d12dca31a5c48f4f84d0445cc9451c498d3e560e9f42f10594d92c`; signer evidence SHA-256: `7fa21a074ded64561f61934ca62e9f59603ebc1a68ee3516fb58d2b90435c4d5`; combined affected-verification SHA-256: `74383c869b199e14020e681cf86186b119ed0afa2c3ed46265759183cec5ca49`.

| Candidate.13 artifact | Unsigned manifest SHA-256 | Native helper SHA-256 |
|---|---|---|
| headless | 56f11d1753e144ae5256e1abc0c1623c7323e3d0cac96eb72714f607ba542449 | 5340df9cd0403e3fc562284180e46faa6f3166d9f9e9c9b929d1df98e34ff496 |
| gui | 813765394d1c3e033dc540de5e2dbeb9d7bd817f534938a2ffa119b3527c2bcf | 8006938c69a661567242eb2e4bfca49ab83b226d4028f870ff509b49b055ebc6 |

The two native helpers were compiled independently; differing hashes do not imply identical outputs. The GUI executable remains the separately source-verified binary above.

## Performance fixture identity and teardown

The first, incomplete matrix used QA-only harness commit fc797844148257ead12f288eae04ef30034838a7 over immutable candidate.12 source 1e5e618. At that historical boundary, Git confirmed only performance.mjs, performance-teardown.mjs and its test changed; Core, runtime, GUI inputs and both candidate.12 archives were unchanged. The later candidate.13 measurement is tied to 7df3a58 and its own input/artifact hashes.

The helper binds a same-CIM-row ancestry/creation observation to held process handles, checks the original root and parent-before-child chronology, validates all acquired targets before termination, waits through the same handles under a shared deadline and closes them in finally. Unknown identities or late descendants prevent a cleanup PASS and retain the fixture. This is captured-identity observation, not kernel lifetime containment. The original Node ChildProcess can itself pin the root handle; no actual root PID-recycling incident is claimed.

performance-teardown-verification.json/.log records two actual passing tests on Node 24.22.1, zero skips/failures and exit 0, with 8,127.7608 ms TAP duration. Invalid ownership is rejected before effects. A deliberately wrong birth leaves an owned parent/leaf alive and pingable; the valid held-handle stop then confirms both exits and all handle closures. Source, original evidence and candidate hashes remain unchanged. Normal measured CLI shutdown still follows the existing graceful IPC drain and store-owner checks.

## Historical candidate.13 paired performance matrix

The unchanged candidate.13 completed all 16 planned rows and all 48 target checks: **42 met, six missed, none unknown**. Incremental managed-tree idle RSS met the 150 MB provisional target on all 12 Full rows (maximum 123,596,800 B); local event P95 met 1 ms on all 12 (maximum 0.1822 ms). Four CPU observations exceeded 1% of one logical core and two legacy-tool P95 deltas exceeded 5 ms (+5.0236 and +7.9251 ms).

All 16 CLIs exited normally, all 12 Full store owners released, all captured identities were observed stopped, the Worker held handles closed and the fixture was removed. The original six misses are preserved. [Performance verification](performance-verification.md) contains the full matrix findings, per-process deltas, bounded diagnostic, confirmed fixes, failed attempts and remediation rationale. Report completion is assessed separately from attaining every provisional target.

Acceptance: incremental resident memory <=150,000,000 bytes versus paired Lite; idle managed-tree CPU <1% of one logical core; added legacy fs.stat P95 <=5 ms; event-processing P95 <1 ms. Unknown metrics do not pass.

The planned 16 rows compare Lite before/after and Full headless/GUI in Normal, Debug and Profile, initial artifact installation and verified cache. Each route has 40 requests and a requested five-second idle interval. Exact GUI PID/birth must survive readiness and both idle boundaries. Teardown requires runner exit 0, store-owner release and no observed owned process identity remaining.

Measurement limits:

- Managed CLI/Core/Full/GUI descendants are included. The loopback Worker and collector are outside that tree.
- The fixture has 64 source files. OS caches are not flushed; initial/cache concerns the artifact cache.
- Summed working sets can double-count shared pages; private memory is separate. Snapshot RSS is not a lifetime peak.
- Identity changes make CPU unknown; short-lived processes can fall between snapshots.
- Usage persistence is disabled equally for Lite and Full. Unrelated user workloads were not stopped; external load is uncontrolled.
- Local loopback results do not establish WAN latency, production billing or universal hardware guarantees.

## Flowly reconciliation

**Applied and read back: REL-43–57 are Done (15 cards); REL-59/60 remain open.** All 84 original authored scenarios are preserved: 82 pass and two REL-59 target-execution scenarios remain blocked. The three current idle-CPU target misses and the six historical R2 misses remain explicit; reporting-case acceptance does not turn them into numeric passes.

The applied sequence recorded 84 testcase outcomes, 17 implementation reports, eight existing checklist changes and 17 aggregate test states, followed by 15 actual root technical reviews and 15 Done transitions. Report contents were compared field-by-field with the reviewed payload before closure. REL-43–57 and REL-59 have implementation report revision 2; REL-60 has revision 6. No authored requirement, case definition or checklist text was rewritten.

The final readback made 34 actual task/case queries and found zero differences, with actual process exit 0 at 2026-11-30T08:08:13.397Z (15:08:13 Asia/Bangkok). REL-59 remains ready-for-review with testsPassed=false and reviewApproved=false; REL-60 remains in-progress with its six authored reporting/scenario cases passed but reviewApproved=false. Its Linux packaged-artifact, intended OS/architecture and missing macOS provider implementation gates still prevent completion. Parent REL-42 and P1 REL-58 were not included in any closure operation.

These are scoped implementation reviews. Product QA, native signing/notarization, production trust/distribution and release authorization are not created by the board transitions. Historical failures, unavailable runners and all source-specific limitations remain attached.

### Applied reconciliation evidence

All paths below are relative to `.workspace/p0-verification/`. The six-document review remains bound to documentation commit `7f2a5c34ce6baf9b8913dfa7e771fa179e8d68bb`; this later board-state addendum does not reassign that review or rerun product verification.

| Record | SHA-256 | Scope |
| --- | --- | --- |
| flowly-final-reconciliation-candidate14-reviewed-reports-r3-draft.json | dc88ae5c592890871b3e2c164509eb63dfa68065be53d36a0ac3925d03d7245d | Exact reviewed payload; original definitions and historical sources preserved |
| flowly-candidate14-payload-review-r3.json | 0665a504f6a775fb2d6c14c709a59170ae60b5a0e512a6fb8fa36f7357fbced5 | Actual root and scoped independent payload review |
| flowly-candidate14-apply-r3-cases-completed.json | 5e8a35f82ee7024c9dbff527323ed14852dbcce6cbd4f0187706726c417be79f | Two actual batches, 84 scenario outcomes |
| flowly-candidate14-apply-r3-reports-completed.json | 1d29efed5c1d0883e40d59c0c484483c2bc7feb951a4437b070b66ace761a973 | Seventeen actual report writes, one revision increment each |
| flowly-candidate14-applied-reports-review.json | adcc0b07ea1603bc2a28b63db9e3e562c12f48287980a8c5c2ff3aa4d354653d | Applied report contents and revisions match reviewed input |
| flowly-candidate14-apply-r3-checklists-tests-completed.json | 76f7359ec163daf2664107e0d382dd70ba490040ecde91076b828ff958a71f7b | Eight checklist changes and seventeen aggregate states |
| flowly-candidate14-technical-decisions.json | 0d045a0f387e87e8b15057106b0bca9ca8a9ba8c55017b747532efc5da6e672d | Fifteen actual card-specific root technical verdicts |
| flowly-candidate14-close-reviews-completed.json | 9110c2f73b8f0b31cf0d661d6755e42fd5285fa5491d6855eaaf63450c263694 | Fifteen approved review records; returned state verified |
| flowly-candidate14-close-done-completed.json | c0d94fb405b38026ae7d3be7a7a79551b7252adaea90efff18627e699f96e563 | Fifteen Done transitions; exact reports/tests/checklists verified |
| flowly-p0-final-candidate14-complete-r3.json | 678e97e4434fc862e482eb5e37e6e8301cee47936aab105b7f6807c7e98564ef | Final 34 read-only queries; 15 Done, two open, 82 pass/two blocked, zero differences |

The draft's R2 correction separates installed GUI clearing/reopen from forced late-response evidence in native/model fixtures. Its R3 normalization removes one trailing newline from 43 case-evidence strings to match the existing API contract; all 17 report payloads, authored fields, outcomes, sources and gates are unchanged. Earlier drafts, failed metadata preparation attempts and proof files remain preserved. All actual application phases exited 0; no replay, forceDone or out-of-scope transition was used.

## Remaining platform and release gates

1. Linux packaging requires a provenance-preserving final Git checkout/bundle, full release closure and the exact TypeScript 5.9.3 lockfile asset in the Linux environment. The available selected-source mirror cannot substitute. Native x64 provider implementation is already verified; this remaining gate is package/install input and execution evidence.
2. Windows arm64 and Linux arm64 need real target build/install/lifecycle proof. Linux GUI additionally needs its native Rust/GTK/WebKit toolchain and UI evidence.
3. macOS owned-job containment/recovery remains unavailable, so its capability is not advertised. This is an implementation/support gate, not merely an unrun CI test. macOS x64/arm64 also require native build, lifecycle and signing/notarization evidence.
4. Production trust, immutable publication and authorized rollout/connector evidence remain separate from disposable fixture signing and local loopback.

The repository AGENTS.md requires explicit permission before push, publish or deployment. The local branch, commits, candidates and evidence are reviewable inputs for that next step. The authored scope is unchanged, and a permissive board-transition API is not acceptance evidence.


---

The following historical results retain their original sources and measurement boundaries. Current candidate.14 evidence at the beginning of this report and the remaining platform gates take precedence for present status.

## Historical automated and installed-path verification

| Evidence | Observed result | What it establishes |
| --- | --- | --- |
| `full-reopen-final.log` | **176/176 pass**, zero fail/skip/cancel; 18,339.711 ms | Full contracts, distribution, authenticated broker/ownership sockets, supervisor/recovery, store, workspace/artifacts, native jobs, desktop delivery, indexing/graph/context, verification and diagnostics regressions |
| `core-reopen-final.log` | **73/73 pass**, 2,452.4963 ms | Targeted Lite/Core compatibility: CLI/TUI, config/auth, self-update, lifecycle, connection generation, batch/health/usage budget, terminal behavior and desktop adapter |
| `fault-boundaries-final.log` | **2/2 pass**, 2,322.8829 ms | Additional real mid-migration SQL failure/rollback and unexpected production parser Worker exit; unchanged product backend, separately verified targeted cases |
| `owner-reopen-final.log` | Pass, exit 0 | Actual Windows runner ownership, stale owner/reclaim and duplicate-runner behavior |
| `remote-concurrent-final.log` | **Pass, exit 0**, 34.984 s | Actual loopback Worker → authenticated MCP → CLI/Core → installed candidate → supervised host/native helper, including simultaneous duplicate CLI contenders |
| `closure-headless-final.log` | Pass, exit 0 | Signed-fixture installation and declared native/dependency closure for headless candidate.9 |
| `closure-gui-label-final.log` | Pass, exit 0 | Candidate.11 installed native/dependency closure |
| `gui-label-association-build-smoke.json` | Release build 3.53 s; smoke pass, exit 0 | Corrected native labels, three authenticated snapshots, advancing event cursor, four dashboard UIA controls and normal GUI exit 0 |
| `gui-live-candidate11-report.json` and `gui-live-candidate11-visual-findings.json` | 25/25 functional checks; eleven UIA inspections; exit 0 | Actual GUI.11 lifecycle, navigation, Thai paths, direct accessibility properties and independent teardown |
| `signer-final.json` | Actual signer CLI exit 0, signature verified, fresh install and offline cache reused | Immutable source validation, offline signing path and actual verified loader; private fixture key destroyed |
| `lite-pack-reopen-final.json` | 56 entries, 160,097 compressed bytes; zero Full runtime/GUI files | Full remains outside the Lite package; local dry-run only |
| `no-quota-final.log` | Pass | Existing per-tool cloud path does not gain new Full/telemetry calls in the checked local regression |
| `worker-final.log` | Wrangler deploy **dry-run** pass; 1,717.66 KiB / gzip 316.85 KiB | Worker bundle closure; no deployment or production quota claim |

Evidence files above are under the worktree's `.workspace/p0-verification/`. They are local verification artifacts. Source-controlled documentation records the conclusions; hosted CI must independently produce release evidence.

The automated batch followed implementation and static review. Later GUI-only label work does not invalidate unchanged Core/runtime assertions; it requires a native rebuild, installed closure and targeted actual GUI/accessibility regression. Any new product failure must be fixed before its affected verification is repeated.

### Actual integration behaviors observed

- **Authenticated boundaries:** actual Worker account/grant resolution, cross-account denial, invalid authority injection, bounded operation allowlist, explicit Full rejection without fallback to legacy effects, and scoped consumer/CAS/idempotency behavior.
- **Code and artifact paths:** isolated Git provisioning, main/shared isolation, bounded reads and exact edits; real index/AST/graph/impact/context/ACK; owned artifact directory with native document generation, metadata context and no Git worktree. Grants, roots, ownership markers, aliases, junctions and stale/no-clobber checks fail closed.
- **Native execution truth:** actual Node pass/fail, declared input/action readiness, stale and unknown evidence, durable job identity, nonzero exit, cancellation and output. Stop proof and durable claim release are distinct from a launch/cancel acknowledgement.
- **Shared runtime continuity:** two simultaneous real headless CLI contenders reject while the original Core/Full PID and birth, owner epoch and cloud connection remain unchanged. An independent Core terminal stays usable.
- **Crash recovery:** terminating the actual Full host preserves the same Core/connection and independent terminal. Native durable launch guards reconcile the owned tree and release the original same-Core lease only with proof; no automatic side-effect replay occurs. Whole-CLI restart resumes stored sessions, workspaces, plans, context and historical desktop receipts.
- **Desktop delivery:** actual DesktopManager window listing and bounded safe wait input pass the authenticated installed MCP path. Delivery receipts are durable/idempotent and isolated from later actions. A successful delivery does not establish target-application semantic success.
- **Diagnostics and shutdown:** confirmed scoped Debug/Profile export, redaction and return to Normal; observer failures cannot rewrite task/job facts. Managed CLI drain releases the sole store owner and tears down the owned fixture.

Two additional targeted fault cases passed after the 176-test batch. A real v3 table collision following v2 DDL rolled back schema/version/facts and left no owner claim; explicit fixture repair reopened schema 3. A real production parser Worker exited with code 73 after accepting a parse request. Core/host controls responded in 0.8467 ms in that observation, the old graph remained explicitly stale, queued workspace admission resumed, and only an explicit retry created the replacement Worker. The existing terminal exited normally. These are **two additional passing cases**, not a claim that a single combined 178-test run was executed.

The pressure case performs real reads and AST parses before controlled admission pressure is injected. Its maximum observed Core control sample is 1.4713 ms and checkpoint sample is 5.6638 ms in this run. It does **not** physically exhaust machine RAM or disk. These short control samples are separate from the final production-like mode benchmark.

### Earlier findings retained

An earlier combined run exposed one invalid frozen-object Proxy fixture, repaired without product changes. The later clean 176/176 run supersedes the earlier 167+1 split. The initial crash smoke incorrectly treated a Windows `conhost.exe` child as a second Core; the final fixture identifies Core through authenticated connection state and PID/birth. Native GUI QA found and fixed pipe-idle handling, independent reopen, Ctrl+A/focus, newline bounds and incorrect accessible names. Earlier reports remain retained as historical findings rather than being relabelled as initial passes.

## Historical GUI.11 acceptance

GUI candidate.11 ran from 03:15:42 to 03:28:35 UTC on 30 November 2026 against Core `471a22d`. The real loopback Worker, CLI, installed artifact and native controls passed **25/25 functional checks**, followed by clean CLI shutdown, store-owner release, all owned process identities stopped and fixture removal. The observer wrapper references 25 retained evidence files.

- Normal Alt+F4 and explicit independent reopen occurred while a Full-owned job remained running; the job later exited 0 and its declared historical evidence passed.
- A separate guarded GUI-only process termination occurred while an independent Core terminal was running. PID, birth, executable and parent ownership were checked first. The terminal survived, the replacement GUI rejoined, and that terminal exited 0.
- Both reopen paths preserved Core/host PID and birth, host epoch, connection, selected task and tab. No native job replay occurred.
- Actual isolated Git binding, native cancel/completion, the legacy terminal and artifact-workspace provisioning used a Thai filesystem root. This GUI run did not execute an artifact-content generation job; that separate behavior was covered by the installed headless journey.
- Eleven Windows UI Automation inspections passed exact Name, role, enabled/focusability and stock Value/Text-pattern checks. Dynamic Project/Base labels, repository-to-Base Tab order and all four detail captions were inspected. Main/shared forms were inspected; isolated Git and Artifact were actually provisioned.
- Ctrl+A, the Ctrl+Alt+A guard, long Thai titles, a 32-item first page and 6-item second page, current-page search, keyboard End, compact 420x620 layout and maximize/restore were observed.

Unknown/stale revisions, delayed selection responses and cross-account/revoked-authority states rely on deterministic broker/projection/auth-race tests and static review; they were not all manually displayed. OS property inspection, keyboard operation and screen-reader speech are different evidence. No Narrator/NVDA speech session was performed.

The first Unicode-path bind attempt failed because the currently running Relay transport changed U+0E17 to three incorrect characters. That failure remains in the report. Pasting the exact UTF-8 file value proved the GUI/path implementation, and root-cause investigation confirmed separate Core desktop/terminal encoding defects. The Core transport defects were subsequently fixed and passed the affected transport and R7 owned-window checks described above; the historical clipboard workaround was not itself the fix.

## Windows renderer decision

**Choice:** native Win32 controls for the Windows companion, with shared Core/runtime authority and the existing separately unverified Tauri shell for other operating systems.

The current Windows source creates a 420 × 620 outer window and enforces a 360 × 460 minimum. It uses 10 px padding, a bounded 58–160 px session list with pagination/search, four action buttons, a job selector, four tabs and scrolling detail; forms replace the dashboard. Actual GUI QA observed the 420 × 620 compact layout and maximize/restore. The source-defined minimum is not presented as an additional manually tested viewport. Historical Tauri dimensions in [platform-matrix.md](platform-matrix.md) belong to the old prototype.

REL-44 explicitly treated Tauri/Svelte as provisional and allowed alternatives after budget misses. The approved parent approach remains optional Full Mod. The renderer change is material for the child implementation report but does not change the approved optional-mod boundary or silently approve new platforms.

| Option | Reasoning and tradeoff |
| --- | --- |
| Tauri/WebView on every OS | A common UI implementation and web tooling, but the historical Windows prototype missed the provisional memory target. Requires real per-platform WebView/native dependencies. |
| Native Windows controls + retained non-Windows shell | Removes the Windows WebView dependency and allows direct OS controls. Business state, auth, IPC and execution remain shared. Requires maintaining two presentation implementations and explicit keyboard/accessibility checks. Chosen for the Windows candidate. |
| Minimal local web companion | Could reuse the web UI, but adds a browser/server/session lifecycle and associated runtime dependencies. It has no equivalent current authenticated lifecycle, accessibility or complete-tree measurements. Not selected from an empty-window memory estimate. |

The historical seven-process WebView snapshot and a roughly 16 MB single native GUI process are **not comparable total-budget measurements**. The paired CLI/Core/Full/GUI process-tree matrix in [performance verification](performance-verification.md) records the current incremental measurements.

Windows accessible names use standard native STATIC label association, with labels immediately preceding their controls and a context-specific detail caption. This preserves the stock Value/Text patterns and avoids an additional COM annotation subsystem. Microsoft documents that this association also works with visually hidden labels: [Win32 Edit names](https://learn.microsoft.com/en-us/accessibility-tools-docs/items/win32/edit_name) and [Win32 List names](https://learn.microsoft.com/en-us/accessibility-tools-docs/items/win32/list_name).
