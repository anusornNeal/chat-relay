import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { FileManager } from "../agent/file-manager.mjs";
import { buildEditMismatchHint, EditMismatchError } from "../agent/edit-mismatch-hint.mjs";
import { toolErrorGuidance } from "../agent/tool-error-guidance.mjs";

async function fixture(t) {
  const workspace = path.join(process.cwd(), ".workspace");
  await fs.mkdir(workspace, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workspace, "edit-mismatch-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "root");
  const outside = path.join(dir, "outside");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  return { root, outside, manager: new FileManager(root) };
}

test("fs.edit returns bounded nearest candidate when actual === 0 and never auto-applies", async (t) => {
  const { root, manager } = await fixture(t);
  const file = path.join(root, "HomeViewModel.kt");
  const original = [
    "class HomeViewModel {",
    "    fun loadItems(forceRefresh: Boolean) {",
    "        val cached = repository.getCachedItems()",
    "        if (!forceRefresh && cached.isNotEmpty()) return",
    "        repository.fetchRemoteItems()",
    "    }",
    "}",
    "",
  ].join("\n");
  await fs.writeFile(file, original, "utf8");

  const staleOld = [
    "    fun loadItems(forceRefresh: Boolean) {",
    "        val cached = repository.getCached()",
    "        if (!forceRefresh && cached.isNotEmpty()) return",
    "        repository.fetchRemoteItems()",
    "    }",
  ].join("\n");

  let caught = null;
  try {
    await manager.edit(file, staleOld, "    fun loadItems() {}");
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof EditMismatchError);
  assert.equal(caught.message, "replacement_count_mismatch:0");
  assert.equal(caught.mismatch.editIndex, 0);
  assert.equal(caught.mismatch.expected, 1);
  assert.equal(caught.mismatch.actual, 0);
  assert.equal(caught.mismatch.sourceState, "disk");
  assert.equal(caught.mismatch.matchLines, null);
  assert.ok(caught.mismatch.candidate);
  assert.ok(caught.mismatch.candidate.similarity >= 0.7);
  assert.ok(caught.mismatch.candidate.startLine >= 1 && caught.mismatch.candidate.startLine <= 2);
  assert.match(caught.mismatch.candidate.snippet, /getCachedItems/);
  // File must remain untouched (no fuzzy auto-apply).
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("fs.edit returns matchLines instead of similarity when multiple matches exist", async (t) => {
  const { root, manager } = await fixture(t);
  const file = path.join(root, "dup.js");
  const original = "const a = fetchData();\nconst b = 1;\nconst c = fetchData();\nconst d = fetchData();\n";
  await fs.writeFile(file, original, "utf8");

  let caught = null;
  try {
    await manager.edit(file, "fetchData()", "loadData()", 1);
  } catch (error) {
    caught = error;
  }

  assert.ok(caught instanceof EditMismatchError);
  assert.equal(caught.message, "replacement_count_mismatch:3");
  assert.equal(caught.mismatch.expected, 1);
  assert.equal(caught.mismatch.actual, 3);
  assert.equal(caught.mismatch.candidate, null);
  assert.deepEqual(caught.mismatch.matchLines.map((m) => m.line), [1, 3, 4]);
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("fs.editMany marks in_memory_intermediate on second edit failure and leaves disk unchanged", async (t) => {
  const { root, manager } = await fixture(t);
  const file = path.join(root, "multi.txt");
  const original = "alpha = 1\nbeta = 2\ngamma = 3\n";
  await fs.writeFile(file, original, "utf8");

  const result = await manager.editMany([
    {
      op: "edit",
      path: "multi.txt",
      edits: [
        { oldText: "alpha = 1", newText: "alpha = 10" },
        { oldText: "beta = 200", newText: "beta = 20" },
      ],
    },
  ], root);

  assert.equal(result.ok, false);
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].error, "replacement_count_mismatch:0");
  assert.equal(result.results[0].mismatch.editIndex, 1);
  assert.equal(result.results[0].mismatch.sourceState, "in_memory_intermediate");
  assert.ok(result.results[0].mismatch.candidate);
  assert.match(result.results[0].mismatch.candidate.snippet, /alpha = 10/);
  assert.equal(await fs.readFile(file, "utf8"), original);
});

test("mismatch hint skips similarity scan on files over 256 KiB and does not leak unauthorized paths", async (t) => {
  const { outside, manager } = await fixture(t);
  const secret = path.join(outside, "secret.txt");
  await fs.writeFile(secret, "top secret token\n", "utf8");
  await assert.rejects(manager.edit(secret, "top secret", "nope"), /path_not_allowed/);

  const large = "const line = 1;\n".repeat(20_000);
  const hint = buildEditMismatchHint({ text: large, oldText: "const missing = 2;", expected: 1, actual: 0 });
  assert.equal(hint.candidate, null);
  assert.equal(hint.hintSkippedReason, "file_too_large_for_hint");

  const advice = toolErrorGuidance("fs.edit", "replacement_count_mismatch:0");
  assert.equal(advice.errorCode, "replacement_count_mismatch");
  assert.equal(advice.suggestedTool, "read_file");
  assert.match(advice.suggestedAction, /mismatch\.candidate/);
});
