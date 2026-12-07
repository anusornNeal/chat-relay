# Full candidate packaging and activation

Full is an optional first-party artifact. Lite keeps its npm whitelist and does not download or start Full, native jobs or GUI processes. The archive is a deterministic POSIX ustar regular-file archive; the loader verifies a pinned Ed25519 manifest, exact Core/API/OS/architecture compatibility, archive digest and SQLite schema before activation.

## Build and verify

From the repository root, use a supported Node version and native build tools for the actual target. Windows needs Rust for its Job Object helper. Linux needs GCC with C11 support for its PID-namespace helper. The official GUI target is Windows x64 using Slint and Rust. Headless packaging does not need a GUI build.

```text
npm ci
cargo build --release --locked --manifest-path apps/full-desktop-native/Cargo.toml
cargo test --release --locked --manifest-path apps/full-desktop-native/Cargo.toml
node scripts/full-packaging/pack.mjs --output .workspace/full-candidates --version 0.0.0-candidate.8 --mode headless
node scripts/full-packaging/pack.mjs --output .workspace/full-candidates --version 0.0.0-candidate.8 --mode gui --binary apps/full-desktop-native/target/release/chat-relay-full-desktop.exe --guiRenderer slint-skia-software
node scripts/full-packaging/smoke.mjs <candidate directory>
node scripts/full-packaging/remote-smoke.mjs <headless candidate directory>
node scripts/full-packaging/slint-smoke.mjs apps/full-desktop-native/target/release/chat-relay-full-desktop.exe .workspace/native-slint-qa
node scripts/full-packaging/performance.mjs <headless candidate> --gui <gui candidate> --runtime-root <short project-owned directory> --output <report.json>
```

The performance fixture accepts `--runtime-root` to place disposable state/cache files under a short project-owned path, such as the project `.workspace/builds` directory, when the checkout is deeply nested. It uses the same real CLI and artifacts. Each measured runner must exit cleanly, release its store owner and leave no observed process identity alive; GUI rows additionally require the same named GUI process at readiness and both idle boundaries. Cleanup observations and budget misses/unknowns are reported separately. Default measurement is 5 seconds of idle time and 40 requests per route.

The packer copies the Core-first subset of tracked runtime/contracts into a private stage, with no TypeScript parser installation or intelligence/verification providers, and compiles the target helper from that staged source: `native/relay-full-job.exe` with Rust on Windows, or `native/relay-full-job` with GCC on Linux. Packaging is native to the executing OS and architecture; it does not claim that cross-compilation or an untested target works. It refuses source changes during packaging and records the exact source fingerprint and binary digests. The separately built GUI is explicitly marked as requiring source/build evidence; a binary hash does not prove how it was built. The current Windows x64 companion uses Slint without WebView2. macOS/Linux GUI builds are not current official targets.

Linux metadata records the GCC version, compiler target and flags, plus the builder Node runtime's reported libc version when available. This is build provenance, not a minimum compatible glibc version or a static-linking guarantee. The resulting helper needs its matching system loader/libc and a Linux environment that permits unprivileged user/PID/private mount namespaces, mounting private procfs inside the owned PID namespace, and the pidfd operations exercised by the provider's startup probe. A blocked namespace policy must leave job capabilities unavailable; packaging success alone does not override that runtime check.

The packer, offline signer and installed closure smoke share native-file validation: declared job capabilities require the exact target helper, an executable archive entry, a matching digest and a matching target header. Extra native helpers or undeclared executable files are rejected. Installed POSIX files must retain their execute bit. Header/digest/closure checks do not execute the helper and are reported separately from the provider probe and actual job/recovery journeys.

The candidate workflow requires the Windows x64 Slint GUI and Windows headless verification. macOS and Linux headless checks remain experimental and non-blocking for the current official Windows release; they still run the full source suite and, when it passes, the installed closure checks, with failures visible in their own jobs. Core/Lite cross-platform CI and native containment/authority checks are unchanged. A workflow definition is not a passed CI run. Native platform signing/notarization, unavailable OS runners and public distribution remain separate release gates.

