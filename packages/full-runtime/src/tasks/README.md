# Task Runtime (REL-50)

`createTaskRuntime` is an adaptive task view and mutation API over the REL-48 session store. Optional phase and plan are separate from execution state and session status. Every plan/facts mutation uses the caller's expected checkpoint revision. Plan revisions retain the latest 16 reasons and do not discard steps with activity/evidence. Trivial/non-code work may have no phase/steps.

## Execution projection

| Durable job state | Task step state |
| --- | --- |
| accepted | pending |
| running | running |
| cancel-requested | cancel-requested |
| exited, exitCode 0 without signal | completed |
| exited, nonzero or signal | failed |
| cancelled (confirmed) | cancelled |
| outcome-unknown or attempt mismatch | unknown |

Trusted job events are persisted/reduced by the session store. The task view derives current outcomes from actual jobs, including after restart, without an additional per-event checkpoint. Narratives are explicitly labeled and cannot overwrite job outcomes. A separate evidence provider can attach structurally valid observed evidence; this does not establish authenticity or complete coverage. The coverage/QA view intentionally reports not-assessed pending REL-56.

Cancellation delegates to the trusted job broker, never releases a claim, and never synthesizes an exit. Closing a session requires the store's unresolved job/claim gate; completed status also requires no unresolved plan steps. Flowly references are optional observed metadata with an explicit freshness status; there are no board writes or mandatory network calls.

`node --test test/full-task-runtime/*.test.mjs` uses the real SQLite store with deterministic producer events. Real host/resource cancellation and containment integration remain REL-60 obligations. Trusted adapters must enforce scopes, producer authority and evidence provenance before exposing operations; callers must not supply their own authenticated principal or producer proof.
