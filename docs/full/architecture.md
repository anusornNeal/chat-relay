# Full Mod boundary — API v1 (REL-43)

Core remains independently usable. Full is an optional first-party package
`@anusornneal/chat-relay-mod-full`, exact compatible Core version and OS/arch,
loaded only after explicit opt-in. Manifest validation is separate from trusted
distribution, digest verification, archive extraction and schema migration.
Do not advertise any capability until its live provider is ready. In this
integrated candidate, `remote --full --headless` supports explicitly configured
verified artifacts, authenticated session/task metadata, isolated Git provisioning,
bounded workspace reads, exact file edits and observed code intelligence/context.
Windows native terminal jobs use an authenticated, durable job journal and a
verified Job Object provider. Declared verification plans bind checks to actual
job identity, observed revision and relevant input fingerprints; authenticated
diagnostics combine scoped durable state with bounded disposable activity.
Unsupported providers fail closed. The desktop companion uses the same trusted
Core dispatcher through a fixed local command allowlist; REL-60 owns effect adapters. Arbitrary shell commands are not
filesystem-sandboxed: their agent-wide exclusive effect claim serializes Full
workspace operations and blocks known conflicting legacy effects.
No change to the existing agent protocol version or cloud connection.

## Identity and authority

All identifiers are bounded strings (1–128 ASCII identifier characters).
`taskSessionId` identifies a durable task; `requestId` identifies one transport
request; `toolCallId/activityId` are optional correlation; `jobId` identifies
a long job; `attemptId` distinguishes retries; `consumerId` identifies a
context/UI consumer; `ownerEpoch` identifies one actual producer/owner lifetime.
None are credentials. Account and agent identity, current grants, operation
scope and canonical allowed roots come from the authenticated Core broker.
Never trust caller-supplied principal, scope or root. The reference guard checks
a trusted principal/session match and delegates canonical target checks to the
real broker. Unknown/ambiguous chat association remains unassigned; no
transport ID, time, project or latest-task guessing.

## IPC and compatibility

The Full host uses inherited IPC with Core; the Core-owned presentation endpoint
uses a Windows named pipe or restricted Unix socket and per-launch random credential passed by a
private bootstrap channel, not in logs/command-line or public endpoint.
Authenticate before processing request data and bind to the owner epoch;
connection credential and session ID are distinct. Same-OS-user processes are
not an OS sandbox. Cap frames at 64 KiB **before** JSON decode; versioned frames:
`{apiVersion:1, ownerEpoch, kind:"request"|"response"|"cancel", requestId,
operation?, timeoutMs?, taskSessionId?, payload?, ok?, error?, targetRequestId?}`. Responses carry explicit ok/error; cancel uses a new requestId and distinct targetRequestId. Control deadline <=30s;
long operations return a job handle, status and cancellation use the control
lane. Reject invalid version/epoch/schema/size/permission before effects.
Operation names/capabilities are bounded `full.*` values; use intersection of
manifest and actual provider capabilities, not manifest alone. No arbitrary
dynamic import from caller-supplied path. Lifecycle initialize/start/stop/dispose
are idempotent per runtime instance; failed Full startup never stops Lite,
but explicit Full operations must not fall back to Lite. Runtime/GUI restart
does not spawn a second cloud runner. Explicit companion reopen uses the existing
local runner ownership endpoint with a separate private control secret; the public
liveness reply never exposes that secret. Account, active artifact version and
current grants remain bound to the existing Core. The bounded command joins one
in-flight open and cannot reconfigure or take over the runner. Core forwards it
through inherited parent IPC, and the companion reuses its host epoch, private
presentation endpoint and selection state. Replacement GUI binary bytes are
rejected before relaunch. REL-46 owns actual IPC, REL-47 admission.

## State, events, recovery and durability

Tool accepted/completed describes the request (launch ACK is not job success).
Job accepted/running/cancel-requested/exited/cancelled/outcome-unknown have
separate job/attempt/epoch and ordered sequence; exit 0 without signal is a
successful job, not automatically requirement coverage. Unknown side effects
must reconcile using actual process/operation evidence, never automatic replay.
Cancellation ACK is not stop confirmation. Resource ownership persists until
the old writer is confirmed stopped. REL-47 handles live process claims;
REL-48 owns the single durable session writer/migrations and reconciliation.

