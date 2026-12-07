import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";
import { LocalUsageHistory, classifyToolError } from "../agent/local-usage.mjs";
import { appendAgentConnectionEvent, emptyAgentDiagnostics, normalizeAgentHealth } from "../src/agent-state.ts";

function waitFor(condition, timeoutMs = 8000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const value = await condition();
        if (value) return resolve(value);
      } catch (error) {
        return reject(error);
      }
      if (Date.now() >= deadline) return reject(new Error("wait_timeout"));
      setTimeout(check, intervalMs);
    };
    void check();
  });
}

test("error classification buckets failures accurately and persists across reload", async (t) => {
  const workspace = path.join(process.cwd(), ".workspace");
  await fs.mkdir(workspace, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workspace, "usage-err-class-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const usageFile = path.join(dir, "usage.json");

  const now = () => Date.parse("2026-12-07T10:00:00.000Z");
  const history = new LocalUsageHistory({ file: usageFile, now, autoFlush: false });

  history.record({ action: "terminal.exec", ok: false, error: "Command failed with exit code 1", durationMs: 50 }, {}, { ok: false, exitCode: 1 });
  history.record({ action: "terminal.exec", ok: false, error: "command_blocked", durationMs: 2 }, {}, { ok: false, error: "command_blocked" });
  history.record({ action: "fs.edit", ok: false, error: "replacement_count_mismatch:0", durationMs: 3 }, {}, { ok: false, error: "replacement_count_mismatch:0" });
  history.record({ action: "fs.read", ok: false, error: "invalid_read_range", durationMs: 1 }, {}, { ok: false, error: "invalid_read_range" });
  history.record({ action: "terminal.exec", ok: false, error: "command_timeout", durationMs: 20000 }, {}, { ok: false, error: "command_timeout" });
  history.record({ action: "fs.write", ok: false, error: "unexpected_crash", durationMs: 4 }, {}, { ok: false, error: "unexpected_crash" });
  history.record({ action: "fs.read", ok: true, durationMs: 2 }, {}, { ok: true });

  const stats = history.stats(7);
  assert.deepEqual(stats.errorCategories, {
    expected_nonzero: 1,
    security_rejected: 1,
    edit_mismatch: 1,
    invalid_input: 1,
    timeout: 1,
    internal_error: 1,
  });

  history.flush();
  const reloaded = new LocalUsageHistory({ file: usageFile, now, autoFlush: false });
  assert.deepEqual(reloaded.stats(7).errorCategories, stats.errorCategories);
  assert.equal(classifyToolError("fs.read", { ok: true }), null);
});

test("diagnostics record inFlightCount on disconnect and normalize health impact metrics", () => {
  let diag = emptyAgentDiagnostics();
  diag = appendAgentConnectionEvent(diag, { type: "accepted", at: 1000 });
  diag = appendAgentConnectionEvent(diag, { type: "closed", at: 2000, closeCode: 1006, inFlightCount: 3 });
  diag = appendAgentConnectionEvent(diag, { type: "closed", at: 3000, closeCode: 1000, inFlightCount: 0 });
  assert.equal(diag.events[1].inFlightCount, 3);
  assert.equal("inFlightCount" in diag.events[2], false);

  const health = normalizeAgentHealth({
    reconnectCount: 2,
    lastRecoveryMs: 340,
    disconnectsWithInFlight: 1,
    inFlightAtDisconnectTotal: 2,
    mutatingInFlightAtDisconnect: 1,
    responsesDroppedAfterDisconnect: 1,
    mutatingResponsesDropped: 1,
  });
  assert.equal(health.lastRecoveryMs, 340);
  assert.equal(health.disconnectsWithInFlight, 1);
  assert.equal(health.inFlightAtDisconnectTotal, 2);
  assert.equal(health.mutatingInFlightAtDisconnect, 1);
  assert.equal(health.responsesDroppedAfterDisconnect, 1);
  assert.equal(health.mutatingResponsesDropped, 1);
});

test("fault-injection: disconnect during in-flight mutation tracks dropped response without duplicate execution", async (t) => {
  const workspace = path.join(process.cwd(), ".workspace");
  await fs.mkdir(workspace, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workspace, "fault-inject-"));
  const targetFile = path.join(dir, "counter.txt");
  await fs.writeFile(targetFile, "state=v1\n", "utf8");

  const sockets = [];
  const responses = new Map();
  const heartbeats = [];

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    sockets.push(ws);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.control === "agent_heartbeat") {
        heartbeats.push(msg);
        ws.send(JSON.stringify({ control: "agent_heartbeat_ack", at: Date.now(), connectionGeneration: sockets.length }));
        return;
      }
      if (typeof msg.requestId === "string") {
        responses.set(msg.requestId, msg);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const child = spawn(process.execPath, ["agent/local-agent.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      RELAY_URL: `http://127.0.0.1:${port}`,
      AGENT_TOKEN: "fault-test-token",
      AGENT_ID: "fault-agent",
      AGENT_NAME: "Fault Agent",
      ALLOWED_ROOTS: dir,
      TERMINAL_ENABLED: "1",
      DESKTOP_ENABLED: "0",
      CHAT_RELAY_USAGE_DISABLED: "1",
      RECONNECT_MS: "150",
      AGENT_FAST_RECONNECT_MS: "100",
      AGENT_HEARTBEAT_MS: "5000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  t.after(async () => {
    child.kill();
    await new Promise((resolve) => child.once("exit", resolve));
    wss.close();
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // Wait for first connection + initial heartbeat.
  await waitFor(() => sockets.length >= 1 && heartbeats.length >= 1);
  const firstSocket = sockets[0];

  // Dispatch a mutating terminal command that sleeps briefly then appends a marker line,
  // plus an fs.edit mutation, and forcibly drop the WebSocket while in flight.
  const markerFile = path.join(dir, "marker.txt");
  const cmd = process.platform === "win32"
    ? `Start-Sleep -Milliseconds 350; Add-Content -Path '${markerFile}' -Value 'ran'`
    : `sleep 0.35 && echo ran >> '${markerFile}'`;

  firstSocket.send(JSON.stringify({
    requestId: "req-term-1",
    payload: { action: "terminal.exec", command: cmd, cwd: dir, timeoutMs: 5000 },
  }));
  firstSocket.send(JSON.stringify({
    requestId: "req-edit-1",
    payload: { action: "fs.edit", path: targetFile, oldText: "state=v1", newText: "state=v2", expectedReplacements: 1 },
  }));

  // Drop socket while terminal.exec is still running (simulate abrupt 1006 disconnect).
  await new Promise((resolve) => setTimeout(resolve, 120));
  firstSocket.terminate();

  // Agent must reconnect cleanly.
  await waitFor(() => sockets.length >= 2 && heartbeats.length >= 2, 10000);

  // Wait until the in-flight command finished on disk (proving it ran after disconnect and dropped its response).
  await waitFor(async () => {
    try {
      const text = await fs.readFile(markerFile, "utf8");
      return text.includes("ran");
    } catch {
      return false;
    }
  }, 6000);
  // Wait briefly for the agent to attempt sending the response on the closed socket and record it.
  await new Promise((resolve) => setTimeout(resolve, 250));

  // Query live agent config over the reconnected socket to inspect connection impact metrics.
  const secondSocket = sockets[sockets.length - 1];
  secondSocket.send(JSON.stringify({ requestId: "req-cfg-1", payload: { action: "agent.config" } }));
  const cfgResp = await waitFor(() => responses.get("req-cfg-1"), 5000);
  const conn = cfgResp.payload.connection;

  assert.ok(conn.reconnectCount >= 1);
  assert.ok(conn.lastRecoveryMs !== null && conn.lastRecoveryMs >= 0);
  assert.ok(conn.disconnectsWithInFlight >= 1, `Expected disconnectsWithInFlight >= 1, got ${conn.disconnectsWithInFlight}`);
  assert.ok(conn.inFlightAtDisconnectTotal >= 1);
  assert.ok(conn.mutatingInFlightAtDisconnect >= 1);
  assert.ok(conn.responsesDroppedAfterDisconnect >= 1, `Expected dropped response >= 1, got ${conn.responsesDroppedAfterDisconnect}`);
  assert.ok(conn.mutatingResponsesDropped >= 1);

  // Confirm no duplicate execution occurred after reconnect.
  const markerLines = (await fs.readFile(markerFile, "utf8")).trim().split(/\r?\n/).filter(Boolean);
  assert.equal(markerLines.length, 1, "Mutating command must execute at most once (no automatic retry)");
  assert.equal(await fs.readFile(targetFile, "utf8"), "state=v2\n");
});
