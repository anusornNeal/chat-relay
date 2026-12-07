import { compactTerminalResult, compactTerminalPage, CompactExecOutputStore, outputLimit, validateOutputMode } from "./terminal-output.mjs";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { POWERSHELL_UTF8_SETUP, powerShellUtf8Script, powerShellStdinEnvelope, powerShellLiteral } from "./windows-powershell.mjs";
import {
  createTerminalSessionId,
  terminalContinuityConfig,
  terminalSessionMiss,
} from "./terminal-continuity.mjs";

const MAX_EXEC_BUFFER = 48 * 1024;
const MAX_SESSION_BUFFER = 256 * 1024;
const MAX_READ_CHARS = 24 * 1024;
const MAX_OUTPUT_WAIT_MS = 15_000;
const MAX_WAITERS_PER_SESSION = 8;
const MAX_INPUT_CHARS = 8 * 1024;
const MAX_SESSIONS = 8;
const MAX_RETAINED_SESSIONS = 128;
const MAX_RETAINED_SESSION_CHARS = 4 * 1024 * 1024;
const MAX_BATCH_SIZE = 20;
const MAX_BATCH_CONCURRENCY = 8;
const DEFAULT_BATCH_CONCURRENCY = 4;
const DEFAULT_MAX_QUEUED_JOBS = 64;
const MAX_QUEUED_JOBS = 256;
const DEFAULT_FAST_EXEC_POOL_SIZE = 2;
const MAX_FAST_EXEC_POOL_SIZE = 4;
const DEFAULT_FAST_EXEC_IDLE_MS = 60 * 1000;
const MIN_FAST_EXEC_IDLE_MS = 5 * 1000;
const MAX_FAST_EXEC_IDLE_MS = 10 * 60 * 1000;
const MAX_BATCH_READ_CHARS = 24 * 1024;
const MAX_JOB_READ_CHARS = 8 * 1024;
const MAX_RETAINED_BATCHES = 64;
const ENDED_TTL_MS = 30 * 60 * 1000;

// Stdin errors can outlive the root and pending write callbacks. Once capture
// closes, keep only a session-free sink rather than retaining its buffer graph.
const ignoreClosedStdinError = () => {};

const BLOCKED_COMMANDS = [
  /\b(mkfs|mount|umount|fdisk|dd|parted|diskpart|sudo|su|passwd)\b/i,
  // Match disk formatting as a command, not a filename, argument or Git flag.
  /(?:^|[;|&]\s*|\$\(\s*)(?:\s*&\s*)?(?:format(?:\.(?:exe|com))?|Format-Volume)(?=\s|$|[;|&)]|\/)/i,
  /\bcmd(?:\.exe)?\s+\/[ck]\s+(?:\"|')?format(?:\.(?:exe|com))?(?=\s|$)/i,
  /\b(adduser|useradd|usermod|groupadd|chsh|visudo|shutdown|reboot|halt)\b/i,
  /\b(poweroff|init|iptables|firewall|netsh|sfc|bcdedit|runas|cipher|takeown)\b/i,
  /\b(reg|sc)\.exe\b/i,
];

export function validateCommand(command) {
  if (typeof command !== "string" || command.length === 0 || command.length > 4000) {
    throw new Error("invalid_command");
  }
  if (BLOCKED_COMMANDS.some((pattern) => pattern.test(command))) {
    throw new Error("command_blocked");
  }
}

function normalizeTimeout(timeoutMs, fallback = 15000, max = 20000) {
  const value = Number(timeoutMs);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1000), max);
}

function normalizeInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

function safeCwd(cwd) {
  if (cwd === undefined || cwd === null || cwd === "") return process.cwd();
  if (typeof cwd !== "string" || cwd.length > 1024) throw new Error("invalid_cwd");
  return cwd;
}

export function shellForPlatform(platform, preferredShell) {
  if (platform === "win32") {
    return {
      file: "powershell.exe",
      displayName: "powershell",
      commandArgs: (command) => ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", powerShellUtf8Script(command)],
      // Initialize before the native REPL reads input. write() must remain raw:
      // its bytes can belong to a multiline command or a running child process.
      interactiveArgs: ["-NoLogo", "-NoProfile", "-NoExit", "-OutputFormat", "Text", "-Command", POWERSHELL_UTF8_SETUP],
      persistentArgs: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"],
    };
  }
  const file = preferredShell || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  return {
    file,
    displayName: path.basename(file),
    commandArgs: (command) => ["-lc", command],
    interactiveArgs: ["-l"],
    persistentArgs: platform === "darwin" && path.basename(file) === "zsh" ? ["-f"] : [],
  };
}

function terminateProcessTree(platform, pid) {
  if (platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 5000, windowsHide: true }, () => resolve());
    });
  }
  return new Promise((resolve) => {
    try { process.kill(-pid, "SIGTERM"); } catch {
      try { process.kill(pid, "SIGTERM"); } catch {}
    }
    setTimeout(() => {
      // A finished root PID may have been reused. Only target the detached group.
      try { process.kill(-pid, "SIGKILL"); } catch {}
      resolve();
    }, 150);
  });
}

