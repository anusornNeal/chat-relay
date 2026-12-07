import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import path from "node:path";
import { FileManager } from "../agent/file-manager.mjs";

async function fixture(t) {
  const workspace = path.join(process.cwd(), ".workspace");
  await fs.mkdir(workspace, { recursive: true });
  const dir = await fs.mkdtemp(path.join(workspace, "file-tail-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, "root");
  const outside = path.join(dir, "outside");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  return { root, outside, manager: new FileManager(root) };
}

test("tail reads large >3 MiB log from EOF via backward chunks without failing file_too_large", async (t) => {
  const { root, manager } = await fixture(t);
  const logFile = path.join(root, "large.log");
  const prefix = "x".repeat(95) + "\n"; // 96 bytes/line
  const headerBlock = prefix.repeat(35_000); // ~3.36 MiB (> 2 MiB MAX_READ_BYTES*8)
  const tailLines = [
    "2026-12-07 INFO step-1 complete",
    "2026-12-07 WARN retry=1",
    "2026-12-07 INFO build succeeded",
  ];
  await fs.writeFile(logFile, headerBlock + tailLines.join("\n") + "\n", "utf8");

  // Standard full read rejects >2 MiB files, whereas tail succeeds via backward chunking.
  await assert.rejects(manager.read(logFile, 0, 10), /file_too_large/);

  const res = await manager.read(logFile, undefined, undefined, undefined, 3);
  assert.equal(res.mode, "tail");
  assert.equal(res.requestedTail, 3);
  assert.equal(res.length, 3);
  assert.equal(res.totalLines, null);
  assert.equal(res.truncated, false);
  assert.equal(res.content, tailLines.join("\n"));
  assert.ok(res.startByte > 3_000_000);
  assert.ok(res.snapshotSize > res.startByte);
  assert.equal(res.nextOffset, null);
});

test("tail preserves CRLF, Thai/emoji UTF-8 multibyte boundaries, and empty files", async (t) => {
  const { root, manager } = await fixture(t);
  const crlfFile = path.join(root, "crlf.log");
  await fs.writeFile(crlfFile, "บรรทัดหนึ่ง 🚀\r\nบรรทัดสอง ทดสอบ\r\nบรรทัดสาม จบ\r\n", "utf8");

  const res = await manager.read(crlfFile, undefined, undefined, undefined, 2);
  assert.equal(res.length, 2);
  assert.equal(res.totalLines, 3);
  assert.equal(res.content, "บรรทัดสอง ทดสอบ\nบรรทัดสาม จบ");
  assert.equal(res.truncated, false);

  // Force chunk boundary across multibyte Thai text (>16 KiB).
  const multiFile = path.join(root, "thai-chunk.log");
  const line = "ข้อมูลบันทึกภาษาไทยเพื่อทดสอบขอบเขตบัฟเฟอร์ 1234567890 🎯\n";
  await fs.writeFile(multiFile, line.repeat(600) + "บรรทัดสุดท้าย-OK\n", "utf8");
  const chunked = await manager.read(multiFile, undefined, undefined, undefined, 2);
  assert.equal(chunked.length, 2);
  assert.equal(chunked.content.includes("\uFFFD"), false);
  assert.ok(chunked.content.endsWith("บรรทัดสุดท้าย-OK"));

  const emptyFile = path.join(root, "empty.log");
  await fs.writeFile(emptyFile, "", "utf8");
  const emptyRes = await manager.read(emptyFile, undefined, undefined, undefined, 10);
  assert.equal(emptyRes.length, 0);
  assert.equal(emptyRes.totalLines, 0);
  assert.equal(emptyRes.content, "");
  assert.equal(emptyRes.snapshotSize, 0);
});

test("tail bounds huge single lines, rejects ambiguous offset+tail, and respects allowedRoots", async (t) => {
  const { root, outside, manager } = await fixture(t);
  const hugeLine = path.join(root, "one-line.log");
  await fs.writeFile(hugeLine, "A".repeat(4000) + "TAIL_END", "utf8");

  const bounded = await manager.read(hugeLine, undefined, undefined, 1024, 5);
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.contentBytes <= 1024);
  assert.ok(bounded.content.endsWith("TAIL_END"));

  await assert.rejects(manager.read(hugeLine, 0, 10, undefined, 5), /invalid_read_range/);
  await assert.rejects(manager.read(hugeLine, undefined, 10, undefined, 0), /invalid_read_range/);

  const binFile = path.join(root, "bin.dat");
  await fs.writeFile(binFile, Buffer.from([0x41, 0x00, 0x42, 0x0a]));
  await assert.rejects(manager.read(binFile, undefined, undefined, undefined, 5), /binary_file_not_supported/);

  const secret = path.join(outside, "secret.log");
  await fs.writeFile(secret, "secret\n", "utf8");
  await assert.rejects(manager.read(secret, undefined, undefined, undefined, 5), /path_not_allowed/);
});

test("tail works inside read_multiple_files and fs_batch with isolated errors", async (t) => {
  const { root, manager } = await fixture(t);
  const a = path.join(root, "a.log");
  const b = path.join(root, "b.log");
  await fs.writeFile(a, "a1\na2\na3\n", "utf8");
  await fs.writeFile(b, "b1\nb2\nb3\n", "utf8");

  const many = await manager.readMany([
    { path: "a.log", tail: 2 },
    { path: "b.log", offset: 0, tail: 2 },
  ], undefined, root);
  assert.equal(many.files[0].ok, true);
  assert.equal(many.files[0].mode, "tail");
  assert.equal(many.files[0].content, "a2\na3");
  assert.equal(many.files[1].ok, false);
  assert.equal(many.files[1].error, "invalid_read_range");

  const batch = await manager.batch([
    { id: "tail-a", op: "read", path: "a.log", tail: 1 },
    { id: "head-b", op: "read", path: "b.log", offset: 0, length: 1 },
  ], undefined, { basePath: root });
  assert.equal(batch.results[0].ok, true);
  assert.equal(batch.results[0].result.content, "a3");
  assert.equal(batch.results[1].ok, true);
  assert.equal(batch.results[1].result.content, "b1");
});
