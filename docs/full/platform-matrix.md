# Full desktop feasibility and platform matrix (REL-44)

## REL-61 presentation revision

REL-61 replaces the Windows native-controls renderer with the approved Tauri 2/Svelte 5 workspace UI. X disposes the window/WebView while the native tray and existing Core/host/jobs remain. Reopen creates a fresh authorized view and restores only scoped metadata. The new acceptance measures actual visible versus tray resource use, repeated reopen and sustained-stream behavior; it has no agreed absolute memory cap. See [the current companion contract](../../apps/full-desktop/README.md). The REL-44/REL-60 evidence below belongs to the earlier candidates and cannot establish the redesigned renderer's performance or lifecycle.

## Historical REL-44 decision — 30 November 2026

Use native Win32 controls for the Windows Full companion. Keep the Tauri/Svelte shell as a separately unverified non-Windows presentation path. Shared authorization, IPC, SQLite, scheduling and job ownership remain in Core/Full. The renderer owns no execution.

This is a material child presentation change within the approved optional Full Mod architecture. It does not reduce the authored six-target scope. The historical Windows WebView spike missed the provisional incremental resident-memory target; current whole-tree measurements use the original budget rather than substituting GUI-only memory.

Windows x64 candidate.14 has actual package/dependency closure, 87/87 affected source tests, authenticated installed MCP (21 scenarios) and fresh native GUI build/state/integration evidence. The installed GUI observed retained output, confirmed session export/logical deletion, empty selected state and independent reopen on the same Core/host, with normal cleanup. Current R3 completed all 16 rows: 45 of 48 numeric checks met, three CPU checks missed and none were unknown. All 12 incremental-RSS, legacy-tool-delta and event-processing checks met the original targets. This supports a scoped Windows demo and the current renderer recommendation; it does not establish universal performance, native support on other targets or automatic product approval.

## Historical REL-44 evidence matrix

| Target | Companion | Owned native jobs | Open acceptance |
| --- | --- | --- | --- |
| Windows x64 | Native controls built; actual IPC/UIA/state and installed GUI evidence | Job Object containment, durable guards, tree-stop/recovery proof actually exercised | Local candidate.14; production trust/native signing/distribution remain separate |
| Windows arm64 | Windows native source path; target build/UI unverified | Provider implementation exists; native target execution unverified | Actual build/install/lifecycle/dependency evidence |
| Linux x64 | Tauri source; native GUI build/UI unverified | Namespace/PID 1/pidfd provider implemented; 17 distinct native/Core cases satisfied on actual non-root Linux host | Full release checkout/closure and exact parser asset needed for packaged install; GUI toolchain/evidence still open |
| Linux arm64 | Tauri source; target build/UI unverified | Provider implementation exists; target execution unverified | Actual GCC/libc/prerequisite probe, build/install/lifecycle and GUI evidence |
| macOS x64 | Tauri source; native build/UI unverified | Owned-job containment/recovery provider unavailable; capability not advertised | Implementation/support, native execution and signing/notarization |
| macOS arm64 | Tauri source; native build/UI unverified | Owned-job containment/recovery provider unavailable; capability not advertised | Implementation/support, native execution and signing/notarization |

Linux requires allowed unprivileged user/PID/private mount namespaces, private procfs, usable pidfds and the matching linked libc. Build metadata describes the builder libc, not an invented minimum compatible runtime. Hosts denying prerequisites fail closed. The actual Linux environment allowed them without changing host settings or privileges; that does not prove every distro, container policy or architecture.

A CI matrix definition is a plan, not proof that every target works. Linux x64 provider evidence does not equal Linux packaged install or GUI acceptance. The current Linux selected-source mirror lacks full Git/release closure and the exact TypeScript 5.9.3 lockfile asset; no fabricated Git history or dependency integrity is used.

GUI availability is independent of Core desktop automation. Linux desktop control is not advertised. Explicitly requesting an unavailable provider or GUI must fail clearly; headless is not silently substituted.

Windows UI Automation checked exact names, roles, focusability and stock Value/Text patterns. These are separate from manual visual/keyboard observations and screen-reader speech; Narrator/NVDA speech was not tested. See [P0 verification](p0-verification.md) for source hashes, historical GUI.11 proof, current native states and observed limitations.