// execFile does not forward its detached option to spawn. On POSIX create a
// dedicated process group so cancellation can stop the shell and its children.
function execManaged(platform, file, args, options, callback) {
  if (platform === "win32") return execFile(file, args, options, callback);
  const child = spawn(file, args, {
    cwd: options.cwd, detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const output = { stdout: [], stderr: [] };
  const bytes = { stdout: 0, stderr: 0 };
  let done = false, failure = null, timer;
  function finish(error) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    callback(error, Buffer.concat(output.stdout).toString("utf8"), Buffer.concat(output.stderr).toString("utf8"));
  }
  function abort(error) {
    if (done || failure) return;
    failure = error;
    // Close inherited pipes once termination has been requested, even if an
    // intentionally detached descendant no longer belongs to this group.
    const termination = child.pid ? terminateProcessTree(platform, child.pid) : Promise.resolve();
    void termination.finally(() => {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      finish(failure);
    });
  }
  for (const name of ["stdout", "stderr"]) {
    child[name].on("data", chunk => {
      if (done || failure) return;
      const remaining = options.maxBuffer - bytes[name];
      output[name].push(chunk.subarray(0, remaining));
      bytes[name] += Math.min(chunk.length, remaining);
      if (chunk.length > remaining) abort(new Error(name + " maxBuffer exceeded"));
    });
  }
  child.stdin.on("error", () => {});
  child.once("error", finish);
  child.once("close", (code, signal) => {
    const error = failure ?? (code === 0 ? null : Object.assign(new Error("Command failed with " + (signal || "exit code " + code)), { code }));
    finish(error);
  });
  timer = setTimeout(() => abort(new Error("Command timed out after " + options.timeout + "ms")), options.timeout);
  return child;
}

function quotePosix(value) {
  return "'" + String(value).replace(/'/g, "'\"'\"'") + "'";
}

function canUsePersistentExec(platform, command) {
  if (typeof command !== "string" || command.includes("\0")) return false;
  if (platform === "win32") {
    return !/\b(exit|stop-process|taskkill(?:\.exe)?|start-process\s+-wait|set-location|push-location|pop-location|set-alias|new-alias|remove-alias|set-variable|new-variable|remove-variable|import-module|remove-module|set-psdebug|set-strictmode)\b|\$(?:env|global|script):/i.test(command);
  }
  return !/(^|[^&])&([^&]|$)/.test(command);
}

function persistentExecScript(platform, command, cwd, marker) {
  const begin = marker + "_BEGIN__";
  const endPrefix = marker + "_END_";
  const endSuffix = "__";

  if (platform === "win32") {
    const psCommand = powerShellLiteral(command);
    const psCwd = powerShellLiteral(cwd);
    const psBegin = powerShellLiteral(begin);
    const psEndPrefix = powerShellLiteral(endPrefix);
    const psEndSuffix = powerShellLiteral(endSuffix);
    const script = [
      "& {",
      "  [Console]::Out.Write(" + psBegin + ")",
      "  [Console]::Error.Write(" + psBegin + ")",
      "  $__ChatRelayOldLocation = (Get-Location).Path",
      "  $global:LASTEXITCODE = $null",
      "  $__ChatRelayExitCode = 0",
      "  try {",
      "    Set-Location -LiteralPath " + psCwd,
      "    & ([ScriptBlock]::Create(" + psCommand + "))",
      "    $__ChatRelaySucceeded = $?",
      "    if ($null -ne $global:LASTEXITCODE) {",
      "      $__ChatRelayExitCode = [Math]::Max(0, [Math]::Min(2147483647, [int]$global:LASTEXITCODE))",
      "    } elseif (-not $__ChatRelaySucceeded) {",
      "      $__ChatRelayExitCode = 1",
      "    }",
      "  } catch {",
      "    [Console]::Error.Write(($_ | Out-String))",
      "    $__ChatRelayExitCode = 1",
      "  } finally {",
      "    Set-Location -LiteralPath $__ChatRelayOldLocation -ErrorAction SilentlyContinue",
      "  }",
      "  $__ChatRelayEnd = " + psEndPrefix + " + [string]$__ChatRelayExitCode + " + psEndSuffix,
      "  [Console]::Out.Write($__ChatRelayEnd)",
      "  [Console]::Error.Write($__ChatRelayEnd)",
      "}",
    ].join("\n");
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return "& ([ScriptBlock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('" + encoded + "'))))";
  }

  const shCommand = quotePosix(command);
  const shCwd = quotePosix(cwd);
  const shBegin = quotePosix(begin);
  const shEndPrefix = quotePosix(endPrefix);
  const shEndSuffix = quotePosix(endSuffix);
  return [
    "printf %s " + shBegin,
    "printf %s " + shBegin + " >&2",
    "(",
    "  cd -- " + shCwd + " || exit 200",
    "  eval " + shCommand,
    ")",
    "__chat_relay_exit_code=$?",
    "printf '%s%s%s' " + shEndPrefix + " \"$__chat_relay_exit_code\" " + shEndSuffix,
    "printf '%s%s%s' " + shEndPrefix + " \"$__chat_relay_exit_code\" " + shEndSuffix + " >&2",
  ].join("\n");
}

class PersistentExecWorker {
  constructor({ platform, shell }) {
    this.platform = platform;
    this.shell = shell;
    this.child = null;
    this.startPromise = null;
    this.current = null;
    this.reserved = false;
    this.idleTimer = null;
    this.closed = false;
    this.closePromise = null;
    this.terminations = new Set();
  }

  get busy() {
    return this.reserved || this.current !== null;
  }

  async run(command, cwd, timeoutMs, signal) {
    if (this.closed) return closedExecResult();
    if (signal?.aborted) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "", error: "cancelled", cancelled: true, execMode: "persistent-shell" };
    }
    if (this.reserved || this.current) {
      return { ok: false, exitCode: 1, stdout: "", stderr: "", error: "fast_exec_busy", fastExecUnavailable: true };
    }
    this.reserved = true;
    try {
      await this.#ensureStarted();
      if (this.closed) return closedExecResult();
      if (signal?.aborted) {
        return { ok: false, exitCode: 1, stdout: "", stderr: "", error: "cancelled", cancelled: true, execMode: "persistent-shell" };
      }
      if (!this.child?.stdin?.writable) {
        return { ok: false, exitCode: 1, stdout: "", stderr: "", error: "fast_exec_unavailable", fastExecUnavailable: true };
      }

      clearTimeout(this.idleTimer);
      this.idleTimer = null;
      const marker = "__CHAT_RELAY_" + randomUUID().replace(/-/g, "") + "__";
      const begin = marker + "_BEGIN__";
      const endPrefix = marker + "_END_";
      const endSuffix = "__";

      return await new Promise((resolve) => {
        let onAbort = null;
        const finish = (value) => {
          if (signal && onAbort) {
            try { signal.removeEventListener("abort", onAbort); } catch {}
          }
          resolve(value);
        };
        const current = {
          resolve: finish,
          begin,
          endPrefix,
          endSuffix,
          stdout: "",
          stderr: "",
          stdoutBuffer: "",
          stderrBuffer: "",
          stdoutBytes: 0,
          stderrBytes: 0,
          stdoutEndSearchFrom: 0,
          stderrEndSearchFrom: 0,
          stdoutStarted: false,
          stderrStarted: false,
          stdoutEnded: false,
          stderrEnded: false,
          exitCode: 0,
          startedAt: Date.now(),
          timer: null,
        };
        onAbort = () => {
          if (this.current !== current) return;
          clearTimeout(current.timer);
          this.current = null;
          void this.#terminate().finally(() => {
            finish({
              ok: false,
              exitCode: 1,
              stdout: current.stdout,
              stderr: current.stderr,
              error: "cancelled",
              cancelled: true,
              execMode: "persistent-shell",
            });
          });
        };
        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }
        current.timer = setTimeout(() => {
          if (this.current !== current) return;
          this.current = null;
          void this.#terminate();
          finish({
            ok: false,
            exitCode: 1,
            stdout: current.stdout,
            stderr: current.stderr,
            error: "Command timed out after " + timeoutMs + "ms",
            execMode: "persistent-shell",
          });
        }, timeoutMs);
        this.current = current;

        const script = persistentExecScript(this.platform, command, cwd, marker);
        try {
          this.child.stdin.write(script + os.EOL + os.EOL);
        } catch (error) {
          clearTimeout(current.timer);
          this.current = null;
          finish({
            ok: false,
            exitCode: 1,
            stdout: "",
            stderr: "",
            error: error instanceof Error ? error.message : "fast_exec_write_failed",
            fastExecUnavailable: true,
          });
        }
      });
    } finally {
      this.reserved = false;
    }
  }

  scheduleIdleClose(idleMs) {
    if (this.closed || this.busy || !this.child) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.busy) void this.#terminate();
    }, idleMs);
    this.idleTimer.unref?.();
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const current = this.current;
    this.current = null;
    if (current) {
      clearTimeout(current.timer);
      current.resolve({ ...closedExecResult(), stdout: current.stdout, stderr: current.stderr });
    }
    this.closePromise = (async () => {
      await this.startPromise?.catch(() => {});
      await this.#terminate();
      await Promise.allSettled(this.terminations);
    })();
    return this.closePromise;
  }

  async #ensureStarted() {
    if (this.child && !this.child.killed) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise((resolve, reject) => {
      const child = spawn(this.shell.file, this.shell.persistentArgs || [], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: this.platform !== "win32",
      });
      const onError = (error) => {
        cleanup();
        if (this.child === child) this.child = null;
        reject(error);
      };
      const onSpawn = () => {
        cleanup();
        this.child = child;
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => this.#onData("stdout", chunk));
        child.stderr.on("data", (chunk) => this.#onData("stderr", chunk));
        child.stdin.on("error", (error) => this.#onPipeError(child, error));
        child.on("exit", (code, signal) => this.#onExit(child, code, signal));
        child.on("error", () => {});
        if (this.platform === "win32") {
          try { child.stdin.write(POWERSHELL_UTF8_SETUP + os.EOL); } catch {}
        }
        resolve();
      };
      const cleanup = () => {
        child.off("error", onError);
        child.off("spawn", onSpawn);
      };
      child.once("error", onError);
      child.once("spawn", onSpawn);
    }).finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  #onData(stream, chunk) {
    const current = this.current;
    if (!current) return;
    const bufferKey = stream + "Buffer";
    const bytesKey = stream + "Bytes";
    const endSearchKey = stream + "EndSearchFrom";
    const startedKey = stream + "Started";
    const endedKey = stream + "Ended";
    const outputKey = stream;

    const text = String(chunk);
    current[bufferKey] += text;
    if (!current[startedKey]) {
      const beginIndex = current[bufferKey].indexOf(current.begin);
      if (beginIndex < 0) {
        if (current[bufferKey].length > current.begin.length) {
          current[bufferKey] = current[bufferKey].slice(-current.begin.length);
        }
        return;
      }
      current[bufferKey] = current[bufferKey].slice(beginIndex + current.begin.length);
      current[bytesKey] = Buffer.byteLength(current[bufferKey], "utf8");
      current[startedKey] = true;
    } else {
      current[bytesKey] += Buffer.byteLength(text, "utf8");
    }

    const endIndex = current[bufferKey].indexOf(current.endPrefix, current[endSearchKey]);
    if (endIndex < 0) {
      current[endSearchKey] = Math.max(0, current[bufferKey].length - current.endPrefix.length + 1);
      if (current[bytesKey] > MAX_EXEC_BUFFER + current.endPrefix.length + 32) {
        this.#overflow(stream, current);
      }
      return;
    }

    const tail = current[bufferKey].slice(endIndex + current.endPrefix.length);
    const suffixIndex = tail.indexOf(current.endSuffix);
    if (suffixIndex < 0) {
      // Keep the matched prefix until the rest of the marker arrives.
      current[endSearchKey] = endIndex;
      return;
    }

    current[outputKey] += current[bufferKey].slice(0, endIndex);
    const parsedCode = Number.parseInt(tail.slice(0, suffixIndex), 10);
    if (Number.isInteger(parsedCode)) current.exitCode = parsedCode;
    current[bufferKey] = tail.slice(suffixIndex + current.endSuffix.length);
    current[endedKey] = true;

    if (Buffer.byteLength(current[outputKey], "utf8") > MAX_EXEC_BUFFER) {
      this.#overflow(stream, current);
      return;
    }
    this.#completeIfDone(current);
  }

  #overflow(stream, current) {
    if (this.current !== current) return;
    clearTimeout(current.timer);
    const clipped = clipText(current[stream] + current[stream + "Buffer"], MAX_EXEC_BUFFER);
    current[stream] = clipped.text;
    this.current = null;
    void this.#terminate();
    current.resolve({
      ok: false,
      exitCode: 1,
      stdout: current.stdout,
      stderr: current.stderr,
      error: stream + " maxBuffer exceeded",
      execMode: "persistent-shell",
    });
  }

  #completeIfDone(current) {
    if (this.current !== current || !current.stdoutEnded || !current.stderrEnded) return;
    clearTimeout(current.timer);
    this.current = null;
    current.resolve({
      ok: current.exitCode === 0,
      exitCode: current.exitCode,
      stdout: current.stdout,
      stderr: current.stderr,
      error: current.exitCode === 0 ? null : "Command failed with exit code " + current.exitCode,
      execMode: "persistent-shell",
      shellMs: Math.max(0, Date.now() - current.startedAt),
    });
  }

  #onPipeError(child, error) {
    if (this.child !== child) return;
    const current = this.current;
    if (!current) return;
    clearTimeout(current.timer);
    this.current = null;
    void this.#terminate();
    current.resolve({
      ok: false,
      exitCode: 1,
      stdout: current.stdout,
      stderr: current.stderr,
      error: "Persistent shell pipe failed: " + (error instanceof Error ? error.message : String(error)),
      execMode: "persistent-shell",
    });
  }

  #onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    const current = this.current;
    if (!current) return;
    clearTimeout(current.timer);
    this.current = null;
    current.resolve({
      ok: false,
      exitCode: Number.isInteger(code) ? code : 1,
      stdout: current.stdout,
      stderr: current.stderr,
      error: signal ? "Persistent shell exited with signal " + signal : "Persistent shell exited unexpectedly",
      execMode: "persistent-shell",
    });
  }

  async #terminate() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin?.end(); } catch {}
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (!child.pid) return;
    const termination = terminateProcessTree(this.platform, child.pid);
    this.terminations.add(termination);
    try { await termination; } finally { this.terminations.delete(termination); }
  }
}

