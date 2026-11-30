import assert from "node:assert/strict";
import test from "node:test";
import { TerminalManager } from "../agent/terminal-manager.mjs";
import { AgentLifecycle, summarizeAgentWork } from "../agent/lifecycle.mjs";
import { terminalChildFixture } from "./fixtures/terminal-session-child.mjs";

function fixture(t) {
  const pipes = terminalChildFixture();
  const manager = new TerminalManager({
    fastExec: false, spawnSession: pipes.spawnSession,
    terminateSession: async () => { throw Error("controlled fixture must not signal an exited PID"); },
  });
  t.after(() => {
    for (const child of pipes.children) {
      if (child.exitCode === null) pipes.exit(child);
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    }
    manager.close();
  });
  const start = () => {
    const session = manager.start("fixture", process.cwd());
    return { id: session.sessionId, child: pipes.children.at(-1) };
  };
  const complete = (text = "done") => {
    const session = start();
    pipes.finish(session.child, text);
    return session;
  };
  return { manager, pipes, start, complete };
}

test("completed legacy replay has a predictable count bound and preserves active/owned sessions", async t => {
  const { manager, pipes, start, complete } = fixture(t);
  const active = start();
  const reservation = {
    retain() {}, rootExited() {}, quarantine() {}, recordProcess() {},
    spawnFailed() {},
  };
  const owned = manager.startOwned("fixture", process.cwd(), {
    reservation, jobId: "owned-fixture", launchOwned: pipes.spawnSession,
    captureIdentity: async child => ({ state: "present", pid: child.pid, birth: "fixture", scheme: "fixture" }),
    cancelTree: async () => {},
  });
  pipes.finish(pipes.children.at(-1), "owned-output");
  const ids = Array.from({ length: 140 }, (_, index) => complete("completed-" + index).id);
  const policy = manager.getContinuityConfig().completedSessionRetention;
  assert.deepEqual(policy, {
    scope: "legacy", ttlMs: 1800000, maxSessions: 128,
    maxOutputChars: 4194304, eviction: "oldest-completed",
  });
  assert.equal(manager.sessions.size, policy.maxSessions + 2);
  assert.equal(manager.read(ids[0]).error, "session_not_found");
  assert.equal(manager.read(ids[11]).error, "session_not_found");
  assert.equal(manager.read(ids[12]).chunks[0].text, "completed-12");
  assert.equal(manager.read(ids.at(-1)).chunks[0].text, "completed-139");
  assert.equal(manager.read(active.id).status, "running");
  assert.throws(() => manager.read(owned.sessionId), /full_owned_job_requires_broker/);
  assert.equal(manager.read(owned.sessionId, 0, 8192, reservation).chunks[0].text, "owned-output");
  assert.equal(manager.sessions.get(ids.at(-1)).process, null);
  assert.equal(pipes.children.at(-1).stdout.listenerCount("data"), 0);
  assert.equal(pipes.children.at(-1).stderr.listenerCount("data"), 0);
  pipes.finish(active.child);
});

test("completed output character budget bounds high-volume replay independently of count", t => {
  const { manager, complete } = fixture(t);
  const payload = "x".repeat(256 * 1024);
  const ids = Array.from({ length: 20 }, () => complete(payload).id);
  assert.equal(manager.sessions.size, 16);
  assert.equal([...manager.sessions.values()].reduce((sum, row) => sum + row.totalChars, 0), 4 * 1024 * 1024);
  assert.equal(manager.read(ids[3]).error, "session_not_found");
  assert.ok(manager.read(ids[4]).chunks.length > 0);
  assert.ok(manager.read(ids.at(-1)).chunks.length > 0);
});

test("capacity eviction follows completion order and does not renew TTL on reads", t => {
  const { manager, pipes, start, complete } = fixture(t);
  const firstStarted = start(), secondStarted = start();
  pipes.finish(secondStarted.child, "finished-first");
  pipes.finish(firstStarted.child, "finished-second");
  for (let index = 0; index < 127; index++) complete();
  assert.equal(manager.read(secondStarted.id).error, "session_not_found");
  assert.equal(manager.read(firstStarted.id).chunks[0].text, "finished-second");
  const saved = manager.sessions.get(firstStarted.id);
  saved.endedAt = new Date(Date.now() - 1800001).toISOString();
  assert.equal(manager.read(firstStarted.id).error, "session_not_found");
});

test("root exit preserves final pipe output and occupied slots until close", async t => {
  const { manager, pipes, start } = fixture(t);
  const sessions = Array.from({ length: 8 }, start);
  const waiter = manager.readWithWait(sessions[0].id, 0, 8192, 1000);
  for (const session of sessions) pipes.exit(session.child);
  const lifecycle = new AgentLifecycle({ workSummary: () => summarizeAgentWork({ terminal: manager.observability() }) });
  lifecycle.drain();
  assert.equal(manager.getContinuityConfig().activeSessions, 0);
  assert.equal(manager.getContinuityConfig().drainingSessions, 8);
  assert.equal(lifecycle.snapshot().work.drainingSessions, 8);
  assert.equal(lifecycle.snapshot().readyToRestart, false);
  assert.equal(lifecycle.requestRestart().error, "active_work_remaining");
  assert.equal((await waiter).status, "exited");
  assert.equal(manager.sessions.get(sessions[0].id).waiters.size, 0);
  assert.throws(start, /too_many_sessions/);
  const drained = sessions[0];
  assert.equal(manager.sessions.get(drained.id).process, drained.child);
  drained.child.stdout.write("tail-after-exit");
  drained.child.stderr.write("stderr-after-exit");
  const captured = manager.read(drained.id);
  const finalWait = manager.readWithWait(drained.id, captured.nextSeq, 8192, 1000);
  assert.equal(manager.sessions.get(drained.id).waiters.size, 1);
  pipes.close(drained.child);
  assert.equal((await finalWait).outputDraining, false);
  assert.equal(manager.sessions.get(drained.id).waiters.size, 0);
  const page = manager.read(drained.id);
  assert.deepEqual(page.chunks.map(chunk => chunk.text), ["tail-after-exit", "stderr-after-exit"]);
  assert.equal(manager.sessions.get(drained.id).process, null);
  const replacement = start();
  pipes.finish(replacement.child);
  for (const session of sessions.slice(1)) pipes.close(session.child);
  assert.equal(lifecycle.snapshot().work.drainingSessions, 0);
  assert.equal(lifecycle.snapshot().readyToRestart, true);
});

