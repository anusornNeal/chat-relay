import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { build } from "esbuild";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const primary = path.resolve(repo, "../..", ".."); // worktree path is under owning .workspace/worktrees
const fixtureBase = path.basename(path.dirname(repo.replace(/[\\/]$/, ""))) === "worktrees" ? path.join(primary, ".workspace") : path.join(repo, ".workspace");
async function fixtureDirectory(prefix) {
  await fs.mkdir(fixtureBase, { recursive: true });
  return fs.mkdtemp(path.join(fixtureBase, prefix));
}

test("explicit CLI Full is unavailable rather than silently opening Core", () => {
  const home=fsSync.mkdtempSync(path.join(os.tmpdir(),"relay-missing-release-"));
  try{
    const result = spawnSync(process.execPath, ["bin/chat-relay.js", "remote", "--full", "--headless"], { cwd: repo, env:{...process.env,CHAT_RELAY_HOME:home}, encoding: "utf8", timeout: 5000, windowsHide: true });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    const expected = process.platform === "win32" && process.arch === "x64"
      ? "full_release_unconfigured" : "full_official_target_unsupported";
    assert.match(result.stderr, new RegExp("Full runtime unavailable: " + expected + "\\. No Core fallback was started\\."));
    assert.doesNotMatch(result.stdout, /Starting sign in/);
  }finally{fsSync.rmSync(home,{recursive:true,force:true});}
});

test("real MCP registration rejects session-bound write before any relay/registry call", async t => {
  const directory = await fixtureDirectory("full-contract-mcp-");
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const bundle = await build({
    stdin: { contents: 'export { createMcpServer } from "./src/worker-app";', resolveDir: repo, sourcefile: "full-fixture.ts" },
    bundle: true, format: "esm", platform: "node", packages: "external", write: false,
    plugins: [{ name: "cloudflare-stub", setup(b) {
      b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "stub", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class DurableObject {}" }));
    } }],
  });
  const file = path.join(directory, "worker.mjs");
  await fs.writeFile(file, bundle.outputFiles[0].text);
  const { createMcpServer } = await import(pathToFileURL(file).href);
  let accesses = 0;
  const deny = { idFromName: () => { accesses++; throw Error("unexpected external call"); } };
  const server = createMcpServer({ REGISTRY: deny, RELAY: deny }, { id: "other-owner", email: "fixture@example.invalid", admin: false }, "write_file");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "full-fixture", version: "1.0.0" });
  t.after(() => client.close());
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const catalog = await client.listTools();
  assert.equal(Object.hasOwn(catalog.tools[0].inputSchema.properties,"taskSessionId"),false);
  const result = await client.callTool({ name: "write_file", arguments: { agentId: "fixture", taskSessionId: "other-session", path: "fixture.txt", content: "must not write", mode: "rewrite" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /taskSessionId|full_unavailable|unrecognized/i);
  assert.equal(accesses, 0);
});

test("real local agent preserves legacy operation and refuses explicit Full write; opt-in events correlate", async t => {
  const directory = await fixtureDirectory("full-contract-agent-");
  const root = path.join(directory, "project");
  await fs.mkdir(root);
  const target = path.join(root, "file.txt");
  await fs.writeFile(target, "original");
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let child, conn, hello, log = "";
  const pending = new Map(), events = [];
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await Promise.race([exited, wait(3000)]);
    }
    for (const socket of wss.clients) socket.terminate();
    await new Promise(resolve => wss.close(resolve));
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(Error("fixture_closed")); }
    await fs.rm(directory, { recursive: true, force: true });
  });
  await once(wss, "listening");
  wss.on("connection", socket => {
    conn = socket;
    socket.on("message", raw => {
      const m = JSON.parse(String(raw));
      if (m.control === "agent_hello") { hello = m; return; }
      if (m.control === "agent_heartbeat") { socket.send(JSON.stringify({ control: "agent_heartbeat_ack", connectionGeneration: 1 })); return; }
      const entry = pending.get(m.requestId);
      if (!entry) return;
      pending.delete(m.requestId); clearTimeout(entry.timer); entry.resolve(m.payload);
    });
  });
  child = spawn(process.execPath, ["agent/local-agent.mjs"], { cwd: repo, env: { ...process.env, RELAY_URL: "http://127.0.0.1:" + wss.address().port, AGENT_TOKEN: "fixture-only", AGENT_ID: "full-fixture", TERMINAL_ENABLED: "0", DESKTOP_ENABLED: "0", ALLOWED_ROOTS: root, CHAT_RELAY_UI: "plain", CHAT_RELAY_HOME: directory, CHAT_RELAY_USAGE_DISABLED: "1", CHAT_RELAY_FULL_EVENTS: "1" }, stdio: ["ignore","pipe","pipe","ipc"], windowsHide: true });
  child.stdout.on("data", x => { log = (log + x).slice(-2000); });
  child.stderr.on("data", x => { log = (log + x).slice(-2000); });
  child.on("message", m => { if (m.type === "chat-relay-full-events") events.push(...m.events); });
  for (let i = 0; i < 100 && !hello && child.exitCode === null; i++) await wait(30);
  assert.ok(hello, log);
  assert.ok(!hello.capabilities.some(c => c.startsWith("full.")));
  async function request(payload) {
    const requestId = randomUUID();
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => { pending.delete(requestId); reject(Error("fixture_timeout")); }, 3000);
      pending.set(requestId,{resolve,reject,timer});
      conn.send(JSON.stringify({requestId,payload}));
    });
  }
  const read = await request({ action: "fs.read", path: target, observability: { activityId: "act_1", toolCallId: "tc_1", userId: "not-authority" } });
  assert.equal(read.content, "original");
  const denied = await request({ action: "fs.write", path: target, content: "changed", taskSessionId: "task-foreign" });
  assert.equal(denied.error, "full_unavailable");
  assert.equal(await fs.readFile(target,"utf8"), "original");
  for (let i=0;i<40 && events.length<4;i++) await wait(25);
  assert.equal(events.length,4);
  assert.equal(events[0].activityId,"act_1");
  assert.equal(events[1].toolCallId,"tc_1");
  assert.equal(events[0].type,"tool.accepted");
  assert.equal(events[1].type,"tool.completed");
  assert.equal(events[3].ok,false);
  assert.ok(!JSON.stringify(events).includes("not-authority"));
  assert.ok(!JSON.stringify(events).includes(target));
});
