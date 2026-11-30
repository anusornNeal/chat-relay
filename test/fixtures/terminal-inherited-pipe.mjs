import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [mode, directory] = process.argv.slice(2);
const marker = name => path.join(directory, name);
if (mode === "descendant") {
  // Pipe abandonment is not termination. This fixture stays alive until its
  // private stop marker (or bounded watchdog), even if a write sees EPIPE.
  process.stdout.on("error", () => {});
  process.stderr.on("error", () => {});
  process.on("exit", code => {
    try { writeFileSync(marker("stopped.json"), JSON.stringify({ pid: process.pid, code })); } catch {}
  });
  writeFileSync(marker("ready.json"), JSON.stringify({ pid: process.pid }));
  process.stdout.write("descendant-ready\n");
  process.stderr.write("descendant-tail\n");
  setInterval(() => { if (existsSync(marker("stop"))) process.exit(0); }, 25);
  setTimeout(() => process.exit(2), 15000);
} else if (mode === "root") {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "descendant", directory], {
    // Windows libuv kills non-detached children when this root exits. The
    // fixture needs independent lifetime while deliberately inheriting pipes.
    stdio: ["ignore", 1, 2], windowsHide: true, detached: process.platform === "win32",
  });
  child.once("error", error => {
    writeFileSync(marker("spawn-error"), String(error));
    process.exit(1);
  });
  child.once("spawn", () => {
    writeFileSync(marker("child.json"), JSON.stringify({ pid: child.pid }));
    child.unref();
    process.stdout.write("root-exit\n", () => process.exit(0));
  });
} else {
  throw Error("unknown terminal pipe fixture mode");
}
