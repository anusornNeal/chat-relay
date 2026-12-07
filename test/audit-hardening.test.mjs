import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { assertSameFixtureDirectory } from "./fixtures/canonical-directory.mjs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { AgentConnectionState } from "../agent/connection-state.mjs";
import { TerminalManager } from "../agent/terminal-manager.mjs";
import { ProcessManager } from "../agent/process-manager.mjs";
import { powerShellLiteral } from "../agent/windows-powershell.mjs";
import { validateVerificationUrl, browserLaunchSpec } from "../cli/device-login.mjs";
import { configPath, loadConfig } from "../cli/config.mjs";
import { startGoogleLogin, finishGoogleLogin } from "../src/google-auth.ts";
import { revokeAgentSocket, selectLatestAgentSocket } from "../src/agent-state.ts";

const windows = process.platform === "win32";
const env = { GOOGLE_CLIENT_ID: "fixture-client", GOOGLE_CLIENT_SECRET: "fixture-secret" };
const base = "https://relay.invalid";
function mockStateStore() {
  const states = new Map();
  let consumes = 0;
  return {
    get consumes() { return consumes; },
    states,
    async call(route, body) {
      if (route.endsWith("/create")) {
        states.set(body.state, structuredClone(body));
        return Response.json({ ok: true });
      }
      consumes++;
      const state = states.get(body.state);
      states.delete(body.state);
      return Response.json(state ?? {}, { status: state ? 200 : 404 });
    },
  };
}
async function start(store) {
  const result = await startGoogleLogin(new Request(base + "/admin/google/start"), env,
    "", {}, store?.call.bind(store));
  const location = new URL(result.headers.get("location"));
  return {
    state: location.searchParams.get("state"), nonce: location.searchParams.get("nonce"),
    cookie: result.headers.get("set-cookie").split(";")[0],
  };
}
function callback(state, cookie, query = "error=access_denied") {
  return new Request(base + "/admin/google/callback?state=" + state + "&" + query,
    { headers: cookie ? { cookie } : {} });
}
async function invalid(result) {
  assert.equal(result.ok, false);
  assert.equal(result.response.status, 400);
  assert.match(await result.response.text(), /state is invalid or expired/);
}

test("Google callback rejects missing, malformed or mismatched browser state before consuming server state", async () => {
  const store = mockStateStore();
  const a = await start(store), b = await start(store);
  for (const cookie of ["", "chat_relay_google_oauth=%zz", b.cookie]) {
    await invalid(await finishGoogleLogin(callback(a.state, cookie), env, store.call.bind(store)));
  }
  assert.equal(store.consumes, 0);
  assert.equal(store.states.size, 2);
});

test("Google callback binds PKCE to the browser and consumes state exactly once", async t => {
  const store = mockStateStore(), flow = await start(store);
  const verifier = store.states.get(flow.state).verifier;
  const claims = { iss: "https://accounts.google.com", aud: env.GOOGLE_CLIENT_ID,
    sub: "fixture-sub", email: "fixture@example.invalid", email_verified: true,
    nonce: flow.nonce, exp: Math.floor(Date.now() / 1000) + 600 };
  let providerCalls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    providerCalls++;
    if (String(url).endsWith("/token")) {
      assert.equal(options.body.get("code_verifier"), verifier);
      return Response.json({ id_token: "fixture." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture" });
    }
    assert.match(String(url), /^https:\/\/oauth2\.googleapis\.com\/tokeninfo/);
    return Response.json(claims);
  });
  const req = () => callback(flow.state, flow.cookie, "code=fixture-code");
  const success = await finishGoogleLogin(req(), env, store.call.bind(store));
  assert.equal(success.ok, true);
  assert.equal(success.identity.sub, claims.sub);
  await invalid(await finishGoogleLogin(req(), env, store.call.bind(store)));
  assert.equal(providerCalls, 2);
  assert.equal(store.consumes, 2);
});

test("expired signed state is rejected even if the caller retains the original cookie", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const store = mockStateStore(), flow = await start(store);
  const standalone = await start();
  now += 10 * 60_000 + 1;
  await invalid(await finishGoogleLogin(callback(flow.state, flow.cookie), env, store.call.bind(store)));
  await invalid(await finishGoogleLogin(callback(standalone.state, standalone.cookie), env));
  assert.equal(store.consumes, 0);
});

test("device browser launch treats an ordinary query ampersand as URL data, not command syntax", () => {
  const url = validateVerificationUrl(base + "/device?user_code=ABCD-EFGH&next=fixture", base);
  const spec = browserLaunchSpec(url, "win32");
  assert.notEqual(spec.file.toLowerCase(), "cmd.exe");
  assert.equal(spec.args.at(-1), url);
  for (const candidate of ["https://other.invalid/device", "file:///tmp/test", base + "/device\n", "https://user@relay.invalid/device"]) {
    assert.throws(() => validateVerificationUrl(candidate, base));
  }
  assert.equal(validateVerificationUrl("http://localhost:8787/device", "http://localhost:8787"), "http://localhost:8787/device");
});

