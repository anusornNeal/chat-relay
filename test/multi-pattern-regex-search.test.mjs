import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { FileManager } from "../agent/file-manager.mjs";

async function fixture(t) {
  const workspace = path.join(process.cwd(), ".workspace");
  await fs.mkdir(workspace, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workspace, "multi-regex-search-"));
  const root = path.join(dir, "root");
  await fs.mkdir(root, { recursive: true });
  const manager = new FileManager(root);
  t.after(async () => {
    await manager.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { root, manager };
}

test("multi-pattern literal search finds multiple symbols in a single scan with matchedPatterns", async (t) => {
  const { root, manager } = await fixture(t);
  await fs.writeFile(path.join(root, "ScreenA.kt"), "override fun onStart() {}\noverride fun onResume() {}\n", "utf8");
  await fs.writeFile(path.join(root, "ScreenB.kt"), "fun onPause() {}\n", "utf8");
  await fs.writeFile(path.join(root, "ScreenC.kt"), "val tag = \"onStart\"\n", "utf8");

  const res = await manager.startSearch(root, undefined, "content", 20, 4, {
    patterns: ["onResume", "onStart"],
  });
  assert.equal(res.status, "COMPLETED");
  assert.equal(res.totalResults, 2);
  assert.equal(res.results[0].path.endsWith("ScreenA.kt"), true);
  assert.equal(res.results[0].line, 1);
  assert.deepEqual(res.results[0].matchedPatterns.sort(), ["onResume", "onStart"]);
  assert.equal(res.results[1].path.endsWith("ScreenC.kt"), true);
  assert.deepEqual(res.results[1].matchedPatterns, ["onStart"]);

  // Case-sensitive mode respects casing.
  const cs = await manager.startSearch(root, undefined, "content", 20, 0, {
    patterns: ["ONSTART"],
    caseSensitive: true,
  });
  assert.equal(cs.totalResults, 0);

  // Rejects conflicting pattern + patterns or too many patterns.
  await assert.rejects(
    manager.startSearch(root, "a", "content", 10, 0, { patterns: ["b"] }),
    /invalid_pattern/,
  );
  await assert.rejects(
    manager.startSearch(root, undefined, "content", 10, 0, { patterns: Array.from({ length: 11 }, (_, i) => "p" + i) }),
    /invalid_pattern/,
  );
});

test("bounded worker-thread regex search matches code patterns and supports fs_batch", async (t) => {
  const { root, manager } = await fixture(t);
  await fs.writeFile(path.join(root, "Repo.kt"), "suspend fun fetchOrders(): List<Order> = emptyList()\nfun loadCache() = Unit\n", "utf8");
  await fs.writeFile(path.join(root, "Notes.txt"), "nothing relevant here\n", "utf8");

  const res = await manager.startSearch(root, "suspend\\s+fun\\s+fetch\\w+\\(", "content", 20, 3, { regex: true });
  assert.equal(res.status, "COMPLETED");
  assert.equal(res.incomplete, false);
  assert.equal(res.totalResults, 1);
  assert.equal(res.results[0].line, 1);
  assert.deepEqual(res.results[0].matchedPatterns, ["suspend\\s+fun\\s+fetch\\w+\\("]);

  // Works through fs_batch with deduplicatePreviews.
  const batch = await manager.batch([
    { id: "r1", op: "search", path: ".", pattern: "fetch(Orders|Items)", regex: true, searchType: "content", previewLines: 2 },
    { id: "m1", op: "search", path: ".", patterns: ["loadCache", "fetchOrders"], searchType: "content", previewLines: 2 },
  ], undefined, { basePath: root, deduplicatePreviews: true });
  assert.equal(batch.results[0].ok, true);
  assert.equal(batch.results[0].result.totalResults, 1);
  assert.equal(batch.results[1].ok, true);
  assert.equal(batch.results[1].result.totalResults, 1);

  // Rejects invalid regex syntax and overly long regex patterns.
  await assert.rejects(manager.startSearch(root, "[unclosed", "content", 10, 0, { regex: true }), /invalid_regex/);
  await assert.rejects(manager.startSearch(root, "a".repeat(201), "content", 10, 0, { regex: true }), /invalid_regex/);
});

test("catastrophic ReDoS regex is terminated by worker timeout without blocking event loop", async (t) => {
  const { root, manager } = await fixture(t);
  // Classic catastrophic backtracking input: (a+)+$ on "a"*36 + "!"
  await fs.writeFile(path.join(root, "evil.txt"), "a".repeat(36) + "!\n", "utf8");

  let ticks = 0;
  const ticker = setInterval(() => { ticks++; }, 10);
  const started = Date.now();
  let res;
  try {
    res = await manager.startSearch(root, "(a+)+$", "content", 10, 0, {
      regex: true,
      regexFileTimeoutMs: 80,
      regexTotalTimeoutMs: 400,
    });
  } finally {
    clearInterval(ticker);
  }
  const elapsed = Date.now() - started;

  assert.equal(res.status, "COMPLETED");
  assert.equal(res.incomplete, true);
  assert.equal(res.stopReason, "regex_timeout");
  assert.equal(res.skippedFiles, 1);
  assert.ok(elapsed < 1500, `Expected bounded termination, got ${elapsed}ms`);
  assert.ok(ticks >= 1, "Main event loop must remain responsive while worker runs regex");

  // Worker pool recovers cleanly after terminating the timed-out worker.
  await fs.writeFile(path.join(root, "ok.txt"), "healthy_match_123\n", "utf8");
  const recovery = await manager.startSearch(root, "healthy_match_\\d+", "content", 10, 0, {
    regex: true,
    regexFileTimeoutMs: 150,
  });
  assert.equal(recovery.totalResults, 1);
  assert.equal(recovery.results[0].path.endsWith("ok.txt"), true);
});
