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

## Release gates still open
- Remote metadata now works on a local Worker. Remote workspace/index/effect providers remain fail-closed until real Core admission, path policy, durable process containment and recovery are integrated. Production Worker has not been deployed.
- Native Windows GUI build, IPC refresh and normal shutdown passed; seven-process working set was 358871040 bytes and private memory 184938496 bytes, exceeding the provisional 150 MB budget. Review and optimize before release.
- Cross-platform CI, signed production distribution and live production end-to-end performance/quota comparison remain pending. Windows x64 supported Node baseline passed.
- REL-59 unsigned candidate.2 artifacts passed test-trust installation but predate schema 3 and are not final integrated release artifacts.
- No merge to main, push, deployment or publish performed. Local implementation is not a release approval.
