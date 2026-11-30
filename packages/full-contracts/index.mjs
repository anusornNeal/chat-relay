// Small dependency-free boundary shared by Core, the optional Full runtime and its GUI.
export const FULL_API_VERSION = 1;
export const FULL_PACKAGE = "@anusornneal/chat-relay-mod-full";
export const FULL_LIMITS = Object.freeze({ frameBytes: 65536, controlTimeoutMs: 30000, eventCapacity: 256, capabilities: 64, idLength: 128 });
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const CAPABILITY = /^full\.[a-z][a-z0-9.-]{0,95}$/;
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const validId = (v) => typeof v === "string" && ID.test(v);
const validVersion = (v) => typeof v === "string" && v.length <= 64 && VERSION.test(v);
const positiveInt = (v) => Number.isSafeInteger(v) && v > 0;
function requireContract(condition, code) {
  if (!condition) throw new FullContractError(code);
}
export class FullContractError extends Error {
  constructor(code) {
    super(code);
    this.name = "FullContractError";
    this.code = code;
  }
}
export function fullUnavailable() {
  return { ok: false, error: "full_unavailable", message: "Full runtime is unavailable. No session-bound operation was executed." };
}
export function hasFullSessionRequest(value) {
  // Presence, even with an invalid/null value, requires explicit validation;
  // do not silently strip the field and execute an ordinary Core write.
  return record(value) && Object.hasOwn(value, "taskSessionId");
}
function capabilityList(value) {
  requireContract(Array.isArray(value) && value.length <= FULL_LIMITS.capabilities && value.every(v => typeof v === "string" && CAPABILITY.test(v)), "full_invalid_capabilities");
  requireContract(new Set(value).size === value.length, "full_duplicate_capability");
  return [...value];
}
export function parseManifest(input) {
  requireContract(record(input) && input.packageName === FULL_PACKAGE, "full_invalid_package");
  requireContract(input.apiVersion === FULL_API_VERSION, "full_api_incompatible");
  requireContract(validVersion(input.version), "full_invalid_version");
  requireContract(Array.isArray(input.coreVersions) && input.coreVersions.length > 0 && input.coreVersions.length <= 32 && input.coreVersions.every(validVersion) && new Set(input.coreVersions).size === input.coreVersions.length, "full_invalid_core_versions");
  requireContract(["win32", "darwin", "linux"].includes(input.platform) && ["x64", "arm64"].includes(input.arch), "full_invalid_target");
  requireContract(typeof input.sha256 === "string" && /^[a-f0-9]{64}$/.test(input.sha256) && positiveInt(input.sizeBytes), "full_invalid_artifact");
  // Validation is NOT verification of digest, signature, trust, archive paths or installation.
  return { packageName: FULL_PACKAGE, apiVersion: FULL_API_VERSION, version: input.version, coreVersions: [...input.coreVersions], platform: input.platform, arch: input.arch, sha256: input.sha256, sizeBytes: input.sizeBytes, capabilities: capabilityList(input.capabilities) };
}
export function negotiateManifest(input, { coreVersion, platform, arch, supportedCapabilities = [] } = {}) {
  const manifest = parseManifest(input);
  requireContract(manifest.coreVersions.includes(coreVersion), "full_core_incompatible");
  requireContract(manifest.platform === platform && manifest.arch === arch, "full_target_incompatible");
  const supported = new Set(capabilityList(supportedCapabilities));
  return { manifest, capabilities: manifest.capabilities.filter(c => supported.has(c)) };
}
export function validateControlFrame(frame) {
  requireContract(record(frame) && frame.apiVersion === FULL_API_VERSION && validId(frame.ownerEpoch) && validId(frame.requestId), "full_invalid_frame");
  requireContract(["request", "response", "cancel"].includes(frame.kind), "full_invalid_frame_kind");
  if (frame.kind === "request") {
    requireContract(typeof frame.operation === "string" && CAPABILITY.test(frame.operation), "full_invalid_operation");
    requireContract(positiveInt(frame.timeoutMs) && frame.timeoutMs <= FULL_LIMITS.controlTimeoutMs, "full_invalid_timeout");
    if (hasFullSessionRequest(frame)) requireContract(validId(frame.taskSessionId), "full_invalid_session_id");
  } else if (frame.kind === "response") {
    requireContract(typeof frame.ok === "boolean" && (frame.ok || (typeof frame.error === "string" && /^full_[a-z0-9_]{1,80}$/.test(frame.error))), "full_invalid_response");
  } else {
    requireContract(validId(frame.targetRequestId) && frame.targetRequestId !== frame.requestId, "full_invalid_cancel_target");
  }
  // The transport must reject oversized frames BEFORE parsing. This check also bounds
  // frames produced by clients. JSON-only data is required; no functions or handles.
  let json;
  try { json = JSON.stringify(frame); } catch { throw new FullContractError("full_invalid_frame"); }
  requireContract(typeof json === "string" && new TextEncoder().encode(json).byteLength <= FULL_LIMITS.frameBytes, "full_frame_too_large");
  return frame;
}
export function toolCorrelation(observability) {
  if (!record(observability)) return {};
  // Transport identifiers are correlation hints, never principals or authorization.
  return {
    ...(validId(observability.activityId) ? { activityId: observability.activityId } : {}),
    ...(validId(observability.toolCallId) ? { toolCallId: observability.toolCallId } : {}),
  };
}
export function assertScopedOperation({ principal, session, taskSessionId, requiredScopes, targets = [], checkTarget } = {}) {
  // principal, requiredScopes, targets and checkTarget are supplied by the trusted broker,
  // not decoded from a caller frame. checkTarget must perform current canonical root checks.
  requireContract(record(principal) && validId(principal.accountId) && validId(principal.agentId) && Array.isArray(principal.scopes), "full_unauthorized");
  requireContract(record(session) && validId(taskSessionId) && session.taskSessionId === taskSessionId &&
    session.accountId === principal.accountId && session.agentId === principal.agentId, "full_unauthorized");
  requireContract(Array.isArray(requiredScopes) && requiredScopes.length > 0 && requiredScopes.every(scope => principal.scopes.includes(scope)), "full_unauthorized");
  requireContract(Array.isArray(targets) && (!targets.length || (typeof checkTarget === "function" && targets.every(target => checkTarget(target) === true))), "full_unauthorized");
  return true;
}
export function validateSessionIdentity(value) {
  requireContract(record(value) && [value.taskSessionId, value.accountId, value.agentId].every(validId), "full_invalid_session");
  return { taskSessionId: value.taskSessionId, accountId: value.accountId, agentId: value.agentId };
}
export function validateWorkspaceBinding(value) {
  requireContract(record(value) && validId(value.workspaceId) && validId(value.taskSessionId) &&
    ["isolated", "shared", "main", "none"].includes(value.mode) &&
    ["git", "artifact", "desktop", "research", "read-only"].includes(value.workspaceKind) &&
    ["pending", "ready", "failed"].includes(value.state), "full_invalid_workspace_binding");
  return { workspaceId: value.workspaceId, taskSessionId: value.taskSessionId, mode: value.mode, workspaceKind: value.workspaceKind, state: value.state };
}
export function validateResourceClaim(value) {
  requireContract(record(value) && [value.resourceId, value.taskSessionId, value.ownerEpoch, value.attemptId].every(validId) &&
    ["read", "write", "exclusive"].includes(value.mode) && ["reserved", "quarantined", "released"].includes(value.state), "full_invalid_resource_claim");
  return { resourceId: value.resourceId, taskSessionId: value.taskSessionId, ownerEpoch: value.ownerEpoch, attemptId: value.attemptId, mode: value.mode, state: value.state };
}
export function validateRevision(value) {
  requireContract(record(value) && validId(value.workspaceId) && positiveInt(value.generation) &&
    typeof value.fingerprint === "string" && /^sha256:[a-f0-9]{64}$/.test(value.fingerprint) &&
    ["complete", "partial", "unknown"].includes(value.coverage), "full_invalid_revision");
  return { workspaceId: value.workspaceId, generation: value.generation, fingerprint: value.fingerprint, coverage: value.coverage };
}
export function validateEvidence(value) {
  requireContract(record(value) && [value.evidenceId, value.taskSessionId, value.checkId].every(validId) &&
    ["automated", "manual", "static", "user-attested"].includes(value.kind) &&
    ["pass", "fail", "blocked", "not-run", "stale", "unknown"].includes(value.outcome) &&
    typeof value.sourceRef === "string" && value.sourceRef.trim().length > 0 && value.sourceRef.length <= 2048 &&
    typeof value.observedAt === "string" && Number.isFinite(Date.parse(value.observedAt)), "full_invalid_evidence");
  // Structural validation does not prove evidence is authentic, current, or sufficient.
  return { evidenceId: value.evidenceId, taskSessionId: value.taskSessionId, checkId: value.checkId,
    revision: validateRevision(value.revision), kind: value.kind, outcome: value.outcome, sourceRef: value.sourceRef, observedAt: value.observedAt };
}
export function validateConsumerCursor(value) {
  requireContract(record(value) && validId(value.consumerId) && validId(value.producerEpoch) &&
    Number.isSafeInteger(value.sequence) && value.sequence >= 0, "full_invalid_cursor");
  return { consumerId: value.consumerId, producerEpoch: value.producerEpoch, sequence: value.sequence };
}
export function newJob({ jobId, attemptId, ownerEpoch }) {
  requireContract([jobId, attemptId, ownerEpoch].every(validId), "full_invalid_job");
  return { jobId, attemptId, ownerEpoch, state: "accepted", lastSequence: 0 };
}
export function jobIsSettled(job) {
  return ["exited","cancelled"].includes(job?.state)||(job?.state==="outcome-unknown"&&job.stopConfirmed===true);
}
export function applyJobEvent(job, event) {
  // Only a trusted job producer may supply authoritative completion evidence.
  if (!record(event) || event.jobId !== job.jobId || event.attemptId !== job.attemptId || event.ownerEpoch !== job.ownerEpoch ||
      !positiveInt(event.sequence) || event.sequence <= job.lastSequence) return job;
  if (jobIsSettled(job)) return job;
  const allowed = {
    accepted: ["running", "cancel-requested", "exited", "cancelled", "outcome-unknown"],
    running: ["cancel-requested", "exited", "cancelled", "outcome-unknown"],
    "cancel-requested": ["exited", "cancelled", "outcome-unknown"],
    "outcome-unknown": ["exited", "cancelled", "outcome-unknown"],
  };
  if (!allowed[job.state]?.includes(event.state)) return job;
  if (event.state === "exited" && (!(Number.isSafeInteger(event.exitCode) || (event.exitCode === null && validId(event.signal))) ||
      (event.signal !== undefined && event.signal !== null && !validId(event.signal)))) return job;
  if (event.state === "cancelled" && event.stopConfirmed !== true) return job;
  // Private trusted producer proof may settle containment while the command
  // result remains unknown. Ordinary unknown events still retain admission.
  if (event.state === "outcome-unknown" && ((event.stopConfirmed !== undefined && event.stopConfirmed !== true) ||
      (job.state === "outcome-unknown" && event.stopConfirmed !== true))) return job;
  return { ...job, state: event.state, lastSequence: event.sequence,
    ...(event.state === "outcome-unknown" && event.stopConfirmed === true ? {stopConfirmed:true} : {}),
    ...(event.state === "exited" ? { exitCode: event.exitCode, ...(event.signal ? { signal: event.signal } : {}) } : {}) };
}
export function jobSucceeded(job) {
  return job.state === "exited" && job.exitCode === 0 && !job.signal;
}
export async function acknowledgeAfterCommit(commit) {
  requireContract(typeof commit === "function", "full_commit_required");
  // The store owns the actual durability policy. Rejection is not ACK; no replay.
  const result = await commit();
  requireContract(record(result) && result.committed === true && validId(result.revision), "full_commit_failed");
  return { acknowledged: true, revision: result.revision };
}
export function createEventBuffer({ producerEpoch, capacity = FULL_LIMITS.eventCapacity } = {}) {
  requireContract(validId(producerEpoch) && positiveInt(capacity) && capacity <= FULL_LIMITS.eventCapacity, "full_invalid_event_buffer");
  const entries = new Array(capacity);
  let sequence = 0;
  function append(event) {
    requireContract(record(event) && ["tool.accepted", "tool.completed", "job.changed", "activity.progress"].includes(event.type), "full_invalid_event");
    requireContract(validId(event.requestId) && typeof event.at === "string" && Number.isFinite(Date.parse(event.at)), "full_invalid_event");
    // Copy selected fields, not arbitrary arguments, paths, command strings or output.
    const value = { apiVersion: FULL_API_VERSION, producerEpoch, sequence: ++sequence, type: event.type, at: event.at, requestId: event.requestId, ...toolCorrelation(event) };
    if (validId(event.action)) value.action = event.action;
    if (typeof event.ok === "boolean") value.ok = event.ok;
    if (Number.isFinite(event.durationMs) && event.durationMs >= 0) value.durationMs = event.durationMs;
    if (validId(event.jobId)) value.jobId = event.jobId;
    if (validId(event.taskSessionId)) value.taskSessionId = event.taskSessionId;
    entries[(sequence - 1) % capacity] = Object.freeze(value);
    return value;
  }
  function readAfter(cursor = { producerEpoch, sequence: 0 }) {
    const oldest = Math.max(1, sequence - capacity + 1);
    const valid = cursor?.producerEpoch === producerEpoch && Number.isSafeInteger(cursor.sequence) && cursor.sequence >= 0 && cursor.sequence <= sequence;
    const gap = !valid || cursor.sequence < oldest - 1;
    const start = gap ? oldest : Math.max(oldest, cursor.sequence + 1);
    const events = [];
    for (let i = start; i <= sequence; i++) events.push(entries[(i - 1) % capacity]);
    return { gap, events, cursor: { producerEpoch, sequence } };
  }
  return { append, readAfter };
}
