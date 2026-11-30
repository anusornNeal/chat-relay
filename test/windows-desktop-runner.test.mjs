import assert from "node:assert/strict";
import test from "node:test";
import { PersistentDesktopRunner } from "../agent/windows-desktop-runner.mjs";
import { terminalChildFixture } from "./fixtures/terminal-session-child.mjs";

function fixture(t, options = {}) {
  const pipes = terminalChildFixture();
  const requests = new Map();
  const runner = new PersistentDesktopRunner({
    platform: "win32", timeoutMs: 1000, ...options,
    spawn: (...args) => {
      const child = pipes.spawnSession(...args);
      const rows = [];
      requests.set(child, rows);
      child.stdin.on("data", chunk => rows.push(JSON.parse(String(chunk))));
      return child;
    },
  });
  const respond = (child, index, result = { ok: true }) => {
    child.stdout.write(JSON.stringify({ id: requests.get(child)[index].id, result }) + "\n");
  };
  t.after(() => {
    runner.close();
    for (const child of pipes.children) {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
    }
  });
  return { runner, pipes, requests, respond };
}

test("retired worker callbacks cannot settle or clear a replacement generation", async t => {
  const { runner, pipes, requests, respond } = fixture(t);
  const first = runner.run("step", { actions: [{ type: "wait", ms: 0 }] });
  const old = pipes.children[0];
  runner.close();
  assert.equal((await first).error, "desktop_worker_exited");
  assert.equal(runner.pending.size, 0);
  const next = runner.run("screenshot", {});
  const current = pipes.children[1];
  assert.equal(requests.get(old).length, 1);
  assert.equal(requests.get(current).length, 1);
  old.emit("close", 0, null);
  old.emit("error", new Error("late old error"));
  old.stderr.write("old stderr must not contaminate current worker");
  assert.equal(runner.process, current);
  assert.equal(runner.stderr, "");
  assert.equal(runner.pending.size, 1);
  respond(current, 0, { ok: true, generation: 2 });
  assert.deepEqual(await next, { ok: true, generation: 2 });
  assert.equal(runner.pending.size, 0);
});

test("failed spawn settles without an exit event and permits a new explicit call", async t => {
  const { runner, pipes, respond } = fixture(t);
  const failed = runner.run("step", {});
  const child = pipes.children[0];
  child.pid = undefined;
  child.emit("error", Object.assign(new Error("spawn failure"), { code: "ENOENT" }));
  assert.equal(runner.pending.size, 0);
  assert.equal(runner.process, null);
  assert.equal((await failed).error, "desktop_worker_error");
  const next = runner.run("step", {});
  respond(pipes.children[1], 0);
  assert.equal((await next).ok, true);
});

test("stdin failure settles every outstanding request once without replay", async t => {
  const { runner, pipes, requests } = fixture(t);
  const calls = [runner.run("step", {}), runner.run("screenshot", {})];
  const child = pipes.children[0];
  child.stdin.emit("error", new Error("broken pipe"));
  const results = await Promise.all(calls);
  assert.ok(results.every(result => result.error === "desktop_worker_error"));
  assert.equal(requests.get(child).length, 2);
  assert.equal(runner.pending.size, 0);
  assert.equal(runner.process, null);
  child.emit("close", 1, null);
});

test("timeout drops its waiter but never retries or converts late delivery to success", async t => {
  const { runner, pipes, requests, respond } = fixture(t, { timeoutMs: 15 });
  const result = await runner.run("step", {});
  const child = pipes.children[0];
  assert.equal(result.error, "input_timeout");
  assert.equal(requests.get(child).length, 1);
  assert.equal(runner.pending.size, 0);
  respond(child, 0, { ok: true, late: true });
  assert.equal(result.error, "input_timeout");
  assert.equal(requests.get(child).length, 1);
  const explicitNext = runner.run("step", {});
  respond(child, 1);
  assert.equal((await explicitNext).ok, true);
  assert.equal(requests.get(child).length, 2);
});

test("final reply can drain after exit and malformed replies do not crash the worker", async t => {
  const { runner, pipes, respond } = fixture(t);
  const pending = runner.run("step", {});
  const child = pipes.children[0];
  child.stdout.write("not json\nnull\n{}\n");
  pipes.exit(child);
  respond(child, 0, { ok: true, finalReply: true });
  pipes.close(child);
  assert.deepEqual(await pending, { ok: true, finalReply: true });
  assert.equal(runner.process, null);
  assert.equal(runner.pending.size, 0);
});

test("synchronous spawn failure returns the existing failure contract", async () => {
  const runner = new PersistentDesktopRunner({ platform: "win32", spawn: () => { throw Error("spawn"); } });
  assert.deepEqual(await runner.run("screenshot", {}), { ok: false, error: "capture_failed" });
  assert.equal(runner.process, null);
  runner.close();
});
