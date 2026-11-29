# Full desktop feasibility and platform matrix (REL-44)

Decision: retain a portable Svelte + TypeScript frontend with a Tauri 2 native shell as the **provisional implementation path**, not an approved production budget or release claim. The frontend/IPC state contract must remain independent of the shell. Headless is a supported architectural fallback, not silently enabled when the user explicitly requests GUI. REL-51 may implement the frontend against frozen contracts while REL-59/60 keep native packaging, visual QA, real-host and memory gates open.

## Reproduction and environment

- Baseline source: Core v1.9.0, commit 7214df6, real local agent with an isolated loopback fixture; no production cloud runner, credentials, or actual model time.
- Windows 11 Pro x64 build 26300, Ryzen 5 5600X (12 logical CPUs), 34.28 GB RAM, Node 24.16.0, Rust 1.99.1, MSVC VS 2022, system WebView2.
- Tauri Rust 2.12.4, tauri-build 2.7.3, @tauri-apps/api 2.13.0; Svelte 5.59.2, Vite 8.4.0. Lockfiles checked in for the spike only. Production Node supported-version matrix is separately required.
- From spikes/full-platform: npm ci; npm run build; node generate-icons.mjs; cargo build --release --locked --manifest-path src-tauri/Cargo.toml --target-dir <project-owned .workspace build dir> --jobs 4.
- From repository root: node --test test/full-platform-prototype/*.test.mjs; node spikes/full-platform/measure.mjs <built executable> <report.json>.
- Actual Windows release build completed with exit 0; Rust compilation took approximately 109 seconds in this environment. Executable size 8,690,176 bytes, excluding system WebView2 and installer.
- Measurements executed 29 November 2026 at 22:52 and 22:55-22:56 ICT. Two independent local process-tree trials, 200 Core requests per phase. Fixture host is authenticated loopback and owns a real disposable child job; production Full IPC/session/scheduler not yet integrated.
- Reports retained locally under .workspace/rel42-watchdog/rel44-windows-platform.json and rel44-windows-platform-private.json. These are prototype measurements, not product acceptance.

## Capability matrix

| Target | Native shell/build | Job survival + reconnect | Desktop control | Packaging/signing |
| --- | --- | --- | --- | --- |
| Windows x64 | Verified release build and window startup | Verified twice with isolated fixture host | Existing Core capability; not expanded or retested here | Unverified installer/signing |
| Windows arm64 | Unverified, no native runner | Unverified | Existing Core platform support only; arch unverified | Unverified |
| macOS x64 | Unverified, no native runner | Unverified | Existing Core platform support only; arch unverified | Unverified, notarization needed |
| macOS arm64 | Unverified, no native runner | Unverified | Existing Core platform support only; arch unverified | Unverified, notarization needed |
| Linux x64 | Unverified, no native runner | Unverified | Not advertised by Core | Unverified, WebKitGTK/system deps need matrix |
| Linux arm64 | Unverified, no native runner | Unverified | Not advertised by Core | Unverified |

GUI availability is separate from Core desktop automation. Do not claim Linux desktop control or native success from a Windows build.

## Resource measurements (bytes / 1e6 = decimal MB)

| Phase | Trial 1 RSS MB | Trial 2 RSS MB | Trial 2 private WS MB | Trial 2 private commit MB | Trial 2 idle CPU % | Trial 2 Core P50/P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Core | 69.61 | 67.71 | 19.86 | 27.50 | 0.043 | 0.542 / 0.737 |
| Core + headless fixture host | 137.30 | 135.71 | 38.91 | 87.22 | 0.000 | 0.544 / 0.652 |
| Core + host + native GUI | 501.66 | 500.65 | 121.75 | 262.85 | 0.735 | 0.627 / 0.818 |

Trial 1 idle GUI CPU 0.562%; headless and Core 0%. Trial 1 GUI Core P95 0.821 ms vs Core 0.744 ms, delta +0.077 ms. Trial 2 delta +0.081 ms. CPU denominator is total capacity of 12 logical CPUs. Process-tree includes six WebView descendants for GUI, host, and baseline Core. Working-set sum double-counts shared pages; private WS approximates resident private pages; private commit reflects committed private allocation and is not equivalent to resident RAM. Do not silently substitute one metric for another.

Incremental GUI working-set sum: +432.05 MB / +432.94 MB; **misses the provisional <=150 MB working-set target** in both trials. Trial 2 private WS +101.89 MB; private commit +235.35 MB. Headless incremental working set +67.69 MB / +68.01 MB, trial 2 private WS +19.05 MB and private commit +59.72 MB. Prototype idle CPU meets <1% in both trials; local P95 delta is below 5 ms but not a live E2E proof. This excludes external job workloads and production Full features. The measurement sample is short and not a broad performance distribution.

Window-to-snapshot startup: trial 1 413.1 ms, trial 2 361.0 ms; warm reopen 359.1 / 365.9 ms; crash reopen 365.6 / 364.2 ms. Same real fixture child stayed running across normal close, reopening, GUI crash and reopening; exit 0 observed in both trials. No second fixture Core was created. Visual QA for narrow viewport, long output, disconnected state, keyboard/accessibility and all native OS targets still open.

## Handoff and remaining decisions

- Portable frontend, resizable 420x620 initial viewport, 320x420 minimum, session/activity/changes/output structure. These are prototype layout defaults, not visually approved product UI.
- Native shell kept thin. No agent rewrite; no GUI-owned job process; no local LM. Keep host restart and authorization boundaries with REL-46. REL-51 can build UI against a fixture; integration replaces mock host.
- Compare WebView resident/commit cost under real workloads, avoid background WebView when GUI is closed, lazy render and bounded output. An external browser companion or native toolkit is an alternative if the approved budget cannot be reached; neither is measured here. Do not redefine the budget to make the prototype pass.
- REL-59: reproducible release archive format, runtime dependency closure, native builds/installer/signing/notarization, no unsupported OS/arch claims. REL-60: real authenticated broker, job lifecycle and resource/latency measurements, visual QA and final budget decision.
- Mental/static review (Simulated / Not Executed) identified race risks from coupling GUI to job ownership and treating launch as completion. Actual host fixture tests 2/2 passed and two real Windows lifecycle runs exited 0. No production QA approval.
