# Full Mod boundary — API v1 (REL-43)

> Historical integrated architecture. New Core-first artifacts retain sessions, workspace safety, monitoring and optional native jobs, but omit intelligence and structured verification providers. Legacy protocol and stored metadata remain compatible.

Core remains independently usable. Full is an optional first-party package
`@anusornneal/chat-relay-mod-full`, exact compatible Core version and OS/arch,
loaded only after explicit opt-in. Manifest validation is separate from trusted
distribution, digest verification, archive extraction and schema migration.
Do not advertise any capability until its live provider is ready. In this
integrated candidate, `remote --full --headless` supports explicitly configured
verified artifacts, authenticated session/task metadata, isolated Git provisioning,
bounded workspace reads, exact file edits and observed code intelligence/context.
Windows and Linux native terminal jobs use an authenticated, durable job journal.
Windows uses Job Object containment; Linux uses an owned PID namespace, a separate
PID 1 and pidfd-verified stop/recovery. Actual provider readiness is probed before
advertising either capability. Declared verification plans bind checks to actual
job identity, observed revision and relevant input fingerprints; authenticated
diagnostics combine scoped durable state with bounded disposable activity.
Unsupported providers fail closed. The desktop companion uses the same trusted
Core dispatcher through a fixed local command allowlist; REL-60 owns effect adapters. Arbitrary shell commands are not
filesystem-sandboxed: their agent-wide exclusive effect claim serializes Full
workspace operations and blocks known conflicting legacy effects.
No change to the existing agent protocol version or cloud connection.

## Session export and explicit logical deletion

The optional `full.sessions.lifecycle` capability adds `full.session.export` and
`full.session.delete`. It does not extend the original mandatory session operation
set or imply support from an older signed artifact. Core advertises it only when
both live host operations are available. Authenticated account/agent scope remains
server-owned; callers cannot supply a principal, root or authority override.

Export requires read scope and explicit confirmation. It returns all retained
public session, workspace/revision, job, claim and history records in bounded
pages: at most 64 items and 49,152 UTF-8 JSON bytes per response. Signed cursors bind
the authenticated scope, owner epoch, deterministic content fingerprint, section
and offset. Every page rechecks ownership and content, including job/claim/history
changes that do not advance the session revision. The export identifies retained
counts and pruned history. Public snapshot/export projections omit private roots,
launch/recovery data, internal deduplication keys, raw job output, workspace file
contents, context deliveries and database/WAL/backups. This is a public metadata
export, not a database backup or exact-token budget.

Deletion requires read/write scope, explicit confirmation, a current session
revision and a completed or cancelled session. Terminal permission is not required.
Core fences new operations for that exact authenticated session and refuses deletion
while an operation, job start, live/held job or scheduler claim remains active.
The host refuses active scoped intelligence work, closes only that session's idle
engines and repeats ownership, revision, terminal-state, settled-job and
released-claim checks inside the final SQLite transaction. A stale precheck never
authorizes a later commit. An unconfirmed host settlement fails closed.

Only the committed logical-delete ACK permits Core to forget that session's
retained output, diagnostics and presentation activity. Other sessions, successor
history references and workspace files remain intact. The operation does not
cancel work, steal/release leases or promise forensic erasure of WAL/free pages
or backups. A lost ACK is not reconstructed as a successful retry.

The companion clears selected detail, retained output, saved selection and
session-bound form state only after the current authenticated detail lookup reports
the requested session unavailable. Absence from a paginated list does not imply
deletion. Snapshot/output generations fence stale responses; physical transport
permits remain held until actual settlement, with one coalesced snapshot refresh.
Both the shared model and native renderer preserve this separation. Export/delete
are public MCP operations; the GUI observes their results through the existing
authorized presentation channel.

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
not an OS sandbox. The presentation stream caps each 64 KiB frame before JSON
decode. Trusted inherited Core/Full IPC uses Node JSON serialization, then checks
message size/schema in the received-message callback before dispatch; that path
does not claim a receiver-side byte-frame guard before deserialization. API v1
messages carry:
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