function closedExecResult() {
  return { ok: false, exitCode: 1, stdout: "", stderr: "", error: "terminal_closed" };
}

class PersistentExecPool {
  constructor({ platform, shell, size, idleMs }) {
    this.platform = platform;
    this.shell = shell;
    this.size = size;
    this.idleMs = idleMs;
    this.workers = [];
    this.queue = [];
    this.closed = false;
    this.closePromise = null;
  }

  exec(command, cwd, timeoutMs, signal) {
    if (this.closed) return Promise.resolve(closedExecResult());
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "", error: "cancelled", cancelled: true, execMode: "persistent-shell" });
    }
    return new Promise((resolve) => {
      const entry = { command, cwd, timeoutMs, signal, resolve };
      if (signal) {
        const onQueuedAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            resolve({ ok: false, exitCode: 1, stdout: "", stderr: "", error: "cancelled", cancelled: true, execMode: "persistent-shell" });
          }
        };
        signal.addEventListener("abort", onQueuedAbort, { once: true });
        entry.cleanupAbort = () => { try { signal.removeEventListener("abort", onQueuedAbort); } catch {} };
      }
      this.queue.push(entry);
      this.#pump();
    });
  }

  snapshot() {
    return {
      enabled: true,
      size: this.size,
      workers: this.workers.length,
      busy: this.workers.filter((worker) => worker.busy).length,
      queued: this.queue.length,
      idleMs: this.idleMs,
    };
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job.cleanupAbort?.();
      job.resolve(closedExecResult());
    }
    this.closePromise = Promise.allSettled(this.workers.map(worker => worker.close()));
    this.workers.length = 0;
    return this.closePromise;
  }

  #pump() {
    if (this.closed) return;
    while (this.queue.length > 0) {
      let worker = this.workers.find((item) => !item.busy);
      if (!worker && this.workers.length < this.size) {
        worker = new PersistentExecWorker({ platform: this.platform, shell: this.shell });
        this.workers.push(worker);
      }
      if (!worker) return;

      const job = this.queue.shift();
      job.cleanupAbort?.();
      worker.run(job.command, job.cwd, job.timeoutMs, job.signal)
        .then(job.resolve)
        .catch((error) => job.resolve({
          ok: false,
          exitCode: 1,
          stdout: "",
          stderr: "",
          error: error instanceof Error ? error.message : "fast_exec_unavailable",
          fastExecUnavailable: true,
        }))
        .finally(() => {
          worker.scheduleIdleClose(this.idleMs);
          this.#pump();
        });
    }
  }
}

