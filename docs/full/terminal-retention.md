# Terminal replay retention and desktop worker lifecycle

## Retention contract

Legacy terminal sessions retain at most **128 completed sessions** and **4,194,304 captured JavaScript characters across completed sessions**, whichever limit is reached first. The existing **30-minute completed-session TTL** remains unchanged. Capacity eviction removes the oldest completed session first; access does not renew its TTL or move it to the back of the queue.

This makes high-turnover replay storage predictable. A caller should collect output while it is needed: completed output can be evicted before 30 minutes, including unread output, when later completed captures consume the capacity. An evicted handle returns the existing same-process `session_not_found` response. Restarted-process handles retain the existing epoch-mismatch response. The policy is exposed as `terminalContinuity.completedSessionRetention`.

The character limit is a logical payload limit. Four million UTF-16 code units can require about eight MiB of string storage, plus objects and runtime overhead; it is not a whole-agent RAM guarantee.

The existing limit of eight open terminal sessions now includes a root process whose output pipes are still draining. Root `exit` continues to set the terminal status to `exited`; `outputDraining` distinguishes its remaining I/O lifetime until actual child `close`. Running `activeSessions` retains its definition; `drainingSessions` is reported separately. Lifecycle drain/restart/upgrade and admission of Full jobs account for draining sessions so they cannot race final output.

Capture listeners and the session's process reference are released only after `close`. Final stdout/stderr arriving after root exit remains available. Explicit bounded wait-on-output also waits through pipe drain and wakes at final close. Already admitted waiting readers snapshot their captured page before retention cleanup, including when a long-draining root has passed its replay TTL. New reads continue to follow the unchanged TTL. Running and draining captures are never evicted by retention pressure.

An inherited pipe can remain open after its root exits. An **explicit `terminal_kill` on an exited, draining legacy session** abandons the agent's remaining stdin/stdout/stderr capture handles without signalling that exited PID. It preserves already captured output and returns `captureAbandoned: true`, `outputIncomplete: true`, and `descendantState: "unknown"`. These fields remain on full/compact reads and observability. `outputDraining` remains true until actual child `close` releases the slot; there is no automatic timeout-based abandonment. This is capture recovery, not proof of descendant termination. Full-owned sessions reject the legacy operation before any stream disposal.

Stdin errors while capture is attached are reported as `inputError`. A session-free error sink remains after close so pending EPIPE callbacks cannot crash the agent or retain the session's output buffer. A successful input write still means submission to the pipe, not proof that a command or external effect completed.

## Full ownership boundary

The count/character policy applies to completed **legacy** sessions. The compatibility `TerminalManager.startOwned` path is excluded from these capacity limits and retains its pre-existing TTL/authorization/reconciliation semantics. Retention cleanup releases no resource claim and never treats root exit as proof that arbitrary descendants stopped.

Current production Full jobs use `full-job-broker.mjs` and the native containment provider rather than `TerminalManager.startOwned`. Their separate completed-output cache was already capped at 16 jobs and 15 minutes; this change leaves that ownership model intact. No new indefinitely pinned compatibility cache is introduced.

## Windows desktop worker generations

Each persistent desktop worker owns its own pending requests and readline parser. Delayed close/error callbacks from a retired child cannot clear a replacement process or settle its requests. Explicit close settles old pending calls and clears their timers. Failed spawn and pipe errors settle promptly even if no `exit` event follows.

A normal worker exit allows its pipes to reach `close` before unresolved requests fail, preserving a final reply that arrives after process exit. Malformed or unrelated replies are ignored. A timeout remains an unknown-delivery failure; neither timeout, process failure nor generation replacement replays input. Full desktop operations keep their existing quarantine behavior for unsuccessful or uncertain delivery.

## Verification scope

Focused regressions are in `test/terminal-retention.test.mjs`, `test/terminal-capture-drain.test.mjs`, and `test/windows-desktop-runner.test.mjs`. They cover count/character pressure, completion ordering, TTL, active and Full-owned preservation, exit-to-close output drain, lifecycle restart gating, explicit legacy capture abandonment and compact flags, late EPIPE, failed spawn, old-generation callbacks, broken stdin, final replies, and timeout without replay. The controlled child fixture makes no native-process or containment claim.

The separate inherited-pipe test launches a real Node root and its fixture-owned descendant. On Windows, the fixture descendant is explicitly detached to survive libuv's default kill-on-parent-exit behavior; stdout/stderr remain inherited to exercise the actual pipe lifetime. It verifies that explicit capture disposal closes the agent's handles while the descendant is still alive. Cleanup uses a private stop file and a bounded fixture watchdog, never a stale PID termination request. This verifies ordinary pipe lifetime on the executing OS; it is not Windows Job Object containment or descendant-tree cancellation coverage.

`test/terminal-retention-benchmark.mjs` can run unchanged against either revision's terminal manager in a fresh Node process. It injects identical already-closed captures and exercises actual retention/replay paths. It records source hash and deterministic retained data counts, with incidental heap/RSS/CPU observations. It does not measure real child launch, I/O throughput, whole-agent memory, or sustained idle CPU.

Actual verification results are recorded in the optimization verification report after the shared final batch.