The opted-in CLI performs Full artifact preparation in one fixed short-lived
first-party child before starting Core. That child uses the unchanged signed
manifest, target/schema, complete archive and extracted-cache validators. It
receives bounded target, source and public trust data through private inherited
IPC, without the parent configuration, account principal or Relay credentials.
Its 64 KiB schema/size check runs after Node deserialization. The parent accepts
only a validated result followed by actual aggregate child close with status 0,
then reconstructs the entrypoint under the canonical cache. GUI authority is
checked before preparation, and cancellation is checked again after canonical
path resolution. Preparation has a 120-second deadline and a bounded five-second
stop-confirmation deadline. Kill leaves IPC open for EOF/close accounting;
unconfirmed shutdown rejects activation. Explicit proxy/CA environment and
accepted direct transport flags are forwarded, but arbitrary NODE_OPTIONS and
preloads are excluded.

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
launch guards and named Job Objects. Linux uses an owned user/PID/private mount namespace and private procfs. The
namespace init remains a trusted reaper; the payload is never PID 1. Its durable
owner-only guard binds boot ID, namespace identity and process start ticks. A
pidfd opened before identity validation binds termination to that kernel object;
recovery never signals a rediscovered numeric PID. Namespace-init exit stops and
reaps double-forked/setsid descendants. Hosts that deny these prerequisites fail
closed, and the linked libc remains an explicit packaging dependency.

Only actual tree-stop proof plus durable
journal ACK releases claims. A trusted stopped tree may settle as `outcome-unknown` with `stopConfirmed=true`:
claims can release while task/verification outcome stays unknown. That flag is
accepted only from the authenticated provider path, never caller-supplied public
job events; no fabricated exit code or automatic success is introduced.
Full host restart preserves Core and unrelated jobs;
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

Parser timeout, abort and final disposal share one termination promise. Core
keeps the operation's admission reservation until the real parser Worker exits;
a second close call cannot prematurely release it. Coalesced callers share the
same Worker lifetime, and a failed or cancelled parse never publishes a newer
graph generation.

## Ownership and handoff

The executable contracts in packages/full-contracts and agent/full-bridge are
used by the integrated opt-in runtime. REL-45 verifies and installs actual
artifacts; REL-46 supervises the authenticated Full host; REL-47 admits
resource claims; REL-48 persists durable state; REL-49/50 bind workspaces and
tasks; REL-52/53 provide scoped index/graph; REL-55/56 compose context and
verification evidence. REL-60 connects these to real Core workspace, terminal
and desktop adapters. Negotiated event delivery, broker policy, inherited IPC
and the installed MCP path have actual Windows integration evidence.

Capability claims remain provider-specific. Windows x64 Job Object and Linux x64
namespace/pidfd containment have actual native evidence. Linux packaged install,
Linux arm64 and Windows arm64 still require target evidence. macOS owned-job
containment/recovery remains unavailable and its capability is not advertised.
These are separate open requirements, not a reduction of the intended target
matrix. REL-61 uses the Tauri/Svelte presentation on Windows as well as the other
targets. X disposes the window/WebView while the native tray and Core ownership
continue; other targets still need their own native build and lifecycle evidence. See platform-matrix.md and p0-verification.md
for exact scope and source provenance. Lite starts no Full process, loads no
Full runtime/native package, performs no automatic Full download and gains no
new per-tool cloud polling.

## Presentation and transport constraints

Task selection is explicit. Meaningful titles are preserved without ID or hash
prefixes; missing titles display `Untitled session`. Bounded project/time metadata
helps distinguish rows, and Details offers the exact task ID with a copy action. Unassigned tasks are
never silently adopted by project/title/time. Scope or authority changes clear
private output and metadata; selection generations fence delayed snapshots,
output and cancellation notices, including repeated task IDs. A definitive
operation ACK still reaches cleanup even when its notice no longer belongs to
the current selection. Offline cached state is visibly stale; denied authority
clears private cache. Output and lazy read-only Git diffs are bounded to 12,000
characters with explicit truncation and intact surrogate pairs. Scoped view state
stores only selection, tab and scroll metadata. UI reads are cancelled when their
window is destroyed; a confirmed graceful Quit request continues independently. Delivery, native tree stop and
semantic success remain distinct states.

Windows Core uses explicit UTF-8 pipe readers/writers and streaming terminal
decoders. PowerShell startup transports an ASCII command containing a base64
script block, preserving persistent scope and raw interactive input while
avoiding redirected EncodedCommand CLIXML behavior. Native-child stdin and
Thai/emoji/quotes/newline behavior are covered by actual owned transport tests.
The desktop UnicodeText adapter treats CRLF as one newline without dropping lone
CR/LF or surrogate pairs. No process-wide code-page change or output filtering
is used.

Packaging compiles helpers outside the archive stage, validates target headers
and copies only the declared executable. Compiler sidecars are discarded with
the owned build directory. Archive and signing checks reject undeclared native
files and executable records; they do not whitelist accidental PDBs. Clean
release sources are staged from immutable Git blobs, with raw working source
and GUI build hashes checked separately.