function clipText(value, limit) {
  const text = typeof value === "string" ? value : "";
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(0, limit), truncated: true };
}

function clipJobOutput(stdout, stderr, limit = MAX_JOB_READ_CHARS) {
  const rawStdout = typeof stdout === "string" ? stdout : "";
  const rawStderr = typeof stderr === "string" ? stderr : "";
  const stdoutBudget = rawStderr ? Math.floor(limit / 2) : limit;
  const clippedStdout = clipText(rawStdout, stdoutBudget);
  const stderrBudget = Math.max(0, limit - clippedStdout.text.length);
  const clippedStderr = clipText(rawStderr, stderrBudget);
  return {
    stdout: clippedStdout.text,
    stderr: clippedStderr.text,
    truncated: clippedStdout.truncated || clippedStderr.truncated,
  };
}

export class TerminalManager {
  constructor(options = {}) {
    this.platform = options.platform ?? process.platform;
    this.shell = shellForPlatform(this.platform, options.shell);
    this.sessions = new Map();
    this.isolatedExecs = new Set();
    this.closing = false;
    this.closePromise = null;
    this.spawnSession = options.spawnSession ?? spawn;
    this.terminateSession = options.terminateSession ?? terminateProcessTree;
    this.completionSequence = 0;
    this.processEpoch = options.processEpoch ?? randomUUID();
    this.execOutputs = new CompactExecOutputStore(this.processEpoch);
    this.batches = new Map();
    this.batchQueue = [];
    this.activeBatchJobs = 0;
    this.batchConcurrency = normalizeInteger(
      options.batchConcurrency,
      DEFAULT_BATCH_CONCURRENCY,
      1,
      MAX_BATCH_CONCURRENCY,
    );
    this.maxQueuedJobs = normalizeInteger(
      options.maxQueuedJobs,
      DEFAULT_MAX_QUEUED_JOBS,
      1,
      MAX_QUEUED_JOBS,
    );
    this.fastExecEnabled = options.fastExec !== false;
    this.fastExecPoolSize = normalizeInteger(
      options.fastExecPoolSize,
      DEFAULT_FAST_EXEC_POOL_SIZE,
      1,
      MAX_FAST_EXEC_POOL_SIZE,
    );
    this.fastExecIdleMs = normalizeInteger(
      options.fastExecIdleMs,
      DEFAULT_FAST_EXEC_IDLE_MS,
      MIN_FAST_EXEC_IDLE_MS,
      MAX_FAST_EXEC_IDLE_MS,
    );
    this.fastExecPool = this.fastExecEnabled
      ? new PersistentExecPool({
          platform: this.platform,
          shell: this.shell,
          size: this.fastExecPoolSize,
          idleMs: this.fastExecIdleMs,
        })
      : null;
    this.fastExecStats = { persistent: 0, isolated: 0, unavailable: 0 };
  }

  async exec(command, cwd, timeoutMs) {
    if (this.closing) return closedExecResult();
    validateCommand(command);
    const resolvedCwd = safeCwd(cwd);
    const timeout = normalizeTimeout(timeoutMs);

    if (this.fastExecPool && canUsePersistentExec(this.platform, command)) {
      const result = await this.fastExecPool.exec(command, resolvedCwd, timeout);
      if (!result?.fastExecUnavailable) {
        this.fastExecStats.persistent += 1;
        return result;
      }
      this.fastExecStats.unavailable += 1;
    }

    if (this.closing) return closedExecResult();
    this.fastExecStats.isolated += 1;
    return this.#execIsolated(command, resolvedCwd, timeout);
  }

  async execCompact(command, cwd, timeoutMs, outputMode = "summary", outputChars) {
    const mode = validateOutputMode(outputMode);
    const limit = outputLimit(outputChars);
    const startedAt = new Date().toISOString();
    const start = Date.now();
    const raw = await this.exec(command, cwd, timeoutMs);
    const endedAt = new Date().toISOString();
    const result = compactTerminalResult(raw, mode, limit);
    return { ...result, durationMs: Date.now() - start,
      ...(result.omittedChars > 0 ? { rawOutputId: this.execOutputs.record(raw, startedAt, endedAt),
        rawOutputExpiresInMs: 600000 } : {}) };
  }

