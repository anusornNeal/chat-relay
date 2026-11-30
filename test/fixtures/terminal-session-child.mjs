import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

// Controlled pipe/exit ordering; no OS process or native containment is claimed.
export function terminalChildFixture() {
  const children = [];
  let nextPid = 10000;
  const spawnSession = () => {
    const child = new EventEmitter();
    Object.assign(child, {
      pid: ++nextPid, exitCode: null, signalCode: null, killed: false,
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.killed = true; return true; },
    });
    children.push(child);
    return child;
  };
  const exit = (child, code = 0, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit("exit", code, signal);
  };
  const close = (child, code = child.exitCode, signal = child.signalCode) => {
    child.stdout.end();
    child.stderr.end();
    child.stdin.end();
    child.emit("close", code, signal);
  };
  const finish = (child, stdout = "", stderr = "") => {
    if (stdout) child.stdout.write(stdout);
    if (stderr) child.stderr.write(stderr);
    exit(child);
    close(child);
  };
  return { children, spawnSession, exit, close, finish };
}
