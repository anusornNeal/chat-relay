import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import readline from "node:readline";
import { randomUUID } from "node:crypto";

const POWERSHELL_TIMEOUT_MS = 15_000;
const helperPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "windows-desktop-worker.ps1");

export class PersistentDesktopRunner {
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform;
    this.timeoutMs = Number(options.timeoutMs ?? POWERSHELL_TIMEOUT_MS);
    this.spawn = options.spawn ?? spawn;
    this.worker = null;
    this.process = null;
    this.stdout = null;
    this.pending = new Map();
    this.stderr = "";
  }

  ensureStarted() {
    if (this.platform !== "win32") return false;
    if (this.worker && !this.worker.closed && !this.worker.child.killed) {
      return this.worker.child.exitCode === null && this.worker.child.signalCode === null;
    }
    if (this.worker) this.#stopWorker(this.worker, "desktop_worker_exited");

    let child;
    try {
      child = this.spawn("powershell.exe", [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Sta",
        "-ExecutionPolicy", "Bypass", "-File", helperPath,
      ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      return false;
    }

    // Every callback belongs to this child. A delayed exit/error from a retired
    // generation must never clear a replacement worker or settle its requests.
    const worker = {
      child, stdout: readline.createInterface({ input: child.stdout }),
      pending: new Map(), closed: false,
    };
    this.worker = worker;
    this.process = child;
    this.stdout = worker.stdout;
    this.pending = worker.pending;
    this.stderr = "";

    worker.stdout.on("line", line => {
      if (worker.closed) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      this.#settle(worker, message?.id, message?.result ?? { ok: false, error: "desktop_worker_error" });
    });
    child.stderr.on("data", chunk => {
      if (this.worker === worker) this.stderr = (this.stderr + String(chunk)).slice(-8192);
    });
    child.once("close", () => this.#stopWorker(worker, "desktop_worker_exited"));
    // Spawn errors need not emit exit. Pipe errors must also settle promptly,
    // without retrying a request whose delivery may already have occurred.
    child.on("error", () => this.#stopWorker(worker, "desktop_worker_error", true));
    child.stdin.on("error", () => this.#stopWorker(worker, "desktop_worker_error", true));
    return true;
  }

  #settle(worker, id, result) {
    const pending = worker.pending.get(id);
    if (!pending) return;
    worker.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  #stopWorker(worker, error, kill = false) {
    if (worker.closed) return;
    worker.closed = true;
    for (const id of worker.pending.keys()) this.#settle(worker, id, { ok: false, error });
    try { worker.stdout.close(); } catch {}
    if (this.worker === worker) {
      this.worker = null;
      this.process = null;
      this.stdout = null;
    }
    if (kill) { try { worker.child.kill(); } catch {} }
  }

  async run(operation, args) {
    if (!this.ensureStarted() || !this.process?.stdin?.writable) {
      return { ok: false, error: operation === "screenshot" ? "capture_failed" : "input_failed" };
    }
    const worker = this.worker;
    const id = randomUUID();
    const request = JSON.stringify({ id, operation, args: args || {} }) + "\n";
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        // Timeout is an unknown-delivery observation, not a replay permission.
        this.#settle(worker, id, { ok: false, error: operation === "screenshot" ? "capture_timeout" : "input_timeout" });
      }, this.timeoutMs);
      worker.pending.set(id, { resolve, timer });
      const failed = () => this.#settle(worker, id, {
        ok: false, error: operation === "screenshot" ? "capture_failed" : "input_failed",
      });
      try { worker.child.stdin.write(request, error => { if (error) failed(); }); }
      catch { failed(); }
    });
  }

  close() {
    if (this.worker) this.#stopWorker(this.worker, "desktop_worker_exited", true);
  }
}