  #execIsolated(command, resolvedCwd, timeout) {
    return new Promise((resolve) => {
      const child = execManaged(this.platform,
        this.shell.file,
        this.shell.commandArgs(command),
        {
          cwd: resolvedCwd,
          timeout,
          windowsHide: true,
          maxBuffer: MAX_EXEC_BUFFER,
        },
        (error, stdout, stderr) => {
          this.isolatedExecs.delete(child);
          resolve({
            ok: !error,
            exitCode: typeof error?.code === "number" ? error.code : (error ? 1 : 0),
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            error: error ? error.message : null,
            execMode: "isolated",
          });
        },
      );
      this.isolatedExecs.add(child);
      child.once("exit", () => this.isolatedExecs.delete(child));
    });
  }

  getExecConfig() {
    return {
      enabled: this.fastExecEnabled,
      poolSize: this.fastExecPoolSize,
      idleMs: this.fastExecIdleMs,
      stats: { ...this.fastExecStats },
      pool: this.fastExecPool?.snapshot() || null,
    };
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const drains = [];
    // Fence new work first: cancellation callbacks must not launch queued jobs.
    for (const batch of this.batches.values()) {
      if (!batch.endedAt) drains.push(this.batchCancel(batch.batchId));
    }
    for (const session of this.sessions.values()) {
      this.#notifyWaiters(session);
      // Full-owned jobs use their own identity-validated containment provider.
      if (!session.owned && session.status === "running" && session.pid) {
        drains.push(this.terminateSession(this.platform, session.pid));
      }
    }
    for (const child of this.isolatedExecs) {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        drains.push(terminateProcessTree(this.platform, child.pid));
      }
    }
    drains.push(this.fastExecPool?.close());
    this.closePromise = Promise.allSettled(drains);
    return this.closePromise;
  }

  start(command, cwd, observability) {
    validateCommand(command);
    return this.#spawnSession({
      type: "command",
      command,
      cwd: safeCwd(cwd),
      args: this.shell.commandArgs(command),
      observability,
    });
  }

  // The trusted Full broker obtains this reservation through CapabilityScheduler
  // and persists its claim + job attempt before launch. Existing Lite calls do not
  // change behavior. A root exit is not proof of arbitrary descendants stopping.
  startOwned(command,cwd,{reservation,jobId,launchOwned,captureIdentity,cancelTree,observability}={}){
    validateCommand(command);
    const resolvedCwd=safeCwd(cwd);
    const args=this.shell.commandArgs(command);
    if(!reservation||typeof reservation.retain!=="function"||
      typeof launchOwned!=="function"||typeof captureIdentity!=="function"||typeof cancelTree!=="function")
      throw new Error("full_owned_job_provider_required");
    const owned={reservation,jobId,launchOwned,captureIdentity,cancelTree,cancelRequested:false,identity:null};
    return this.#spawnSession({type:"command",command,cwd:resolvedCwd,args,observability,owned});
  }

  async cancelOwned(sessionId,{reservation}={}){
    const session=this.#get(sessionId),owned=session?.owned;
    if(!owned||owned.reservation!==reservation)throw new Error("full_owned_job_unauthorized");
    if(session.status!=="running")return this.#summary(session);
    // Cancellation is merely a request. The containment provider must validate
    // the actual process identity, not a caller-supplied PID.
    if(!owned.identity)throw new Error("full_process_identity_unknown");
    if(!owned.cancelRequested){
      owned.cancelRequested=true;
      try{await owned.cancelTree(session.process,owned.identity,{jobId:owned.jobId});}
      catch(error){owned.reservation.quarantine();throw error;}
    }
    return {...this.#summary(session),cancelRequested:true};
  }

  startShell(cwd, observability) {
    return this.#spawnSession({
      type: "shell",
      command: this.shell.displayName,
      cwd: safeCwd(cwd),
      args: this.shell.interactiveArgs,
      observability,
    });
  }

  list({reservation}={}) {
    this.#cleanup();
    return [...this.sessions.values()].filter(session=>reservation?session.owned?.reservation===reservation:!session.owned).map(session=>this.#summary(session));
  }

  getContinuityConfig() {
    const activeSessions = [...this.sessions.values()]
      .filter((session) => session.status === "running").length;
    return {
      ...terminalContinuityConfig(this.processEpoch, activeSessions),
      drainingSessions: [...this.sessions.values()].filter(session => !session.closed && session.status !== "running").length,
      completedSessionRetention: {
        scope: "legacy", ttlMs: ENDED_TTL_MS, maxSessions: MAX_RETAINED_SESSIONS,
        maxOutputChars: MAX_RETAINED_SESSION_CHARS, eviction: "oldest-completed",
      },
    };
  }

  observability() {
    this.#cleanup();
    return {
      ok: true,
      drainingSessions: [...this.sessions.values()].filter(session => !session.owned && !session.closed && session.status !== "running").length,
      sessions: [...this.sessions.values()].filter(session=>!session.owned).map((session) => ({
        sessionId: session.id,
        processEpoch: session.processEpoch,
        type: session.type,
        status: session.status,
        ...this.#captureState(session),
        exitCode: session.exitCode,
        startedAt: session.startedAt,
        endedAt: session.endedAt,
        ...(session.observability?.userId ? { userId: session.observability.userId } : {}),
        ...(session.observability?.activityId ? { activityId: session.observability.activityId } : {}),
        ...(session.observability?.toolCallId ? { toolCallId: session.observability.toolCallId } : {}),
      })),
      batches: [...this.batches.values()].map((batch) => ({
        batchId: batch.batchId,
        createdAt: batch.createdAt,
        endedAt: batch.endedAt,
        cancelled: batch.cancelled,
        ...(batch.observability?.userId ? { userId: batch.observability.userId } : {}),
        ...(batch.observability?.activityId ? { activityId: batch.observability.activityId } : {}),
        ...(batch.observability?.toolCallId ? { toolCallId: batch.observability.toolCallId } : {}),
        counts: this.#batchSummary(batch).counts,
        jobs: batch.jobs.map((job) => ({
          jobId: job.jobId,
          status: job.status,
          queuedAt: job.queuedAt,
          startedAt: job.startedAt,
          endedAt: job.endedAt,
          durationMs: job.durationMs,
          exitCode: job.exitCode,
        })),
      })),
      activeExecJobs: this.activeBatchJobs,
      queuedJobs: this.batchQueue.length,
    };
  }

  read(sessionId, afterSeq = 0, maxChars = MAX_READ_CHARS, reservation) {
    const replay = this.execOutputs.read(sessionId, afterSeq, maxChars);
    if (replay) return replay;
    this.#cleanup();
    const session = this.#get(sessionId);
    if (!session) return terminalSessionMiss(sessionId, this.processEpoch);
    if(session.owned&&session.owned.reservation!==reservation)throw new Error("full_owned_job_requires_broker");
    return this.#readSession(session, afterSeq, maxChars);
  }

  #readSession(session, afterSeq, maxChars) {
    const limit = Math.min(Math.max(Number(maxChars) || MAX_READ_CHARS, 1024), MAX_READ_CHARS);
    const oldestSeq = session.chunks[0]?.seq ?? session.nextSeq;
    const chunks = [];
    let chars = 0;

    for (const chunk of session.chunks) {
      if (chunk.seq <= afterSeq) continue;
      if (chunks.length > 0 && chars + chunk.text.length > limit) break;
      chunks.push(chunk);
      chars += chunk.text.length;
    }

    return {
      ...this.#summary(session),
      chunks,
      oldestSeq,
      nextSeq: chunks.at(-1)?.seq ?? afterSeq,
      truncated: afterSeq < oldestSeq - 1,
    };
  }

  async readWithWait(sessionId, afterSeq = 0, maxChars = MAX_READ_CHARS, waitMs = 0, reservation, observePage) {
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_OUTPUT_WAIT_MS) {
      throw new Error("invalid_wait_ms");
    }
    const initial = this.read(sessionId, afterSeq, maxChars,reservation);
    if (!waitMs || (initial.status !== "running" && !initial.outputDraining) || initial.chunks.length || initial.truncated) {
      observePage?.(initial, 0);
      return initial;
    }
    const session = this.#get(sessionId);
    if (!session) {
      observePage?.(initial, 0);
      return initial;
    }
    if (session.waiters.size >= MAX_WAITERS_PER_SESSION) throw new Error("too_many_terminal_waiters");

    return new Promise((resolve) => {
      const waitingSince = observePage ? performance.now() : 0;
      let timer = null;
      const finish = () => {
        if (timer === null) return;
        clearTimeout(timer);
        timer = null;
        // This waiter already passed ownership checks. Snapshot its capture
        // before cleanup: an old root may reach close after its replay TTL.
        const page = this.#readSession(session, afterSeq, maxChars);
        session.waiters.delete(finish);
        observePage?.(page, Math.ceil(Math.max(0, performance.now() - waitingSince)));
        resolve(page);
      };
      session.waiters.add(finish);
      timer = setTimeout(finish, waitMs);
    });
  }

  async readCompact(sessionId, afterSeq = 0, maxChars = MAX_READ_CHARS, waitMs = 0,
    outputMode = "summary", outputChars, reservation, observePage) {
    const mode = validateOutputMode(outputMode);
    const limit = outputLimit(outputChars);
    const page = await this.readWithWait(sessionId, afterSeq, maxChars, waitMs,reservation,observePage);
    return compactTerminalPage(page, mode, limit, afterSeq);
  }

  write(sessionId, input, appendNewline = true) {
    const session = this.#get(sessionId);
    if (!session) return terminalSessionMiss(sessionId, this.processEpoch);
    if (session.owned) throw new Error("full_owned_job_requires_broker");
    if (session.status !== "running") throw new Error("session_not_running");
    if (typeof input !== "string" || input.length === 0 || input.length > MAX_INPUT_CHARS) {
      throw new Error("invalid_input");
    }
    session.process.stdin.write(input + (appendNewline ? os.EOL : ""));
    return this.#summary(session);
  }

  async kill(sessionId) {
    const session = this.#get(sessionId);
    if (!session) return terminalSessionMiss(sessionId, this.processEpoch);
    if(session.owned)throw new Error("full_owned_job_requires_broker");
    if (session.status !== "running") {
      if (!session.closed && !session.captureAbandoned) {
        // A descendant may still hold an inherited output pipe. The exited
        // root's PID is no longer safe to signal. An explicit legacy kill can
        // abandon only our capture, preserving buffered output and its limits.
        session.captureAbandoned = true;
        session.process.stdin?.destroy();
        session.process.stdout.destroy();
        session.process.stderr.destroy();
        this.#notifyWaiters(session);
      }
      return this.#summary(session);
    }

    await this.terminateSession(this.platform, session.pid);
    return this.#summary(session);
  }

  batchStart(jobs, options = {}) {
    if (this.closing) throw new Error("terminal_closed");
    this.#cleanup();
    if (!Array.isArray(jobs) || jobs.length < 2 || jobs.length > MAX_BATCH_SIZE) {
      throw new Error("invalid_batch_size");
    }
    const defaultCwd = safeCwd(options.cwd);
    const defaultTimeoutMs = normalizeTimeout(options.timeoutMs);
    const requestedConcurrency = normalizeInteger(
      options.concurrency,
      this.batchConcurrency,
      1,
      this.batchConcurrency,
    );
    const availableSlots = Math.max(0, this.batchConcurrency - this.activeBatchJobs);
    const immediatelyRunnable = this.batchQueue.length === 0
      ? Math.min(jobs.length, availableSlots, requestedConcurrency)
      : 0;
    const projectedQueuedJobs = this.batchQueue.length + jobs.length - immediatelyRunnable;
    if (projectedQueuedJobs > this.maxQueuedJobs) {
      throw new Error("queue_full");
    }
    const batchId = randomUUID();
    const createdAt = new Date().toISOString();
    const batch = {
      batchId,
      createdAt,
      endedAt: null,
      requestedConcurrency,
      cancelled: false,
      observability: options.observability ?? null,
      jobs: jobs.map((input, index) => {
        const item = typeof input === "string" ? { command: input } : input;
        validateCommand(item?.command);
        return {
          jobId: randomUUID(),
          index,
          command: item.command,
          cwd: safeCwd(item.cwd ?? defaultCwd),
          timeoutMs: normalizeTimeout(item.timeoutMs, defaultTimeoutMs),
          status: "queued",
          queuedAt: createdAt,
          startedAt: null,
          endedAt: null,
          queueWaitMs: null,
          durationMs: null,
          exitCode: null,
          stdout: "",
          stderr: "",
          outputTruncated: false,
          error: null,
          process: null,
        };
      }),
    };

    this.batches.set(batchId, batch);
    for (const job of batch.jobs) this.batchQueue.push({ batchId, jobId: job.jobId });
    this.#drainBatchQueue();

    return this.#batchSummary(batch);
  }

  batchStatus(batchId) {
    this.#cleanup();
    const batch = this.#getBatch(batchId);
    return this.#batchSummary(batch);
  }

  batchRead(batchId, maxChars = MAX_BATCH_READ_CHARS) {
    this.#cleanup();
    const batch = this.#getBatch(batchId);
    const aggregateLimit = normalizeInteger(maxChars, MAX_BATCH_READ_CHARS, 1024, MAX_BATCH_READ_CHARS);
    let remaining = aggregateLimit;
    let truncated = false;
    const jobs = batch.jobs.map((job) => {
      const perJobLimit = Math.min(MAX_JOB_READ_CHARS, remaining);
      const output = clipJobOutput(job.stdout, job.stderr, perJobLimit);
      remaining = Math.max(0, remaining - output.stdout.length - output.stderr.length);
      truncated ||= job.outputTruncated || output.truncated ||
        ((job.stdout.length + job.stderr.length) > (output.stdout.length + output.stderr.length));
      return {
        ...this.#jobSummary(job),
        stdout: output.stdout,
        stderr: output.stderr,
        outputTruncated: job.outputTruncated || output.truncated,
      };
    });
    return { ...this.#batchSummary(batch), jobs, truncated, maxChars: aggregateLimit };
  }

  batchReadCompact(batchId, maxChars = MAX_BATCH_READ_CHARS, outputMode = "summary", outputChars, jobIndex) {
    const mode = validateOutputMode(outputMode);
    const limit = outputLimit(outputChars);
    this.#cleanup();
    const batch = this.#getBatch(batchId);
    if (jobIndex !== undefined && (!Number.isInteger(jobIndex) || jobIndex < 0 || jobIndex >= batch.jobs.length)) {
      throw new Error("invalid_job_index");
    }
    const selected = jobIndex === undefined ? batch.jobs : [batch.jobs[jobIndex]];
    if (mode === "full" && jobIndex === undefined) return this.batchRead(batchId, maxChars);
    const aggregateLimit = normalizeInteger(maxChars, MAX_BATCH_READ_CHARS, 1024, MAX_BATCH_READ_CHARS);
    let remaining = aggregateLimit;
    let truncated = false;
    const jobs = selected.map(job => {
      const budget = Math.min(MAX_JOB_READ_CHARS, remaining, mode === "full" ? MAX_JOB_READ_CHARS : limit);
      const raw = { ...this.#jobSummary(job), stdout: job.stdout, stderr: job.stderr };
      const output = mode === "full" ? { ...raw, ...clipJobOutput(job.stdout, job.stderr, budget) }
        : compactTerminalResult(raw, mode, budget);
      remaining = Math.max(0, remaining - output.stdout.length - output.stderr.length);
      const omitted = job.stdout.length + job.stderr.length - output.stdout.length - output.stderr.length;
      truncated ||= job.outputTruncated || omitted > 0;
      return { ...output, outputTruncated: job.outputTruncated || omitted > 0,
        ...(mode === "full" ? {} : { rawJobIndex: job.index }) };
    });
    return { ...this.#batchSummary(batch), jobs, truncated, maxChars: aggregateLimit, outputMode: mode,
      ...(jobIndex === undefined ? {} : { selectedJobIndex: jobIndex }) };
  }

  async batchCancel(batchId) {
    this.#cleanup();
    const batch = this.#getBatch(batchId);
    batch.cancelled = true;
    const cancelledAt = new Date().toISOString();
    this.batchQueue = this.batchQueue.filter((queued) => {
      if (queued.batchId !== batchId) return true;
      const job = batch.jobs.find((item) => item.jobId === queued.jobId);
      if (job && job.status === "queued") {
        job.status = "cancelled";
        job.endedAt = cancelledAt;
      }
      return false;
    });

    const running = batch.jobs.filter((job) => job.status === "running");
    await Promise.all(running.map(async (job) => {
      if (job.abortController) {
        job.abortController.abort();
        await job.runPromise;
        return;
      }
      if (job.process?.pid) {
        await terminateProcessTree(this.platform, job.process.pid);
      }
    }));

    this.#finishBatchIfDone(batch);
    this.#drainBatchQueue();
    return this.#batchSummary(batch);
  }

  getBatchConfig() {
    return {
      maxBatchSize: MAX_BATCH_SIZE,
      batchConcurrency: this.batchConcurrency,
      maxQueuedJobs: this.maxQueuedJobs,
      activeBatchJobs: this.activeBatchJobs,
      queuedBatchJobs: this.batchQueue.length,
    };
  }

  #spawnSession({ type, command, cwd, args, observability, owned = null }) {
    if (this.closing) throw new Error("terminal_closed");
    this.#cleanup();
    const open = [...this.sessions.values()].filter(session => !session.closed).length;
    if (open >= MAX_SESSIONS) throw new Error("too_many_sessions");

    const spawnOptions={cwd,windowsHide:true,stdio:["pipe","pipe","pipe"],detached:this.platform!=="win32"};
    let child;
    if(owned){
      owned.reservation.retain(owned.jobId);
      try{
        // The trusted containment provider must establish ownership before
        // allowing arbitrary commands to run; ordinary spawn is not containment.
        child=owned.launchOwned(this.shell.file,args,spawnOptions,{jobId:owned.jobId});
        if(!child?.on||!child.stdout||!child.stderr)throw new Error("full_owned_launch_unknown");
      }catch(error){owned.reservation.quarantine();throw error;}
    }else child=this.spawnSession(this.shell.file,args,spawnOptions);

    const session = {
      id: createTerminalSessionId(this.processEpoch, randomUUID()),
      processEpoch: this.processEpoch,
      type,
      command,
      cwd,
      pid: child.pid,
      process: child,
      closed: false,
      completionSequence: null,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: new Date().toISOString(),
      endedAt: null,
      chunks: [],
      nextSeq: 1,
      totalChars: 0,
      waiters: new Set(),
      observability: observability ?? null,
      ...(owned?{owned}:{}),
    };

    this.sessions.set(session.id, session);
    // Preserve multibyte characters split across OS pipe reads.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const onStdout = data => this.#append(session, "stdout", data);
    const onStderr = data => this.#append(session, "stderr", data);
    const onError = error => {
      this.#append(session, "stderr", error.message + os.EOL);
      if (!child.pid) {
        session.status = "exited";
        session.exitCode = null;
        session.endedAt = new Date().toISOString();
        owned?.reservation.spawnFailed();
        this.#notifyWaiters(session);
      } else owned?.reservation.quarantine();
    };
    const onStdinError = error => {
      session.inputError = typeof error.code === "string" ? error.code.slice(0, 64) : "terminal_input_failed";
      this.#notifyWaiters(session);
    };
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.stdin?.on("error", onStdinError);
    child.on("error", onError);
    if(owned&&child.pid){
      // Capture OS birth identity, not a guessed start time from this process.
      // Failure or a fast exit remains unknown; never clear a claim on that basis.
      void Promise.resolve().then(()=>owned.captureIdentity(child)).then(identity=>{
        if(identity?.state!=="present"||identity.pid!==child.pid||session.status!=="running"){
          owned.reservation.quarantine();return;
        }
        owned.reservation.recordProcess(identity);
        owned.identity=identity;
      }).catch(()=>{try{owned.reservation.quarantine();}catch{}});
    }
    const onExit = (code, signal) => {
      session.status = "exited";
      session.exitCode = code;
      session.signal = signal;
      session.endedAt = new Date().toISOString();
      if(owned)owned.reservation.rootExited();
      this.#notifyWaiters(session);
    };
    child.on("exit", onExit);
    child.once("close", (code, signal) => {
      if (session.status === "running") onExit(code, signal);
      // Exit can precede final pipe data. Retain the capture and active slot
      // until close, then release only this session's process/listener graph.
      session.closed = true;
      session.completionSequence = ++this.completionSequence;
      child.stdout.off("data", onStdout);
      child.stderr.off("data", onStderr);
      child.stdin?.off("error", onStdinError);
      child.stdin?.on("error", ignoreClosedStdinError);
      child.off("error", onError);
      child.off("exit", onExit);
      session.process = null;
      this.#notifyWaiters(session);
      this.#cleanup();
    });

    return this.#summary(session);
  }

  #drainBatchQueue() {
    if (this.closing) return;
    while (this.activeBatchJobs < this.batchConcurrency && this.batchQueue.length > 0) {
      const next = this.batchQueue.findIndex((entry) => {
        const batch = this.batches.get(entry.batchId);
        if (!batch || batch.cancelled) return false;
        const runningForBatch = batch.jobs.filter((job) => job.status === "running").length;
        return runningForBatch < batch.requestedConcurrency;
      });
      if (next < 0) break;

      const [{ batchId, jobId }] = this.batchQueue.splice(next, 1);
      const batch = this.batches.get(batchId);
      const job = batch?.jobs.find((item) => item.jobId === jobId);
      if (!batch || !job || job.status !== "queued") continue;
      this.#runBatchJob(batch, job);
    }
  }

  #runBatchJob(batch, job) {
    this.activeBatchJobs += 1;
    job.status = "running";
    job.startedAt = new Date().toISOString();
    job.queueWaitMs = Date.now() - Date.parse(job.queuedAt);

    const started = Date.now();
    const finalize = (errorMessage, exitCode, stdout, stderr) => {
      job.process = null;
      const clippedOutput = clipJobOutput(stdout, stderr);
      job.stdout = clippedOutput.stdout;
      job.stderr = clippedOutput.stderr;
      job.outputTruncated = clippedOutput.truncated;
      job.exitCode = exitCode;
      job.error = errorMessage;
      job.status = batch.cancelled ? "cancelled" : (errorMessage || exitCode !== 0 ? "failed" : "completed");
      job.endedAt = new Date().toISOString();
      job.durationMs = Date.now() - started;
      this.activeBatchJobs = Math.max(0, this.activeBatchJobs - 1);
      this.#finishBatchIfDone(batch);
      this.#drainBatchQueue();
    };

    const runIsolated = () => {
      const child = execManaged(this.platform,
        this.shell.file,
        this.shell.commandArgs(job.command),
        {
          cwd: job.cwd,
          timeout: job.timeoutMs,
          windowsHide: true,
          maxBuffer: MAX_EXEC_BUFFER,
        },
        (error, stdout, stderr) => {
          const exitCode = typeof error?.code === "number" ? error.code : (error ? 1 : 0);
          finalize(error ? error.message : null, exitCode, stdout, stderr);
        },
      );
      job.process = child;
    };

    if (this.fastExecPool && canUsePersistentExec(this.platform, job.command)) {
      const abortController = new AbortController();
      job.abortController = abortController;
      if (batch.cancelled) abortController.abort();
      job.runPromise = this.fastExecPool.exec(job.command, job.cwd, job.timeoutMs, abortController.signal).then((result) => {
        job.abortController = null;
        job.runPromise = null;
        if (result?.fastExecUnavailable && !batch.cancelled) {
          this.fastExecStats.unavailable += 1;
          runIsolated();
          return;
        }
        this.fastExecStats.persistent += 1;
        const exitCode = typeof result?.exitCode === "number" ? result.exitCode : (result?.ok ? 0 : 1);
        const errorMessage = result?.error ? String(result.error) : (exitCode !== 0 ? `Command exited with code ${exitCode}` : null);
        finalize(errorMessage, exitCode, result?.stdout ?? "", result?.stderr ?? "");
      }).catch((error) => {
        job.abortController = null;
        job.runPromise = null;
        if (!batch.cancelled) {
          this.fastExecStats.unavailable += 1;
          runIsolated();
          return;
        }
        finalize(error instanceof Error ? error.message : "batch_job_failed", 1, "", "");
      });
      return;
    }

    this.fastExecStats.isolated += 1;
    runIsolated();
  }

  #finishBatchIfDone(batch) {
    if (batch.jobs.every((job) => ["completed", "failed", "cancelled"].includes(job.status))) {
      batch.endedAt ||= new Date().toISOString();
    }
  }

  #jobSummary(job) {
    return {
      jobId: job.jobId,
      index: job.index,
      status: job.status,
      queuedAt: job.queuedAt,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      queueWaitMs: job.queueWaitMs,
      durationMs: job.durationMs,
      exitCode: job.exitCode,
      error: job.error,
    };
  }

  #batchSummary(batch) {
    const counts = { queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
    for (const job of batch.jobs) counts[job.status] = (counts[job.status] || 0) + 1;
    return {
      ok: true,
      batchId: batch.batchId,
      createdAt: batch.createdAt,
      endedAt: batch.endedAt,
      requestedConcurrency: batch.requestedConcurrency,
      cancelled: batch.cancelled,
      counts,
      jobs: batch.jobs.map((job) => this.#jobSummary(job)),
    };
  }

  #append(session, stream, data) {
    const text = data.toString();
    for (let offset = 0; offset < text.length; offset += 4096) {
      const part = text.slice(offset, offset + 4096);
      session.chunks.push({ seq: session.nextSeq++, stream, text: part });
      session.totalChars += part.length;
    }

    while (session.totalChars > MAX_SESSION_BUFFER && session.chunks.length > 1) {
      const removed = session.chunks.shift();
      session.totalChars -= removed.text.length;
    }
    if (text.length) this.#notifyWaiters(session);
  }

  #notifyWaiters(session) {
    for (const notify of session.waiters) notify();
  }

  #captureState(session) {
    return {
      outputDraining: !session.closed && session.status !== "running",
      ...(session.captureAbandoned ? {
        captureAbandoned: true, outputIncomplete: true, descendantState: "unknown",
      } : {}),
      ...(session.inputError ? { inputError: session.inputError } : {}),
    };
  }

  #summary(session) {
    return {
      sessionId: session.id,
      processEpoch: session.processEpoch,
      type: session.type,
      command: session.command,
      cwd: session.cwd,
      pid: session.pid,
      status: session.status,
      ...this.#captureState(session),
      exitCode: session.exitCode,
      signal: session.signal,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      nextSeq: session.nextSeq - 1,
      ...(session.owned?{fullJobId:session.owned.jobId,resourceReconciliationRequired:session.status!=="running"}:{}),
    };
  }

  #get(sessionId) {
    if (typeof sessionId !== "string") throw new Error("invalid_session_id");
    return this.sessions.get(sessionId) ?? null;
  }

  #getBatch(batchId) {
    if (typeof batchId !== "string") throw new Error("invalid_batch_id");
    const batch = this.batches.get(batchId);
    if (!batch) throw new Error("batch_not_found");
    return batch;
  }

  #cleanup() {
    const now = Date.now();
    for (const [id, session] of this.sessions) {
      if (!session.closed || session.status === "running" || !session.endedAt) continue;
      if (now - Date.parse(session.endedAt) > ENDED_TTL_MS) this.sessions.delete(id);
    }
    // Same-process replay is bounded by age, count and captured characters.
    // Never evict a running/draining session or a Full-owned compatibility
    // session under legacy capacity pressure; native Full has its own owner.
    const completed = [...this.sessions.values()].filter(session => session.closed && !session.owned);
    let retainedChars = completed.reduce((total, session) => total + session.totalChars, 0);
    let retainedCount = completed.length;
    if (retainedCount > MAX_RETAINED_SESSIONS || retainedChars > MAX_RETAINED_SESSION_CHARS) {
      completed.sort((a, b) => a.completionSequence - b.completionSequence);
    }
    for (const session of completed) {
      if (retainedCount <= MAX_RETAINED_SESSIONS && retainedChars <= MAX_RETAINED_SESSION_CHARS) break;
      this.sessions.delete(session.id);
      retainedCount -= 1;
      retainedChars -= session.totalChars;
    }
    for (const [id, batch] of this.batches) {
      if (!batch.endedAt) continue;
      if (now - Date.parse(batch.endedAt) > ENDED_TTL_MS) this.batches.delete(id);
    }

    const retainedCompleted = [...this.batches.entries()]
      .filter(([, batch]) => Boolean(batch.endedAt))
      .sort((a, b) => Date.parse(b[1].endedAt) - Date.parse(a[1].endedAt));
    for (const [id] of retainedCompleted.slice(MAX_RETAINED_BATCHES)) {
      this.batches.delete(id);
    }
  }
}