test("an admitted final-close waiter observes completion before expired replay cleanup", async t => {
  const { manager, pipes, start } = fixture(t);
  const session = start();
  pipes.exit(session.child);
  session.child.stdout.write("last drained output");
  const captured = manager.read(session.id);
  manager.sessions.get(session.id).endedAt = new Date(Date.now() - 1800001).toISOString();
  const finalWait = manager.readWithWait(session.id, captured.nextSeq, 8192, 1000);
  assert.equal(manager.sessions.get(session.id).waiters.size, 1);
  pipes.close(session.child);
  const finalPage = await finalWait;
  assert.equal(finalPage.sessionId, session.id);
  assert.equal(finalPage.status, "exited");
  assert.equal(finalPage.outputDraining, false);
  assert.equal(finalPage.error, undefined);
  assert.equal(captured.chunks[0].text, "last drained output");
  assert.equal(manager.read(session.id).error, "session_not_found", "new reads still follow the unchanged TTL");
});

test("explicit post-exit kill abandons only legacy capture and survives compact projections", async t => {
  const { manager, pipes, start } = fixture(t);
  const session = start();
  session.child.stdout.write("already captured\n");
  pipes.exit(session.child);
  const lifecycle = new AgentLifecycle({ workSummary: () => summarizeAgentWork({ terminal: manager.observability() }) });
  lifecycle.drain();
  assert.equal(lifecycle.snapshot().readyToRestart, false);
  const before = manager.read(session.id);
  const waiting = manager.readWithWait(session.id, before.nextSeq, 8192, 1000);
  const result = await manager.kill(session.id);
  assert.equal(result.status, "exited");
  assert.equal(result.captureAbandoned, true);
  assert.equal(result.outputIncomplete, true);
  assert.equal(result.descendantState, "unknown");
  assert.equal(result.outputDraining, true, "slot is released by actual child close, not the request");
  assert.equal((await waiting).captureAbandoned, true);
  assert.equal(session.child.killed, false);
  assert.ok([session.child.stdin, session.child.stdout, session.child.stderr].every(stream => stream.destroyed));
  assert.equal(lifecycle.snapshot().readyToRestart, false);
  // A pending input callback can fail during disposal or after child close.
  session.child.stdin.emit("error", Object.assign(new Error("late input failure"), { code: "EPIPE" }));
  assert.equal(manager.read(session.id).inputError, "EPIPE");
  pipes.close(session.child);
  assert.doesNotThrow(() => session.child.stdin.emit("error", Object.assign(new Error("after close"), { code: "EPIPE" })));
  assert.equal(manager.sessions.get(session.id).process, null);
  assert.equal(lifecycle.snapshot().readyToRestart, true);
  const repeated = await manager.kill(session.id);
  assert.equal(repeated.captureAbandoned, true);
  assert.equal(repeated.outputDraining, false);
  for (const outputMode of ["full", "tail", "summary", "errors"]) {
    const page = await manager.readCompact(session.id, 0, 8192, 0, outputMode, 256);
    const envelope = JSON.parse(JSON.stringify({ payload: page }));
    assert.equal(envelope.payload.outputDraining, false);
    assert.equal(envelope.payload.captureAbandoned, true);
    assert.equal(envelope.payload.outputIncomplete, true);
    assert.equal(envelope.payload.descendantState, "unknown");
    assert.equal(envelope.payload.inputError, "EPIPE");
  }
  assert.equal(manager.read(session.id).chunks.map(chunk => chunk.text).join(""), "already captured\n");
  assert.equal(manager.observability().sessions[0].captureAbandoned, true);
});

test("Full-owned post-exit capture cannot be abandoned through legacy kill", async t => {
  const { manager, pipes } = fixture(t);
  const reservation = { retain() {}, rootExited() {}, quarantine() {}, recordProcess() {}, spawnFailed() {} };
  const launch = manager.startOwned("fixture", process.cwd(), {
    reservation, jobId: "owned-drain-fixture", launchOwned: pipes.spawnSession,
    captureIdentity: async child => ({ state: "present", pid: child.pid, birth: "fixture", scheme: "fixture" }),
    cancelTree: async () => {},
  });
  const child = pipes.children.at(-1);
  pipes.exit(child);
  await assert.rejects(manager.kill(launch.sessionId), /full_owned_job_requires_broker/);
  assert.equal(child.stdout.destroyed, false);
  assert.equal(manager.read(launch.sessionId, 0, 8192, reservation).captureAbandoned, undefined);
  pipes.close(child);
});

test("spawn failure without exit does not retain a running slot or process after close", t => {
  const { manager, pipes, start } = fixture(t);
  const session = start();
  session.child.pid = undefined;
  session.child.emit("error", new Error("fixture spawn failure"));
  assert.equal(manager.read(session.id).status, "exited");
  pipes.close(session.child, -2, null);
  assert.equal(manager.sessions.get(session.id).process, null);
  assert.equal(manager.getContinuityConfig().activeSessions, 0);
  assert.match(manager.read(session.id).chunks[0].text, /fixture spawn failure/);
});