## Performance and release boundaries

The unchanged candidate.14 completed all 16 planned rows and 48 checks: **45 met, three missed, none unknown**. Incremental managed-tree idle RSS met 150 MB on all 12 Full rows (maximum 116,424,704 B; absolute tree maximum 258,551,808 B). All 12 added legacy-tool P95 checks met 5 ms (maximum 4.7837 ms), and all 12 local event-P95 checks met 1 ms (maximum 0.1735 ms).

The strict one-logical-core CPU target below 1% was missed by Headless Normal initial install (3.2517942203847814%), Headless Normal verified cache (1.3272736695244152%) and GUI Profile verified cache (2.5082638446350067%). Recorded OS counter windows and per-role deltas are retained; no new sampled-function or GC-cause claim is made. All 16 CLIs exited normally, all 12 Full store owners released, all captured identities were observed stopped, Worker held handles closed and the fixture was removed.

The earlier candidate.13 R2 completed 16 rows with 42/48 checks met, six missed and
zero unknown. Its raw results and CPU/GC diagnostic remain source-specific history.
They are not replaced or relabelled by the candidate.14 run. [Performance
verification](performance-verification.md) records the current matrix, exact
misses, process-counter deltas, cleanup and limits alongside the earlier findings.

The original provisional targets use incremental managed-tree RSS <=150,000,000 bytes, idle CPU <1% of one logical core, added legacy-tool P95 <=5 ms and event P95 <1 ms. Snapshot sums can double-count shared pages. Local loopback, external user workload, artifact cache state and short sampling windows are disclosed in the verification report. No universal resource or production quota claim is made.

Production trust, immutable publication, native signing/notarization and authorized rollout need separate evidence. REL-59 packaging and REL-60 final integration remain open for their unfinished intended-target implementation/execution scope. A complete platform report can pass its reporting criterion while those cards remain open; no target is converted from unverified to supported by reporting it.

## Historical Windows Tauri feasibility spike — 29 November 2026

The following evidence is retained as the original spike and explains the renderer decision. Its CPU denominator is all 12 logical cores; current acceptance uses one logical core. Its runtime, fixtures, source and measurement boundaries differ from the integrated candidate and must not be combined into a single performance claim.

Historical provisional decision: retain a portable Svelte + TypeScript frontend with a Tauri 2 native shell as the **provisional implementation path**, not an approved production budget or release claim. The frontend/IPC state contract must remain independent of the shell. Headless is a supported architectural fallback, not silently enabled when the user explicitly requests GUI. REL-51 may implement the frontend against frozen contracts while REL-59/60 keep native packaging, visual QA, real-host and memory gates open.

### Reproduction and environment