test("fresh CLI ignores CWD legacy credentials and allows only explicit absolute migration", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-audit-config-"));
  const home = path.join(dir, "home");
  const cwd = process.cwd();
  const keys = ["CHAT_RELAY_HOME", "CHAT_RELAY_SECRET_STORE", "CHAT_RELAY_LEGACY_CONFIG"];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.env.CHAT_RELAY_HOME = home;
    process.env.CHAT_RELAY_SECRET_STORE = "file";
    delete process.env.CHAT_RELAY_LEGACY_CONFIG;
    process.chdir(dir);
    const legacy = path.join(dir, ".dev.vars");
    fs.writeFileSync(legacy, "RELAY_URL=https://untrusted.invalid\nCALLER_TOKEN=fixture-user\nAGENT_TOKEN=fixture-agent\n");
    assert.equal(loadConfig(), null);
    assert.equal(fs.existsSync(configPath()), false);
    process.env.CHAT_RELAY_LEGACY_CONFIG = ".dev.vars";
    assert.throws(() => loadConfig(), /absolute path/);
    process.env.CHAT_RELAY_LEGACY_CONFIG = legacy;
    assert.equal(loadConfig().relayUrl, "https://untrusted.invalid");
    assert.equal(loadConfig().agentToken, "fixture-agent");
  } finally {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("PowerShell data literal round trips typographic quotes and metacharacters", { skip: !windows }, () => {
  const value = "fixture " + String.fromCharCode(0x27, 0x2018, 0x2019, 0x201a, 0x201b) + "; & $ | Unicode";
  const result = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::Write([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(" + powerShellLiteral(value) + ")))"],
    { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(Buffer.from(result.stdout.trim(), "base64").toString("utf16le"), value);
});

test("process filtering and persistent exec accept a typographic apostrophe as data", { skip: !windows, timeout: 20000 }, async () => {
  const marker = "relay-fixture-not-a-process-" + String.fromCharCode(0x2019);
  // An actual WMI process query; no extra commands are embedded in the input.
  assert.ok(Array.isArray(await new ProcessManager().list(marker)));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-cwd-" + String.fromCharCode(0x2019)));
  const manager = new TerminalManager();
  try {
    const result = await manager.exec("[Console]::Write((Get-Location).Path)", dir, 8000);
    assert.equal(result.ok, true, result.error);
    // Get-Location may expand an 8.3 or junction spelling of TEMP.
    // Compare existing directory identities without changing the input under test.
    assertSameFixtureDirectory(result.stdout.trim(), dir);
  } finally { await manager.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a long stable connection gets one fast retry, failed handshakes then back off", () => {
  const state = new AgentConnectionState();
  const now = 1_000;
  state.markConnecting(now);
  state.markConnected(now);
  assert.equal(state.disconnectDelay(1006, "socket_closed", { now: now + 31_000, random: () => 0.5 }), 250);
  assert.equal(state.connectedAt, null);
  assert.equal(state.lastConnectionDurationMs, 31_000);
  const delays = [];
  for (let i = 0; i < 5; i++) {
    state.markConnecting(now + 32_000 + i * 1000);
    delays.push(state.disconnectDelay(1006, "socket_closed", { now: now + 32_500 + i * 1000, random: () => 0.5 }));
    assert.equal(state.lastConnectionDurationMs, null);
  }
  assert.deepEqual(delays, [4000, 8000, 16000, 30000, 30000]);
  state.markConnected(now + 100_000);
  assert.equal(state.disconnectDelay(1006, "socket_closed", { now: now + 131_000 }), 250);
});

test("revocation fences socket recovery before closing, even if the close fails", () => {
  let attachment = { connectionGeneration: 3 };
  const events = [];
  const socket = {
    deserializeAttachment: () => attachment,
    serializeAttachment: value => { attachment = value; events.push("fence"); },
    send: value => { assert.equal(JSON.parse(value).control, "credential_revoked"); events.push("send"); },
    close: code => { assert.equal(code, 4001); events.push("close"); throw Error("peer delayed close"); },
  };
  revokeAgentSocket(socket);
  assert.deepEqual(events, ["fence", "send", "close"]);
  assert.equal(selectLatestAgentSocket([socket]), null);
  assert.equal(selectLatestAgentSocket([{ deserializeAttachment: () => attachment }]), null);
  const fresh = { deserializeAttachment: () => ({ connectionGeneration: 4 }) };
  assert.equal(selectLatestAgentSocket([socket, fresh]), fresh);
});

async function until(predicate) {
  const end = Date.now() + 8000;
  while (!predicate()) {
    assert.ok(Date.now() < end, "fixture did not settle");
    await pause(25);
  }
}
const longCommand = windows ? "Start-Sleep -Seconds 30" : "sleep 30";

test("terminal close stops active sessions and batch work, cancels queued work, and fences new work", { timeout: 20000 }, async () => {
  const manager = new TerminalManager({ fastExec: false, batchConcurrency: 1 });
  const session = manager.start(longCommand, process.cwd());
  const batch = manager.batchStart([longCommand, longCommand], { concurrency: 1, timeoutMs: 15000 });
  const direct = manager.exec(longCommand, process.cwd(), 15000);
  try {
    assert.equal(manager.read(session.sessionId).status, "running");
    assert.equal(manager.batchStatus(batch.batchId).counts.queued, 1);
    const closing = manager.close();
    assert.equal(manager.close(), closing);
    await closing;
    await until(() => manager.read(session.sessionId).status !== "running");
    await until(() => manager.batchStatus(batch.batchId).counts.cancelled === 2);
    assert.equal((await direct).ok, false);
    assert.throws(() => manager.start(longCommand, process.cwd()), /terminal_closed/);
    assert.equal((await manager.exec(longCommand, process.cwd())).error, "terminal_closed");
  } finally { await manager.close(); }
});

test("closing the persistent pool during startup or active execution settles both active and queued calls", { timeout: 15000 }, async () => {
  const manager = new TerminalManager({ fastExec: true, fastExecPoolSize: 1 });
  const first = manager.exec(longCommand, process.cwd(), 12000);
  const second = manager.exec(longCommand, process.cwd(), 12000);
  await manager.close();
  assert.equal((await first).error, "terminal_closed");
  assert.equal((await second).error, "terminal_closed");
});
