import { Worker, isMainThread, parentPort } from "node:worker_threads";

const MAX_REGEX_PATTERN_LENGTH = 200;
const DEFAULT_REGEX_WORKERS = 2;
const DEFAULT_WORKER_IDLE_MS = 10_000;

function runWorkerRegexMatch(content, patterns, caseSensitive) {
  const flags = caseSensitive ? "m" : "im";
  let earliest = -1;
  const matchedPatterns = [];

  for (const source of patterns) {
    const regex = new RegExp(source, flags);
    const match = regex.exec(content);
    if (match) {
      matchedPatterns.push(source);
      if (earliest < 0 || match.index < earliest) {
        earliest = match.index;
      }
    }
  }

  return {
    matched: earliest >= 0,
    index: earliest,
    matchedPatterns,
  };
}

if (!isMainThread && parentPort) {
  parentPort.on("message", (message) => {
    const id = message?.id;
    try {
      const result = runWorkerRegexMatch(
        String(message?.content ?? ""),
        Array.isArray(message?.patterns) ? message.patterns : [],
        message?.caseSensitive === true,
      );
      parentPort.postMessage({ id, ok: true, ...result });
    } catch (error) {
      parentPort.postMessage({
        id,
        ok: false,
        error: error instanceof Error ? error.message : "regex_error",
      });
    }
  });
}

export function validateRegexPatterns(patterns, caseSensitive = false) {
  const flags = caseSensitive ? "m" : "im";
  for (const pattern of patterns) {
    if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_REGEX_PATTERN_LENGTH) {
      throw new Error("invalid_regex");
    }
    try {
      new RegExp(pattern, flags);
    } catch {
      throw new Error("invalid_regex");
    }
  }
}

export class BoundedRegexPool {
  constructor({ maxWorkers = DEFAULT_REGEX_WORKERS, idleMs = DEFAULT_WORKER_IDLE_MS } = {}) {
    this.maxWorkers = Math.max(1, Math.min(4, Number(maxWorkers) || DEFAULT_REGEX_WORKERS));
    this.idleMs = Math.max(1000, Number(idleMs) || DEFAULT_WORKER_IDLE_MS);
    this.workers = new Set();
    this.idle = [];
    this.waiters = [];
    this.nextId = 1;
  }

  #spawnWorker() {
    const worker = new Worker(new URL(import.meta.url));
    worker.unref();
    const slot = { worker, idleTimer: null, dead: false };
    this.workers.add(slot);
    worker.once("exit", () => {
      slot.dead = true;
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
      this.workers.delete(slot);
      const idleIndex = this.idle.indexOf(slot);
      if (idleIndex >= 0) this.idle.splice(idleIndex, 1);
      this.#pumpWaiters();
    });
    return slot;
  }

  #releaseSlot(slot) {
    if (slot.dead || !this.workers.has(slot)) {
      this.#pumpWaiters();
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(slot);
      return;
    }
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => {
      slot.idleTimer = null;
      const idx = this.idle.indexOf(slot);
      if (idx >= 0) this.idle.splice(idx, 1);
      slot.dead = true;
      this.workers.delete(slot);
      void slot.worker.terminate().catch(() => {});
    }, this.idleMs);
    slot.idleTimer.unref?.();
    this.idle.push(slot);
  }

  #pumpWaiters() {
    while (this.waiters.length > 0 && (this.idle.length > 0 || this.workers.size < this.maxWorkers)) {
      const slot = this.idle.pop() || this.#spawnWorker();
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer);
        slot.idleTimer = null;
      }
      const waiter = this.waiters.shift();
      if (waiter) waiter(slot);
    }
  }

  #acquireSlot() {
    while (this.idle.length > 0) {
      const slot = this.idle.pop();
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer);
        slot.idleTimer = null;
      }
      if (!slot.dead) return Promise.resolve(slot);
    }
    if (this.workers.size < this.maxWorkers) {
      return Promise.resolve(this.#spawnWorker());
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  async match({ content, patterns, caseSensitive = false, timeoutMs = 150 }) {
    const budget = Math.max(10, Math.min(5000, Math.trunc(Number(timeoutMs) || 150)));
    const slot = await this.#acquireSlot();
    const id = this.nextId++;

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        slot.worker.off("message", onMessage);
        slot.worker.off("error", onError);
        slot.worker.off("exit", onExit);
      };

      const finish = (value, killWorker = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (killWorker) {
          slot.dead = true;
          this.workers.delete(slot);
          void slot.worker.terminate().catch(() => {});
          this.#pumpWaiters();
        } else {
          this.#releaseSlot(slot);
        }
        resolve(value);
      };

      const onMessage = (message) => {
        if (message?.id !== id) return;
        if (message.ok === true) {
          finish({
            ok: true,
            timedOut: false,
            matched: message.matched === true,
            index: Number.isInteger(message.index) ? message.index : -1,
            matchedPatterns: Array.isArray(message.matchedPatterns) ? message.matchedPatterns : [],
          });
        } else {
          finish({ ok: false, timedOut: false, error: message.error || "regex_error" });
        }
      };

      const onError = () => {
        finish({ ok: false, timedOut: false, error: "regex_worker_error" }, true);
      };

      const onExit = () => {
        finish({ ok: false, timedOut: false, error: "regex_worker_exited" }, true);
      };

      const timer = setTimeout(() => {
        finish({ ok: false, timedOut: true, error: "regex_timeout" }, true);
      }, budget);
      timer.unref?.();

      slot.worker.on("message", onMessage);
      slot.worker.once("error", onError);
      slot.worker.once("exit", onExit);
      slot.worker.postMessage({ id, content, patterns, caseSensitive });
    });
  }

  async close() {
    const active = [...this.workers];
    this.idle.length = 0;
    this.workers.clear();
    await Promise.all(active.map((slot) => {
      slot.dead = true;
      if (slot.idleTimer) clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
      return slot.worker.terminate().catch(() => {});
    }));
  }
}