- Baseline source: Core v1.9.0, commit 7214df6, real local agent with an isolated loopback fixture; no production cloud runner, credentials, or actual model time.
- Windows 11 Pro x64 build 26300, Ryzen 5 5600X (12 logical CPUs), 34.28 GB RAM, Node 24.16.0, Rust 1.99.1, MSVC VS 2022, system WebView2.
- Tauri Rust 2.12.4, tauri-build 2.7.3, @tauri-apps/api 2.13.0; Svelte 5.59.2, Vite 8.4.0. Lockfiles checked in for the spike only. Production Node supported-version matrix is separately required.
- From spikes/full-platform: npm ci; npm run build; node generate-icons.mjs; cargo build --release --locked --manifest-path src-tauri/Cargo.toml --target-dir <project-owned .workspace build dir> --jobs 4.
- From repository root: node --test test/full-platform-prototype/*.test.mjs; node spikes/full-platform/measure.mjs <built executable> <report.json>.
- Actual Windows release build completed with exit 0; Rust compilation took approximately 109 seconds in this environment. Executable size 8,690,176 bytes, excluding system WebView2 and installer.
- Measurements executed 29 November 2026 at 22:52 and 22:55-22:56 ICT. Two independent local process-tree trials, 200 Core requests per phase. Fixture host is authenticated loopback and owns a real disposable child job; production Full IPC/session/scheduler not yet integrated.
- Reports retained locally under .workspace/rel42-watchdog/rel44-windows-platform.json and rel44-windows-platform-private.json. These are prototype measurements, not product acceptance.

### Capability matrix

| Target | Native shell/build | Job survival + reconnect | Desktop control | Packaging/signing |
| --- | --- | --- | --- | --- |
| Windows x64 | Verified release build and window startup | Verified twice with isolated fixture host | Existing Core capability; not expanded or retested here | Unverified installer/signing |
| Windows arm64 | Unverified, no native runner | Unverified | Existing Core platform support only; arch unverified | Unverified |
| macOS x64 | Unverified, no native runner | Unverified | Existing Core platform support only; arch unverified | Unverified, notarization needed |
| macOS arm64 | Unverified, no native runner | Unverified | Existing Core platform support only; arch unverified | Unverified, notarization needed |
| Linux x64 | Unverified, no native runner | Unverified | Not advertised by Core | Unverified, WebKitGTK/system deps need matrix |
| Linux arm64 | Unverified, no native runner | Unverified | Not advertised by Core | Unverified |

GUI availability is separate from Core desktop automation. Do not claim Linux desktop control or native success from a Windows build.

### Resource measurements (bytes / 1e6 = decimal MB)

| Phase | Trial 1 RSS MB | Trial 2 RSS MB | Trial 2 private WS MB | Trial 2 private commit MB | Trial 2 idle CPU % | Trial 2 Core P50/P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Core | 69.61 | 67.71 | 19.86 | 27.50 | 0.043 | 0.542 / 0.737 |
| Core + headless fixture host | 137.30 | 135.71 | 38.91 | 87.22 | 0.000 | 0.544 / 0.652 |
| Core + host + native GUI | 501.66 | 500.65 | 121.75 | 262.85 | 0.735 | 0.627 / 0.818 |

Trial 1 idle GUI CPU 0.562%; headless and Core 0%. Trial 1 GUI Core P95 0.821 ms vs Core 0.744 ms, delta +0.077 ms. Trial 2 delta +0.081 ms. CPU denominator is total capacity of 12 logical CPUs. Process-tree includes six WebView descendants for GUI, host, and baseline Core. Working-set sum double-counts shared pages; private WS approximates resident private pages; private commit reflects committed private allocation and is not equivalent to resident RAM. Do not silently substitute one metric for another.

Incremental GUI working-set sum: +432.05 MB / +432.94 MB; **misses the provisional <=150 MB working-set target** in both trials. Trial 2 private WS +101.89 MB; private commit +235.35 MB. Headless incremental working set +67.69 MB / +68.01 MB, trial 2 private WS +19.05 MB and private commit +59.72 MB. Prototype idle CPU meets <1% in both trials; local P95 delta is below 5 ms but not a live E2E proof. This excludes external job workloads and production Full features. The measurement sample is short and not a broad performance distribution.

Window-to-snapshot startup: trial 1 413.1 ms, trial 2 361.0 ms; warm reopen 359.1 / 365.9 ms; crash reopen 365.6 / 364.2 ms. Same real fixture child stayed running across normal close, reopening, GUI crash and reopening; exit 0 observed in both trials. No second fixture Core was created. Visual QA for narrow viewport, long output, disconnected state, keyboard/accessibility and all native OS targets still open.

### Handoff and remaining decisions

- Portable frontend, resizable 420x620 initial viewport, 320x420 minimum, session/activity/changes/output structure. These are prototype layout defaults, not visually approved product UI.
- Native shell kept thin. No agent rewrite; no GUI-owned job process; no local LM. Keep host restart and authorization boundaries with REL-46. REL-51 can build UI against a fixture; integration replaces mock host.
- Compare WebView resident/commit cost under real workloads, avoid background WebView when GUI is closed, lazy render and bounded output. An external browser companion or native toolkit is an alternative if the approved budget cannot be reached; neither is measured here. Do not redefine the budget to make the prototype pass.
- REL-59: reproducible release archive format, runtime dependency closure, native builds/installer/signing/notarization, no unsupported OS/arch claims. REL-60: real authenticated broker, job lifecycle and resource/latency measurements, visual QA and final budget decision.
- Mental/static review (Simulated / Not Executed) identified race risks from coupling GUI to job ownership and treating launch as completion. Actual host fixture tests 2/2 passed and two real Windows lifecycle runs exited 0. No production QA approval.
