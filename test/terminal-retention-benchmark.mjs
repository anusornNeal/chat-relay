// Controlled retention workload, not an OS process or whole-agent benchmark.
// Run this same file against baseline and changed modules in fresh Node processes:
// node test/terminal-retention-benchmark.mjs <absolute agent/terminal-manager.mjs>
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

const source = path.resolve(process.argv[2] || "agent/terminal-manager.mjs");
const sourceHash = createHash("sha256").update(await fs.readFile(source)).digest("hex");
const { TerminalManager } = await import(pathToFileURL(source));
function measure(name, count, chars) {
  const manager = new TerminalManager({ fastExec: false });
  const before = process.memoryUsage(), cpuBefore = process.cpuUsage(), started = performance.now();
  let firstId, lastId;
  for (let index = 0; index < count; index++) {
    const id = "terminal:" + manager.processEpoch + ":fixture-" + index;
    const text = ("capture-" + index + ":" + "x".repeat(chars)).slice(0, chars);
    const chunks = [];
    for (let offset = 0; offset < text.length; offset += 4096) {
      chunks.push({ seq: chunks.length + 1, stream: "stdout", text: text.slice(offset, offset + 4096) });
    }
    // Only inject captured/closed rows: the compared operation is actual
    // TerminalManager cleanup/replay, with identical input on both revisions.
    manager.sessions.set(id, {
      id, processEpoch: manager.processEpoch, type: "command", command: "fixture",
      cwd: process.cwd(), pid: 10000 + index, process: null, closed: true,
      completionSequence: index + 1, status: "exited", exitCode: 0, signal: null,
      startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
      chunks, nextSeq: chunks.length + 1, totalChars: text.length,
      waiters: new Set(), observability: null,
    });
    firstId ??= id; lastId = id;
    manager.list();
  }
  const elapsedMs = performance.now() - started, cpu = process.cpuUsage(cpuBefore);
  const after = process.memoryUsage();
  const result = {
    name, inputSessions: count, outputCharsPerSession: chars,
    retainedSessions: manager.sessions.size,
    retainedOutputChars: [...manager.sessions.values()].reduce((sum, row) => sum + row.totalChars, 0),
    oldestAvailable: manager.read(firstId).error !== "session_not_found",
    newestAvailable: manager.read(lastId).error !== "session_not_found",
    elapsedMs, cpuMicroseconds: cpu.user + cpu.system, memoryBefore: before, memoryAfter: after,
  };
  manager.close();
  return result;
}
console.log(JSON.stringify({
  source, sourceHash, node: process.version, platform: process.platform,
  workload: "closed-session capture/replay retention",
  cases: [measure("small-output-churn", 512, 64), measure("dense-output-churn", 64, 256 * 1024)],
  limitations: [
    "Injects identical already-closed captures; does not measure child launch, I/O or native containment.",
    "Character and session counts are deterministic retained logical data, not measured allocation bytes.",
    "RSS/heap/CPU are incidental process observations without forced GC; not whole-agent or general latency acceptance.",
  ],
}, null, 2));
