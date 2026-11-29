import net from "node:net";
import { timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export const MAX_FRAME_BYTES = 65536;
function authenticate(expected, actual) {
  if (typeof actual !== "string" || actual.length !== expected.length) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a,b);
}
export function createMockHost({ token, onSnapshot = () => {} }) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw Error("invalid_spike_token");
  let job = null, child = null, revision = 0, stopping = false;
  const sockets = new Set();
  const history = [];
  function record(message) {
    history.push({ at: new Date().toISOString(), message });
    if (history.length > 64) history.shift();
    revision++;
  }
  function snapshot() {
    return {
      revision, connected: true, mode: "prototype",
      sessions: [
        { id: "rel43", project: "Chat Relay", title: "REL-43 Shared contracts", status: "working", changes: ["packages/full-contracts/index.mjs", "agent/full-bridge.mjs"] },
        { id: "rel44", project: "Chat Relay", title: "REL-44 Platform feasibility — long title for compact layout", status: "prototype", changes: ["spikes/full-platform/src/App.svelte"] },
      ],
      activity: history.slice().reverse(), job: job ? { ...job } : null,
      output: "Mock host output only.\n" + history.map(x => x.at + " " + x.message).join("\n"),
    };
  }
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.setTimeout(3000, () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let chunks = [], size = 0, handled = false;
    const respond = value => {
      if (handled) return;
      handled = true;
      socket.end(JSON.stringify(value) + "\n");
    };
    socket.on("data", chunk => {
      if (handled) return;
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) return respond({ error: "frame_too_large" });
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      let message;
      try { message = JSON.parse(Buffer.concat(chunks).toString("utf8").trim()); }
      catch { return respond({ error: "invalid_json" }); }
      chunks = [];
      if (!authenticate(token, message?.token)) return respond({ error: "unauthorized" });
      if (message.operation !== "snapshot") return respond({ error: "unsupported_operation" });
      const value = snapshot();
      respond(value);
      // Benchmark probes must not masquerade as native GUI readiness.
      if (message.client !== "benchmark") onSnapshot();
    });
  });
  server.maxConnections = 8;
  async function start() {
    await new Promise((resolve,reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
    });
    record("Mock host connected. No cloud runner created.");
    return server.address().port;
  }
  function startJob(durationMs = 12000) {
    if (stopping || child) throw Error("job_already_running");
    if (!Number.isInteger(durationMs) || durationMs < 100 || durationMs > 60000) throw Error("invalid_duration");
    job = { state: "running", startedAt: new Date().toISOString(), exitCode: null };
    child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), Number(process.argv[1]))", String(durationMs)], { stdio: "ignore", windowsHide: true });
    const owned = child;
    record("Owned disposable job started");
    owned.once("error", () => { job.state = "outcome-unknown"; record("Job spawn error"); child = null; });
    owned.once("exit", (code,signal) => {
      job = { ...job, state: "exited", exitCode: code, signal, endedAt: new Date().toISOString() };
      if (child === owned) child = null;
      record("Owned job exited: " + String(code ?? signal));
    });
    return snapshot().job;
  }
  async function stop() {
    if (stopping) return;
    stopping = true;
    for (const socket of sockets) socket.destroy();
    if (child) {
      const owned = child;
      const exited = new Promise(resolve => { owned.once("exit", resolve); owned.once("error",resolve); });
      owned.kill(); // only the disposable child started by this prototype
      await exited;
    }
    await new Promise(resolve => server.close(resolve));
  }
  return { start, snapshot, startJob, stop };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const host = createMockHost({ token: process.env.RELAY_SPIKE_TOKEN, onSnapshot: () => process.send?.({type:"snapshot"}) });
  const port = await host.start();
  process.send?.({type:"ready",port});
  process.on("message", async message => {
    if (message?.type === "start-job") { host.startJob(message.durationMs); process.send?.({type:"job-started"}); }
    if (message?.type === "stop") { await host.stop(); process.exit(0); }
  });
  process.once("disconnect", async () => { await host.stop(); process.exit(0); });
  process.once("SIGTERM", async () => { await host.stop(); process.exit(0); });
}
