# REL-60 integration status — 2026-11-30

## Implemented and verified locally
- Durable workspace revision authority (SQLite schema 3), CAS publication and restart continuity.
- Local composition of task runtime, workspace file index, symbol graph, impact analysis, context handoff and verification, bound to the authorized workspace and trusted admission provider.
- Integrated regression uses actual isolated Git worktree, Core scheduler, SQLite store, TypeScript parser and trusted fixture Node process evidence. It checks restart, main isolation, cross-consumer context and evidence invalidation.
- Full suite: 100/100 passed across 20 test files, 10.836 seconds. Integrated case: 1.919 seconds.
- Targeted Lite suite: 41/41 passed across six test files, 3.478 seconds. npm pack dry-run: 44 files, 118215 bytes; no Full runtime/native dependencies included. Wrangler deploy dry-run bundled successfully (no deployment).
- Local Node 24.16.0 is below the declared supported Node 24.22.1 baseline; npm warned about engine compatibility. No check script exists; Wrangler bundling is not a standalone TypeScript type check.

## Remote session integration (2026-11-30, follow-up)
- Worker exposes only nine explicit session/task metadata operations via MCP full_session and direct relay. Authenticated ACL creates principal; caller cannot submit identity, evidence, jobs, roots or internal full.invoke. Existing session-bound legacy effects remain fail-closed.
- Explicit --full --headless resolves a locally pinned signed artifact and starts exactly one supervised SQLite host. GUI and automatic Full upgrade remain blocked. Local operator configuration is not production key provisioning.
- Supported Node 24.22.1 installed in ignored build workspace without replacing global Node. Full regressions 102/102; targeted Lite regressions 58/58. Worker dry-run passed; Lite pack 47 files / 124200 bytes, no Full runtime or GUI.
- Local Worker + actual CLI + signed candidate using ephemeral test trust: session creation/idempotency/ambiguity, concurrent CAS, per-account ACL, scope denial, consumer ACK/gap, MCP principal, legacy unscoped read, explicit scoped effect rejection and restart continuity passed.
- Initial forced Windows parent termination did not release store ownership; retained stale fixture rather than bypassing fencing. Managed IPC disconnect now requests bounded graceful drain; repeated E2E confirmed clean exit and released store owner. Arbitrary process crash is still not a clean shutdown.
- Schema 3 headless test candidate 23988736 bytes. Built from staged worktree for testing; not a signed production release.

## Remote read-only workspace integration
- Core loads the verified first-party workspace service, owns Git/path validation and resource admission, and uses private inherited IPC for SQLite CAS. No duplicate store or scheduler in the host.
- Local Worker E2E passed explicit main/shared/non-code binding, repeat ensure, scoped read, cross-account denial, traversal, Git metadata, oversized-file and junction escape denial, outside-root and isolated-mode denial, private IPC operation rejection and read after restart. Clean shutdown/owner release confirmed (exit 0).
- Windows x64 Node 24.22.1: 102/102 Full tests, 58/58 targeted Lite tests, no-quota regression, Worker dry-run and signed-fixture candidate closure passed. Schema 3 candidate.4 headless archive: 23992320 bytes, unsigned test candidate (staged source). Cross-platform remote headless CI matrix added but not executed remotely.
- Scope decision: only read-only attachments, not isolated provisioning or scoped mutation/terminal. Claims cannot provide OS-level containment against unscoped legacy/external writers. File fingerprint is partial observed evidence only.

## Remote isolated workspace and intelligence integration
- Git workspace ensure defaults to isolated; explicit main/shared remain available. Isolated provisioning requires current read/write/terminal grants and local terminal opt-in because Git checkout can invoke configured filters. Core validates paths, reserves resources and persists intent through the sole SQLite host before provisioning. Managed worktree roots cannot be attached through the shared mode. Ready worktrees are inspected rather than recreated.
- Verified headless host now provides explicit index refresh, lexical search, symbol lookup, dependency traversal, impact analysis and context pack/ACK through the authenticated remote session boundary. Three bounded disposable engine caches, one observed baseline per engine lifetime, explicit refresh after external edits, and no implicit cloud/index polling. Scope, revision, coverage and provenance remain explicit. Non-code sessions support metadata context without a Git index.
- Full broker dispatch avoids nested scheduler permits and counts active requests for drain; host cancellation retains admission until settlement or quarantines unknown settlement. Graceful shutdown drains active host requests before closing the store. This is not terminal containment.
- Windows x64 Node 24.22.1: Full 102/102, targeted Core 58/58, no-quota regression and Wrangler dry-run passed. Candidate.5 headless archive 24007680 bytes; ephemeral fixture trust installation passed. Real loopback Worker -> CLI -> installed supervised host passed default isolated provisioning, repeat ensure, cross-owner/terminal-grant denial, source search/symbol/dependency queries, context ACK/delta and consumer isolation, impact after fixture-only external edit, sensitive-file exclusion, restart and durable revision continuity. Remote smoke exit 0 with clean runner shutdown and released store owner. No production signing or deployment.

## Release gates still open
- Scoped file mutation and terminal/jobs remain fail-closed; durable process containment and recovery, remote verification evidence/job adapter and diagnostics projection are still outstanding. Legacy unscoped writers and OS-level external changes are not governed by Full claims. Index snapshots are observations, not atomic filesystem snapshots. Production Worker has not been deployed.
- Native Windows GUI build, IPC refresh and normal shutdown previously passed; seven-process working set was 358871040 bytes and private memory 184938496 bytes, exceeding the provisional 150 MB budget. User explicitly deferred GUI work and memory optimization for the functional preview; production GUI authorization/live projection and eventual resource budget remain separate gates.
- Cross-platform CI, signed production distribution and live production end-to-end performance/quota comparison remain pending. Windows x64 supported Node baseline passed.
- REL-59 unsigned candidate.2 artifacts passed test-trust installation but predate schema 3 and are not final integrated release artifacts.
- No merge to main, push, deployment or publish performed. Local implementation is not a release approval.
