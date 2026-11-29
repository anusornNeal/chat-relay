import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { FULL_API_VERSION, FULL_PACKAGE, parseManifest, negotiateManifest, validateControlFrame, assertScopedOperation, hasFullSessionRequest, toolCorrelation, validateSessionIdentity, validateWorkspaceBinding, validateResourceClaim, validateRevision, validateEvidence, validateConsumerCursor, newJob, applyJobEvent, jobSucceeded, acknowledgeAfterCommit, createEventBuffer } from "../../packages/full-contracts/index.mjs";
import { createCoreEventBridge } from "../../agent/full-bridge.mjs";
import { buildAgentHello } from "../../agent/protocol.mjs";

const manifest = { packageName: FULL_PACKAGE, apiVersion: FULL_API_VERSION, version: "1.0.0", coreVersions: ["1.9.0"], platform: "win32", arch: "x64", sha256: "a".repeat(64), sizeBytes: 42, capabilities: ["full.session", "full.index"] };

test("exact first-party manifest compatibility; validation does not claim verified artifact", () => {
  assert.deepEqual(parseManifest(manifest), manifest);
  const target = { coreVersion: "1.9.0", platform: "win32", arch: "x64", supportedCapabilities: ["full.session"] };
  assert.deepEqual(negotiateManifest(manifest, target).capabilities, ["full.session"]);
  assert.throws(() => negotiateManifest(manifest, { ...target, coreVersion: "2.0.0" }), /full_core_incompatible/);
  assert.throws(() => negotiateManifest(manifest, { ...target, arch: "arm64" }), /full_target_incompatible/);
  for (const invalid of [{ packageName: "other" }, { apiVersion: 2 }, { version: "../other" }, { coreVersions: ["latest"] }, { sha256: "bad" }, { sizeBytes: -1 }, { capabilities: ["full.session", "full.session"] }]) {
    assert.throws(() => parseManifest({ ...manifest, ...invalid }));
  }
  assert.ok(!buildAgentHello().capabilities.some(c => c.startsWith("full.")));
});

test("bounded control frame and explicit session presence", () => {
  const request = { apiVersion: 1, ownerEpoch: "epoch-1", requestId: "req-1", kind: "request", operation: "full.session.ensure", timeoutMs: 1000, taskSessionId: "task-1" };
  assert.equal(validateControlFrame(request), request);
  assert.equal(validateControlFrame({ apiVersion:1, ownerEpoch:"epoch-1", requestId:"req-1", kind:"response", ok:false, error:"full_unavailable" }).ok,false);
  assert.throws(() => validateControlFrame({ apiVersion:1, ownerEpoch:"epoch-1", requestId:"req-1", kind:"response", ok:false }), /full_invalid_response/);
  assert.throws(() => validateControlFrame({ apiVersion:1, ownerEpoch:"epoch-1", requestId:"req-1", kind:"cancel", targetRequestId:"req-1" }), /full_invalid_cancel_target/);
  assert.throws(() => validateControlFrame({ ...request, timeoutMs: 30001 }), /full_invalid_timeout/);
  assert.throws(() => validateControlFrame({ ...request, taskSessionId: null }), /full_invalid_session_id/);
  assert.throws(() => validateControlFrame({ ...request, payload: "ก".repeat(23000) }), /full_frame_too_large/);
  assert.equal(hasFullSessionRequest({ taskSessionId: null }), true);
  assert.equal(hasFullSessionRequest({ sessionId: "terminal-1" }), false);
  assert.deepEqual(toolCorrelation({ userId: "forged", taskSessionId: "task-1", activityId: "act_1", toolCallId: "tc_1", secret: "do not copy" }), { activityId: "act_1", toolCallId: "tc_1" });
});

test("session correlation cannot authorize another principal or missing target policy", () => {
  const session = { taskSessionId: "task-1", accountId: "account-a", agentId: "agent-a" };
  const principal = { accountId: "account-a", agentId: "agent-a", scopes: ["read", "write"] };
  const input = { principal, session, taskSessionId: "task-1", requiredScopes: ["write"], targets: ["allowed"], checkTarget: target => target === "allowed" };
  assert.equal(assertScopedOperation(input), true);
  for (const patch of [{ principal: { ...principal, accountId: "account-b" } }, { principal: { ...principal, agentId: "agent-b" } }, { requiredScopes: ["terminal"] }, { taskSessionId: "other" }, { targets: ["outside"] }, { checkTarget: undefined }, { principal: null }]) {
    assert.throws(() => assertScopedOperation({ ...input, ...patch }), /full_unauthorized/);
  }
});

