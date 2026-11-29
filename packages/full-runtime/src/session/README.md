# Full session repository (REL-48)

Use `openSessionStore({directory, ownerEpoch, recoverPrevious?})` in the isolated Full host. Directory must be an absolute private local state directory resolved by the trusted host; same-user processes are not an OS sandbox. Never pass untrusted principal, binding or root paths directly from an IPC frame.

## Durable authority

- Uses built-in node:sqlite, database application id CRFM, schema 2 (staged v1 initial schema, additive v2 consumer/index migration), WAL, synchronous FULL, foreign keys, 500 ms busy timeout.
- Synchronous short BEGIN IMMEDIATE transactions serialized by one Full writer. Owner epoch is checked inside writes; only a trusted supervisor can recover an exact prior epoch after confirmed owner shutdown. No PID/timeout-only reclaim. A database fence cannot stop an arbitrary OS process; the scheduler must reconcile actual writers before resource handover.
- Create, checkpoint, bindings, claims, job journal and consumer ACK return after COMMIT. On restart/close, uncertain jobs become outcome-unknown; reserved resources quarantine. No automatic replay or release. Process-crash durability tested; physical power-loss durability depends on filesystem/storage honoring SQLite sync semantics, unverified across platforms.
- No reset on corruption/unknown application id/newer schema. Schema errors require explicit recovery; REL-45 must inspect schema before activation. Page quota failures do not acknowledge writes.

## Repository API (trusted broker supplies principal and normalized grants)

- ensure: account+agent scoped, explicit taskSessionId or verified binding, idempotency key; title/project are hints, never implicit resume. Explicit resume returns terminal session read-only; explicit new-attempt links a distinct task. Multiple verified chats can bind one explicit task.
- checkpoint: optimistic expectedRevision, structured allowlisted requirements, decisions, changedFiles, outcomes, evidence, blockers, summary and nextSteps. Narrative is not evidence. A closed session cannot accept further checkpoints or new jobs. Terminal status refuses unresolved job or resource records.
- setWorkspace: pending/ready/failed intent, immutable ready identity/branch/root metadata, revision CAS; Git provisioning and root permission checks belong to REL-49, not this DB. rootRef is metadata, not authority.
- setClaim: persist canonical resource reservations/epochs from REL-47, no second scheduler. Conflicting durable claims reject; quarantined claims cannot return directly to reserved, and release is not proof of process exit. Reconciliation is required before new attempt.
- registerJob/getJob/cancellationTarget/recordJobEvent: scoped durable job handles and trusted producer reducer; cancellationTarget does not execute cancellation. Actual job control is REL-46/47. Unknown outcome is never replayed.
- appendHistory: allowlisted event metadata, bounded batch and retention, dedupe retained producer sequences, explicit gaps; no raw args/output. snapshot: full durable facts and bounded job/claim/history projection, provenance, cursor bound to task+consumer+epoch+revision. Omitted jobs/claims available from scoped listJobs/listClaims. Delivery ACK does not imply model retention.
- deleteSession: explicit broker-confirmed logical deletion only for terminal sessions without unresolved jobs/claims; cascades local rows, never deletes workspace or Git files. Bounded snapshot and paged job/claim listings provide structured export; a production user-facing export/deletion adapter remains integration work. Logical deletion is not forensic erasure of WAL, free pages or backups.
- Redaction is defense in depth, not detection of every possible secret. Trusted broker must exclude raw transcripts, raw commands, sensitive paths/credentials and arbitrary outputs before persistence.

## Evidence and limitations

`node --test test/full-session/*.test.mjs`: actual isolated temporary SQLite fixtures including crash, staged migration, schema rejection, page quota, scope, concurrency, history, checkpoint and resource safeguards. Node v24.16.0, SQLite 3.53.0 on Windows x64; supported Node release/OS matrix and live authenticated Full provider still required. No production user history accessed, no new Lite dependency. The store is a foundation API; it does not prove real broker, workspace or runtime integration.