## Explicit signing

```text
node scripts/full-packaging/sign.mjs --candidate <candidate> --key-file <protected Ed25519 private key> --key-id <trusted ID> --expected-commit <reviewed commit> --output <new release directory>
```

Signing is offline and does not publish. It refuses dirty candidates, mismatched archive/metadata, runtime/contracts that differ from the expected immutable Git tree, retired runtime files/capabilities in Core-first artifacts, and invalid native capability/file closure. Native validation runs before reading the private key and does not execute candidate code. Clean packaging reads Git blob bytes so checkout line-ending conversion cannot change the signed source; review candidates from a dirty tree remain explicitly dirty. The output contains manifest.json, artifact.tar and the public key only. It does not certify the external GUI build, native platform signing or product QA. Test smoke uses ephemeral in-memory trust; never provision those test keys for real users.

## Activation and updates

Place operator-controlled full-release.json in CHAT_RELAY_HOME (or the normal CLI config directory). It supports:

- headlessVersion and optional guiVersion: exact mode-specific versions, without mutable aliases.
- trustedKeys: key ID to Ed25519 public PEM.
- sourceDirectory: local directory with manifest.json and artifact.tar, or sourceUrl: explicitly configured HTTPS directory.
- Optional guiSourceDirectory or guiSourceUrl override the GUI source.

A selected mode cannot have both local and HTTPS sources. URLs cannot carry credentials, query strings or fragments; redirects and cookies are disabled. The archive GET starts only after manifest signature/version/schema validation. Downloads are bounded and cancellable. A verified compatible cache is selected before contacting the release source.

Run remote --full --headless for the headless host, or remote --full for the configured desktop companion. Missing/unsupported artifacts and schema downgrade fail explicitly. Change the pin and restart after draining work to activate an update. Never hot-replace a live host or silently downgrade to Lite. Full mode does not automatically upgrade itself.

## GUI authority and lifetime

The native GUI is a session-free local monitor. Ordinary Core calls never auto-create task sessions; monitor refresh reads only bounded in-memory activity and does not query SQLite. File changes, diffs and redacted output are retrieved per activity ID. Existing task records and optional explicit managed execution/recovery APIs remain intact. Update both Worker and local agent for authenticated attribution of ordinary calls.

The CLI validates the signed-in identity and this agent's grants. The GUI receives only a private named-pipe/domain-socket bootstrap; it cannot access server credentials or generic Core calls. The local monitor exposes bounded, owner-scoped recorded activity details and diffs, redacted terminal output when permitted, and explicitly confirmed local Quit. Monitor-only snapshots and recorded detail reads require no Cloudflare request. Remote task commands remain subject to current Worker and Core grants; the monitor does not grant task mutation authority. The latest 100 lightweight activity summaries are kept in memory. Large snapshots shorten optional labels within the existing 56 KB presentation budget instead of removing retained calls; bounded details expire independently.

Only the existing Core dispatcher/scheduler owns effects. GUI close/crash does not stop jobs, the host or the cloud connection. With a GUI-enabled runner already active, repeat `remote --full` using the same configuration to reopen the companion on that Core. An already-open window returns an explicit acknowledgement without creating another window or claiming foreground focus. The private owner handoff binds account and artifact version, uses a separate control secret and rechecks current grants through Core. It cannot switch an active headless/older runner into GUI mode, change roots, or activate a different artifact version; drain and stop before those changes. Concurrent headless launches remain defined ownership conflicts.

Full host recovery stays in the same Core; capabilities are retired while unavailable. Unsettled Core file/Git operations retain their original guards and lifecycle count. Repeated recovery failures remain visible in agent.config.full and require operator intervention.

## Remote operations

full_session accepts an explicit agentId, operation and bounded input. Worker account/agent grants and Core allowed roots are always authoritative.