test("shared workspace, revision, claim, cursor and evidence references are structural only", () => {
  assert.deepEqual(validateSessionIdentity({taskSessionId:"task-1",accountId:"account-a",agentId:"agent-a",principal:"not copied"}), {taskSessionId:"task-1",accountId:"account-a",agentId:"agent-a"});
  const binding={workspaceId:"ws-1",taskSessionId:"task-1",mode:"isolated",workspaceKind:"git",state:"pending"};
  assert.deepEqual(validateWorkspaceBinding(binding),binding);
  assert.throws(()=>validateWorkspaceBinding({...binding,mode:"silent-fallback"}),/full_invalid_workspace_binding/);
  const claim={resourceId:"resource-1",taskSessionId:"task-1",ownerEpoch:"epoch-1",attemptId:"attempt-1",mode:"write",state:"quarantined"};
  assert.deepEqual(validateResourceClaim(claim),claim);
  assert.throws(()=>validateResourceClaim({...claim,state:"expired-means-stopped"}),/full_invalid_resource_claim/);
  const revision={workspaceId:"ws-1",generation:1,fingerprint:"sha256:"+"a".repeat(64),coverage:"partial"};
  assert.deepEqual(validateRevision(revision),revision);
  assert.throws(()=>validateRevision({...revision,fingerprint:"commit-sha-only"}),/full_invalid_revision/);
  const evidence={evidenceId:"ev-1",taskSessionId:"task-1",checkId:"check-1",revision,kind:"automated",outcome:"pass",sourceRef:"test fixture",observedAt:"2026-11-29T00:00:00Z"};
  assert.deepEqual(validateEvidence(evidence),evidence);
  assert.throws(()=>validateEvidence({...evidence,sourceRef:""}),/full_invalid_evidence/);
  assert.deepEqual(validateConsumerCursor({consumerId:"chat-2",producerEpoch:"epoch-1",sequence:0}),{consumerId:"chat-2",producerEpoch:"epoch-1",sequence:0});
  assert.throws(()=>validateConsumerCursor({producerEpoch:"epoch-1",sequence:0}),/full_invalid_cursor/);
});

test("launch and cancel acknowledgement do not prove job success", () => {
  let job = newJob({ jobId: "job-1", attemptId: "attempt-1", ownerEpoch: "epoch-1" });
  const event = (sequence, state, rest = {}) => ({ jobId: job.jobId, attemptId: job.attemptId, ownerEpoch: job.ownerEpoch, sequence, state, ...rest });
  assert.equal(jobSucceeded(job), false);
  job = applyJobEvent(job, event(1, "running"));
  assert.equal(jobSucceeded(job), false);
  const running = job;
  assert.equal(applyJobEvent(job, event(1, "exited", { exitCode: 0 })), running);
  assert.equal(applyJobEvent(job, event(2, "exited", { exitCode: 0, attemptId: "old" })), running);
  job = applyJobEvent(job, event(2, "cancel-requested"));
  assert.equal(applyJobEvent(job, event(3, "cancelled", { stopConfirmed: false })), job);
  job = applyJobEvent(job, event(3, "outcome-unknown"));
  assert.equal(jobSucceeded(job), false);
  assert.equal(applyJobEvent(job, event(4, "running")), job);
  job = applyJobEvent(job, event(4, "exited", { exitCode: 7 }));
  assert.equal(jobSucceeded(job), false);
  assert.equal(applyJobEvent(job, event(5, "exited", { exitCode: 0 })), job);
  const another = newJob({ jobId: "job-2", attemptId: "attempt-2", ownerEpoch: "epoch-2" });
  assert.equal(jobSucceeded(applyJobEvent(another, { ...another, sequence: 1, state: "exited", exitCode: 0 })), true);
});

test("critical ACK follows successful commit, never queue or failed write", async () => {
  let committed = false;
  const ack = await acknowledgeAfterCommit(async () => { committed = true; return { committed, revision: "rev-1" }; });
  assert.equal(committed, true);
  assert.deepEqual(ack, { acknowledged: true, revision: "rev-1" });
  await assert.rejects(acknowledgeAfterCommit(async () => ({ committed: false, revision: "rev-2" })), /full_commit_failed/);
  await assert.rejects(acknowledgeAfterCommit(async () => { throw Error("disk_full"); }), /disk_full/);
});

test("bounded event history detects gap/epoch and omits raw data", () => {
  const buffer = createEventBuffer({ producerEpoch: "epoch", capacity: 2 });
  for (let i = 1; i <= 5; i++) buffer.append({ type: "tool.completed", requestId: "req-" + i, at: "2026-11-29T00:00:00Z", action: "fs.read", ok: true, args: { token: "secret" }, stdout: "secret" });
  const snapshot = buffer.readAfter();
  assert.equal(snapshot.gap, true);
  assert.deepEqual(snapshot.events.map(e => e.sequence), [4,5]);
  assert.equal(JSON.stringify(snapshot).includes("secret"), false);
  assert.deepEqual(buffer.readAfter(snapshot.cursor).events, []);
  assert.equal(buffer.readAfter({ producerEpoch: "old", sequence: 5 }).gap, true);
});

test("slow optional IPC subscriber never blocks Core and has bounded recovery", async () => {
  let sends = 0;
  assert.equal(createCoreEventBridge({ send: () => sends++ }), null);
  assert.equal(sends, 0);
  const batches = [], callbacks = [];
  const bridge = createCoreEventBridge({ enabled: true, producerEpoch: () => "epoch", capacity: 2, send: (batch, done) => { batches.push(batch); callbacks.push(done); } });
  bridge.publish("tool.accepted", "req-1", "fs.read", { activityId: "act_1" });
  await nextTurn();
  assert.equal(batches.length, 1);
  for (let i = 2; i <= 1000; i++) bridge.publish("tool.completed", "req-" + i, "fs.read", undefined, { ok: true, durationMs: 1 });
  await nextTurn();
  assert.equal(batches.length, 1);
  callbacks.shift()();
  await nextTurn();
  assert.equal(batches.length, 2);
  assert.equal(batches[1].gap, true);
  assert.deepEqual(batches[1].events.map(e => e.sequence), [999,1000]);
  callbacks.shift()(Error("disconnected"));
  bridge.publish("tool.completed", "req-1001", "fs.read", {});
  await nextTurn();
  assert.equal(batches.length, 2);
  bridge.close();
});