Use one SQLite owner (REL-48), short transactions, WAL with synchronous=FULL
for critical commits, assuming supported local filesystem/storage sync semantics.
A critical ACK follows committed transaction, never an in-memory enqueue.
Document platform power-loss limits and test process-crash/disk failure;
do not guarantee physical storage durability beyond verified storage behavior.
A separate ownership-only SQLite guard retains an EXCLUSIVE OS lock. Its exact
active/pending epoch pair permits guarded crash-owner recovery; legacy stale
owners remain fenced. Windows native jobs additionally use durable per-attempt
launch guards and named Job Objects. Only actual tree-stop proof plus durable
journal ACK releases claims. Full host restart preserves Core and unrelated jobs;
old Core-backed requests must settle before replacement. GUI authentication is
fresh for explicit commands, demand-cached for reads and never stored in JS.
Workspace binding intent pending/ready/failed; Git work outside transaction;
reconcile partial creation. Workspace scope explicitly isolated/shared/main.
Artifact tasks bind an owned directory under an explicitly allowed artifact root;
provisioning needs read/write, not terminal. Revalidate the canonical root and
ownership marker before effects; reject aliases into existing managed workspaces.
Artifact context records metadata and acknowledgements, without claiming code
index or verification coverage. Plain native jobs can use the bound directory.
Resource reservations may span job lifetime; locks/transactions may not.

Desktop tasks route through Core's existing DesktopManager and require current
read/desktop_read or read/write/desktop_control grants. Bounded input holds an
agent-wide exclusive effect claim. Commit per-request intent and claims before
input; persist only identity, fingerprint and delivery state, never action text.
A successful adapter receipt proves input delivery, not application success.
Unknown delivery remains fenced and is never replayed. An exact same-Core
receipt can release its original quarantined lease only after durable settlement;
Full host exit alone cannot prove that an operating-system input had no effect.
Historical receipts survive later actions and host restart.

Optional activity events: version, producerEpoch, sequence, type, at, requestId,
optional correlation/action/job/task/outcome fields. Source must be a verified
producer; no raw tool args, output, secrets or paths in default projection.
Bounded ring (default 256), one in-flight batch, gap + cursor when history lost.
Consumer reads canonical snapshot on epoch/gap; separate cursor per consumer.
Never depend on lossy events for checkpoint/evidence/ownership ACK. Tool
response does not await subscriber. Lite doesn't instantiate an event buffer,
start a timer or make a new DO request for this extension.

## Shared revision and evidence

Use `{workspaceId, generation, fingerprint, coverage}` revision references,
where fingerprint is an algorithm-qualified digest of relevant current inputs
including dirty/untracked files, config, dependency/toolchain inputs when
applicable; coverage complete/partial/unknown. Generation alone, branch name
or commit SHA cannot prove freshness. Store requirement/check evidence as
`{evidenceId, taskSessionId, checkId, revision, kind, outcome, sourceRef,
observedAt}`. Kinds distinguish automated/manual/static/user-attested;
outcomes pass/fail/blocked/not-run/stale/unknown. A PASS needs actual suitable
evidence. Unknown input impact invalidates conservatively. Context packs
include provenance and bounded omissions; delivered is not retained. Snapshot
and delta cursors include consumer identity + source generation. Code/index
generation publish atomically; untrusted Learn text is not authority.

## Ownership and handoff

The executable reference contracts are in packages/full-contracts and
agent/full-bridge. They are scaffolding, not live Full features. REL-45 validates
and loads actual artifacts; REL-46 starts authenticated Full process; REL-47
owns resource admission; REL-48 owns persistence; REL-49 owns workspace binding;
REL-50 owns task state; REL-52/53 own index/graph; REL-55/56 consume evidence;
REL-60 integrates adapters and validates end-to-end. Core worker correlation
hooks are opt-in during this foundation; automatic negotiated delivery, real
broker policy checks and live auth/IPC tests are integration work, not implied
by fixtures. No extra package dependencies, cloud DO calls, automatic Full
downloads or processes in Lite.