- Workspace: full.workspace.ensure defaults Git tasks to the exact existing registered checkout (shared), including user-created worktrees. Explicit main requires the primary checkout path; isolated provisions a Full-owned worktree and requires terminal approval. Optional expectedBranch/expectedHead guard main/shared binding; reserved Full-owned paths and branches cannot be adopted as shared. Artifact tasks use kind:artifact, mode:isolated and an existing allowed artifactRoot; read/write grants provision an owned task directory without terminal permission. Ownership and current roots are checked on every effect. read is bounded to 8 KiB; edit is a bounded create/exact-replacement batch with per-file atomicity. Ordinary Core reads/edits remain the default. No intelligence refresh is needed for a Core-first artifact.
- Desktop: a desktop-kind task can call full.desktop.windows with read/desktop_read or full.desktop.step with read/write/desktop_control. The existing enabled, supported Core desktop adapter remains authoritative. Bounded click/text/key/wait actions have durable idempotency and exclusive effect admission; they do not capture screenshots. A completed delivery does not verify an application's outcome. An unknown action stays fenced and is never automatically replayed. No action text or window titles are persisted in the task store.
- Jobs: start takes command/idempotencyKey/timeout and derives cwd from the bound workspace. status/read/cancel/reconcile use task and job identity. `full.jobs` and `full.jobs.recovery` require the signed native helper and a successful platform containment probe. Windows uses Job Objects; Linux uses the PID-namespace guard provider. Cancellation ACK is not stop confirmation.
- Core-first: ordinary Core search/read/edit/terminal calls are the default for coding at every complexity. New Full artifacts do not include the intelligence or structured verification providers. Older signed releases can still use their advertised legacy operations, and existing session metadata remains readable. Use actual test output and exit status, not a verification-plan ceremony.
- Diagnostics: snapshot projects scoped durable state and bounded activity. mode enables normal/debug/profile, with confirmed:true for opt-in captures and an optional duration. export requires confirmed:true and returns allowlisted metadata; it does not write or upload anything. Gaps, omissions, resource scope and measurement limits stay explicit.

## Recovery and limits

The sole session writer uses SQLite WAL/synchronous FULL. A separate tiny SQLite guard holds a lifetime OS lock and epochs only; it is not a second session datastore. A crashed guarded predecessor can be recovered after acquiring that lock. An unguarded legacy stale owner is never guessed dead from a PID or timeout.

Windows jobs durably reserve before launch and use atomic Job Object membership. A per-attempt exclusive launch guard fences delayed launches, and recovery observes a trusted stopped receipt or the exact named kernel Job Object. Claims release only after that proof and durable journal ACK. A restarted host never replays unknown commands; recovered verification remains unknown. Missing/corrupt/legacy proof stays fenced.

Linux jobs use the `linux-pidns-guard-v1` provider and a namespace-init identity rather than process-group enumeration. The provider must prove containment and shutdown before releasing a durable claim; it must fail closed when required kernel operations or namespace permissions are unavailable. Before acknowledging readiness, the trusted namespace init creates its own private mount namespace, disables mount propagation and mounts procfs for its PID namespace. Payload tools therefore observe their own process IDs through `/proc`; the guardian keeps its original observer `/proc` for identity and recovery checks. The helper executes the explicit command through `/bin/sh -c` inside the owned namespace, without login-shell startup files. See the provider documentation and revision-bound verification report for the exact implemented proof and executed crash/descendant tests.

The agent-wide effect reservation is process coordination, not a filesystem sandbox. External OS writers and previously detached legacy processes are not contained. macOS native job containment remains a separate implementation and platform-validation gate; no capability is inferred from having a GUI or a host process. Linux, Windows, architecture variants and GUI targets need their own recorded runtime evidence. GUI/headless availability does not imply desktop automation support.

See docs/full/integration-status.md and the revision-bound verification report for executed results, measured budgets and remaining release blockers.
