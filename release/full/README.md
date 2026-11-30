# Full candidate packaging and activation

Full is an optional first-party artifact. Lite keeps its npm whitelist and does not download or start Full, native jobs or GUI processes. The archive is a deterministic POSIX ustar regular-file archive; the loader verifies a pinned Ed25519 manifest, exact Core/API/OS/architecture compatibility, archive digest and SQLite schema before activation.

## Build and verify

From the repository root, using a supported Node version and Rust on Windows:

```text
npm ci --prefix apps/full-desktop
npm run build --prefix apps/full-desktop
cargo build --release --locked --manifest-path apps/full-desktop/src-tauri/Cargo.toml
node scripts/full-packaging/pack.mjs --output .workspace/full-candidates --version 0.0.0-candidate.8 --mode headless
node scripts/full-packaging/pack.mjs --output .workspace/full-candidates --version 0.0.0-candidate.8 --mode gui --binary <built executable>
node scripts/full-packaging/smoke.mjs <candidate directory>
node scripts/full-packaging/remote-smoke.mjs <headless candidate directory>
node scripts/full-packaging/native-smoke.mjs <built executable>
node scripts/full-packaging/performance.mjs <headless candidate> --gui <gui candidate> --runtime-root <short project-owned directory> --output <report.json>
```

The performance fixture accepts `--runtime-root` to place disposable state/cache files under a short project-owned path, such as the project `.workspace/builds` directory, when the checkout is deeply nested. It uses the same real CLI and artifacts. Each measured runner must exit cleanly, release its store owner and leave no observed process identity alive; GUI rows additionally require the same named GUI process at readiness and both idle boundaries. Cleanup observations and budget misses/unknowns are reported separately. Default measurement is 5 seconds of idle time and 40 requests per route.

The packer copies tracked runtime/contracts into a private stage, installs the exact parser lockfile without lifecycle scripts, and compiles the Windows helper from that staged source. It refuses source changes during packaging and records the exact source fingerprint and binary digests. The separately built GUI is explicitly marked as requiring source/build evidence; a binary hash does not prove how it was built. Windows uses native Win32 controls without WebView2. macOS uses Tauri/WKWebView and Linux uses Tauri/GTK 3/WebKitGTK 4.1.

The matrix workflow builds on actual OS/architecture runners, verifies target headers, exercises the installed closure and attempts the native GUI smoke (Linux uses Xvfb). A workflow definition is not a passed CI run. Native platform signing/notarization, unavailable OS runners and public distribution remain separate release gates.

## Explicit signing

```text
node scripts/full-packaging/sign.mjs --candidate <candidate> --key-file <protected Ed25519 private key> --key-id <trusted ID> --expected-commit <reviewed commit> --output <new release directory>
```

Signing is offline and does not publish. It refuses dirty candidates, mismatched archive/metadata, and runtime/contracts that differ from the expected immutable Git tree. Clean packaging reads Git blob bytes so checkout line-ending conversion cannot change the signed source; review candidates from a dirty tree remain explicitly dirty. The output contains manifest.json, artifact.tar and the public key only. It does not certify the external GUI build, native platform signing or product QA. Test smoke uses ephemeral in-memory trust; never provision those test keys for real users.

## Activation and updates

Place operator-controlled full-release.json in CHAT_RELAY_HOME (or the normal CLI config directory). It supports:

- headlessVersion and optional guiVersion: exact mode-specific versions, without mutable aliases.
- trustedKeys: key ID to Ed25519 public PEM.
- sourceDirectory: local directory with manifest.json and artifact.tar, or sourceUrl: explicitly configured HTTPS directory.
- Optional guiSourceDirectory or guiSourceUrl override the GUI source.

A selected mode cannot have both local and HTTPS sources. URLs cannot carry credentials, query strings or fragments; redirects and cookies are disabled. The archive GET starts only after manifest signature/version/schema validation. Downloads are bounded and cancellable. A verified compatible cache is selected before contacting the release source.

Run remote --full --headless for the headless host, or remote --full for the configured desktop companion. Missing/unsupported artifacts and schema downgrade fail explicitly. Change the pin and restart after draining work to activate an update. Never hot-replace a live host or silently downgrade to Lite. Full mode does not automatically upgrade itself.

## GUI authority and lifetime

