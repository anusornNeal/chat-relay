import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { TerminalManager } from "../agent/terminal-manager.mjs";
import { AgentLifecycle, summarizeAgentWork } from "../agent/lifecycle.mjs";

async function waitFor(predicate, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    assert.ok(Date.now() < deadline, "timed out: " + label);
    await pause(25);
  }
}
function readMarker(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}
function processHasExited(pid) {
  try { process.kill(pid, 0); } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
  if (process.platform === "linux") {
    // The fixture is orphaned deliberately. Container PID 1 may leave an
    // already-exited zombie visible to signal 0 until it is reaped.
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z";
    } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
  }
  return false;
}

test("an inherited pipe can be explicitly abandoned after actual root exit without stopping its descendant", { timeout: 20000 }, async t => {
  const scratch = fileURLToPath(new URL("../.workspace/test-runs/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(path.join(scratch, "terminal-drain-"));
  const script = fileURLToPath(new URL("./fixtures/terminal-inherited-pipe.mjs", import.meta.url));
  let rootChild, rootClosed = false, terminationRequests = 0;
  const manager = new TerminalManager({
    fastExec: false,
    spawnSession: (_file, _args, options) => {
      rootChild = spawn(process.execPath, [script, "root", directory], { ...options, detached: false });
      rootChild.once("close", () => { rootClosed = true; });
      return rootChild;
    },
    terminateSession: async () => {
      terminationRequests++;
      throw Error("an already-exited root PID must not be signalled");
    },
  });
  t.after(async () => {
    // This fixture's private marker is the only descendant stop mechanism.
    // No PID-based signal is used for cleanup, even on a failed assertion.
    await writeFile(path.join(directory, "stop"), "stop");
    rootChild?.stdin?.destroy();
    rootChild?.stdout?.destroy();
    rootChild?.stderr?.destroy();
    manager.close();
    if (rootChild) {
      await waitFor(() => rootChild.exitCode !== null || rootChild.signalCode !== null, "fixture root exit");
    }
    const descendant = readMarker(path.join(directory, "child.json"));
    if (descendant) {
      await waitFor(() => existsSync(path.join(directory, "stopped.json")) && processHasExited(descendant.pid), "fixture descendant stop");
    }
    await rm(directory, { recursive: true, force: true });
  });

  const launched = manager.start("owned inherited-pipe fixture", process.cwd());
  await waitFor(() => manager.read(launched.sessionId).status === "exited", "root exit observed");
  const descendant = await waitFor(() => readMarker(path.join(directory, "ready.json")), "descendant ready");
  const before = manager.read(launched.sessionId);
  assert.equal(before.exitCode, 0);
  assert.equal(before.outputDraining, true);
  assert.equal(rootClosed, false, "inherited descriptor keeps real output capture open");
  assert.equal(processHasExited(descendant.pid), false);
  const lifecycle = new AgentLifecycle({ workSummary: () => summarizeAgentWork({ terminal: manager.observability() }) });
  lifecycle.drain();
  assert.equal(lifecycle.snapshot().readyToRestart, false);

  const result = await manager.kill(launched.sessionId);
  assert.equal(result.captureAbandoned, true);
  assert.equal(result.outputIncomplete, true);
  assert.equal(result.descendantState, "unknown");
  assert.equal(terminationRequests, 0);
  await waitFor(() => rootClosed, "capture close after explicit abandonment");
  const captured = await manager.readCompact(launched.sessionId, 0, 8192, 0, "tail", 2048);
  assert.equal(captured.outputDraining, false);
  assert.equal(captured.captureAbandoned, true);
  assert.equal(captured.outputIncomplete, true);
  assert.equal(captured.descendantState, "unknown");
  assert.match(captured.chunks.map(chunk => chunk.text).join(""), /root-exit/);
  assert.equal(manager.sessions.get(launched.sessionId).process, null);
  assert.equal(manager.observability().drainingSessions, 0);
  assert.equal(lifecycle.snapshot().readyToRestart, true);
  assert.equal(processHasExited(descendant.pid), false, "capture recovery makes no descendant termination claim");
});