The CLI validates the signed-in identity and this agent's grants. The GUI receives only a private named-pipe/domain-socket bootstrap; it cannot access server credentials or generic Core calls. Its typed commands support session create/resume/new-attempt, explicit workspace choice, bounded output and cancellation. Each GUI command checks fresh grants through private Core-to-CLI IPC; demand-driven reads refresh authority at most every five seconds, with no idle polling. Scope reductions take effect, stale concurrent auth replies fail closed, and timeouts cannot authorize a late effect. These explicit GUI auth checks are separate from the existing remote-tool path, which adds no per-tool DO requests.

Only the existing Core dispatcher/scheduler owns effects. GUI close/crash does not stop jobs, the host or the cloud connection. With a GUI-enabled runner already active, repeat `remote --full` using the same configuration to reopen the companion on that Core. An already-open window returns an explicit acknowledgement without creating another window or claiming foreground focus. The private owner handoff binds account and artifact version, uses a separate control secret and rechecks current grants through Core. It cannot switch an active headless/older runner into GUI mode, change roots, or activate a different artifact version; drain and stop before those changes. Concurrent headless launches remain defined ownership conflicts.

Full host recovery stays in the same Core; capabilities are retired while unavailable. Unsettled Core file/Git operations retain their original guards and lifecycle count. Repeated recovery failures remain visible in agent.config.full and require operator intervention.

## Remote operations

full_session accepts an explicit agentId, operation and bounded input. Worker account/agent grants and Core allowed roots are always authoritative.

- Workspace: full.workspace.ensure defaults Git tasks to an isolated worktree and requires terminal approval for checkout. Explicit main/shared modes are supported. Artifact tasks use kind:artifact, mode:isolated and an existing allowed artifactRoot; read/write grants provision an owned task directory without terminal permission. Ownership and current roots are checked on every effect. read is bounded to 8 KiB; edit is a bounded create/exact-replacement batch with per-file atomicity. Refresh code intelligence after Git-workspace edits. Artifact context/acknowledgement is metadata-only and code verification stays unavailable.
- Desktop: a desktop-kind task can call full.desktop.windows with read/desktop_read or full.desktop.step with read/write/desktop_control. The existing enabled, supported Core desktop adapter remains authoritative. Bounded click/text/key/wait actions have durable idempotency and exclusive effect admission; they do not capture screenshots. A completed delivery does not verify an application's outcome. An unknown action stays fenced and is never automatically replayed. No action text or window titles are persisted in the task store.
- Jobs: start takes command/idempotencyKey/timeout and derives cwd from the bound workspace. status/read/cancel/reconcile use task and job identity. Windows full.jobs.recovery requires the signed native recovery provider. Cancellation ACK is not stop confirmation.
- Intelligence: refresh/search/symbols/dependencies/impact/context/acknowledge share revisions. External edits require refresh; lexical/static graph results do not prove semantic coverage.
- Verification: plan declares requirements/checks/input paths and implementation/static-review readiness. start may bind verificationCheckId; record consumes actual durable job identity, and assess re-observes inputs. A successful process exit is not automatically requirement coverage.
- Diagnostics: snapshot projects scoped durable state and bounded activity. mode enables normal/debug/profile, with confirmed:true for opt-in captures and an optional duration. export requires confirmed:true and returns allowlisted metadata; it does not write or upload anything. Gaps, omissions, resource scope and measurement limits stay explicit.

## Recovery and limits

The sole session writer uses SQLite WAL/synchronous FULL. A separate tiny SQLite guard holds a lifetime OS lock and epochs only; it is not a second session datastore. A crashed guarded predecessor can be recovered after acquiring that lock. An unguarded legacy stale owner is never guessed dead from a PID or timeout.

Windows jobs durably reserve before launch and use atomic Job Object membership. A per-attempt exclusive launch guard fences delayed launches, and recovery observes a trusted stopped receipt or the exact named kernel Job Object. Claims release only after that proof and durable journal ACK. A restarted host never replays unknown commands; recovered verification remains unknown. Missing/corrupt/legacy proof stays fenced.

The agent-wide effect reservation is process coordination, not a filesystem sandbox. External OS writers and previously detached legacy processes are not contained. Other OS native job providers remain unavailable until a trustworthy containment provider is implemented and tested. GUI/headless availability does not imply desktop automation support.

See docs/full/integration-status.md and the revision-bound verification report for executed results, measured budgets and remaining release blockers.
