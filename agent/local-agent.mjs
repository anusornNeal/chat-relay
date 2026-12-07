import WebSocket from "ws";
import {createHash} from "node:crypto";
import { DesktopManager, createDesktopPlatformAdapter } from "./desktop-manager.mjs";
import { FileManager } from "./file-manager.mjs";
import { LocalUsageHistory, usageFileForAgent } from "./local-usage.mjs";
import { GitWorktreeManager } from "./git-worktree-manager.mjs";
import { ProcessManager } from "./process-manager.mjs";
import { TerminalManager } from "./terminal-manager.mjs";
import { CapabilityScheduler } from "./capability-scheduler.mjs";
import { AgentConnectionState, safeConnectionReason } from "./connection-state.mjs";
import { buildAgentHello } from "./protocol.mjs";
import { createCoreEventBridge, fullUnavailable, hasFullSessionRequest } from "./full-bridge.mjs";
import { takeFullBootstrap, FULL_STARTUP_EXIT_CODE } from "./full-session-dispatch.mjs";
import { startSupervisedFull } from "./full-runtime-supervisor.mjs";
import { validAutomaticSessionContext } from "../packages/full-contracts/auto-session.mjs";
import { createParentAuthorizationClient } from "./full-desktop-auth.mjs";
import {
  AgentLifecycle,
  AGENT_RESTART_EXIT_CODE,
  AGENT_UPGRADE_EXIT_CODE,
  summarizeAgentWork,
} from "./lifecycle.mjs";
import { humanizeToolCall } from "./toolcall-summary.mjs";
import { describeToolActivity } from "./toolcall-context.mjs";
import { createMonitorActivity, describeFullMonitorActivity, observedTerminalResult } from "./monitor-activity.mjs";
import {captureActivityFor,runActivityCapture,finishActivityCapture,describeLocalSearch} from "./activity-capture.mjs";
import { toolErrorGuidance } from "./tool-error-guidance.mjs";
import {
  HeartbeatAckWatchdog,
  HEARTBEAT_ACK_TIMEOUT_REASON,
} from "./heartbeat-ack-watchdog.mjs";

const relayUrl = process.env.RELAY_URL;
const agentToken = process.env.AGENT_TOKEN;
const agentId = process.env.AGENT_ID || "default";
const agentName = process.env.AGENT_NAME || agentId;
const reconnectMs = Number(process.env.RECONNECT_MS ?? 2000);
const terminalEnabled = process.env.TERMINAL_ENABLED === "1";
const desktopEnabled = process.env.DESKTOP_ENABLED === "1";
const ipcUiEnabled = process.env.CHAT_RELAY_UI === "ipc";
let fullBootstrap,fullRuntime=null,fullStarting=null;
try{fullBootstrap=takeFullBootstrap();}catch{
  console.error("Full runtime unavailable: invalid local bootstrap. No Core fallback was started.");
  process.exit(FULL_STARTUP_EXIT_CODE);
}
const fullEvents = process.env.CHAT_RELAY_FULL_EVENTS === "1" && typeof process.send === "function"
  ? createCoreEventBridge({ enabled: true, send: (message, done) => process.send(message, done) })
  : null;

const monitorEnabled=fullBootstrap?.headless===false;
const monitorAccountId=monitorEnabled?fullBootstrap.localPrincipal?.accountId:null;
const monitorTerminalEnabled=monitorEnabled&&fullBootstrap.localPrincipal?.scopes?.includes("terminal")===true;
const monitorActivity=monitorEnabled?createMonitorActivity():null;
function monitorSnapshot(){
  const connection=connectionState.snapshot();
  let relayHost="";try{relayHost=new URL(relayUrl).host.slice(0,200);}catch{}
  return {agentName:String(agentName).slice(0,128).toWellFormed(),agentId,version:agentHello.agentVersion,
    relayHost,connection:connection.state,reconnects:connection.reconnectCount,uptimeSeconds:Math.floor(process.uptime()),
    terminalEnabled,desktopEnabled:desktopEnabled&&desktopAdapter.supported,
    ...monitorActivity?.snapshot(),work:currentWorkSummary()};
}
function emitUi(event, payload = {}, activityDetails = null) {
  if(monitorEnabled&&fullRuntime){
    // For other accounts or old unattributed requests, retain only generic call counts/labels.
    const localPayload=event==="tool:start"&&payload.monitorOwned!==true?{requestId:payload.requestId,action:payload.action,requestBytes:payload.requestBytes}:payload;
    if(monitorActivity.accept(event,activityDetails?{...localPayload,activityDetails}:localPayload)||event==="connection"||event==="system")fullRuntime.monitorChanged();
  }
  if (!ipcUiEnabled || typeof process.send !== "function") return;
  try { process.send({ type: "chat-relay-ui", event, at: new Date().toISOString(), ...payload }); } catch {}
}

function plainLog(...args) {
  if (!ipcUiEnabled) console.log(...args);
}

function plainError(...args) {
  if (!ipcUiEnabled) console.error(...args);
  emitUi("system", { level: "error", message: args.map((item) => String(item)).join(" ") });
}
const desktopAdapter = createDesktopPlatformAdapter({ platform: process.platform });
const agentHello = buildAgentHello({
  platform: desktopAdapter.platform,
  terminalEnabled,
  desktopEnabled: desktopEnabled && desktopAdapter.supported,
});
const MAX_RESPONSE_BYTES = 60 * 1024;
const terminals = new TerminalManager({
  batchConcurrency: process.env.TERMINAL_BATCH_CONCURRENCY,
  maxQueuedJobs: process.env.TERMINAL_BATCH_MAX_QUEUED,
  fastExec: process.env.TERMINAL_FAST_EXEC !== "0",
  fastExecPoolSize: process.env.TERMINAL_FAST_EXEC_POOL_SIZE,
  fastExecIdleMs: process.env.TERMINAL_FAST_EXEC_IDLE_MS,
});
const scheduler = new CapabilityScheduler({
  full:!!fullBootstrap,
  maxQueued: process.env.AGENT_MAX_QUEUED,
  queueTimeoutMs: process.env.AGENT_QUEUE_TIMEOUT_MS,
  fileConcurrency: process.env.AGENT_FILE_CONCURRENCY,
  processConcurrency: process.env.AGENT_PROCESS_CONCURRENCY,
  terminalExecConcurrency: process.env.AGENT_TERMINAL_EXEC_CONCURRENCY,
  terminalControlConcurrency: process.env.AGENT_TERMINAL_CONTROL_CONCURRENCY,
  desktopReadConcurrency: process.env.AGENT_DESKTOP_READ_CONCURRENCY,
});
const connectionState = new AgentConnectionState({
  baseReconnectMs: reconnectMs,
  maxReconnectMs: process.env.RECONNECT_MAX_MS,
  heartbeatMs: process.env.AGENT_HEARTBEAT_MS,
});
const files = new FileManager(process.env.ALLOWED_ROOTS);
const gitWorktrees = new GitWorktreeManager(files.getRoots(), { platform: process.platform });
const processes = new ProcessManager();
const desktop = new DesktopManager({
  enabled: desktopEnabled,
  adapter: desktopAdapter,
  controlMaxQueued: process.env.DESKTOP_CONTROL_MAX_QUEUED,
  controlQueueTimeoutMs: process.env.AGENT_QUEUE_TIMEOUT_MS,
});
const usage = new LocalUsageHistory({ file: process.env.CHAT_RELAY_USAGE_DISABLED === "1" ? null : usageFileForAgent(agentId) });
// Correlate asynchronous batch/session output with the project where work began.
// Local only, bounded and never queried from the Worker.
const recentToolProjects = new Map();
function rememberToolProject(id, project) {
  if (!id || !project) return;
  const key = String(id);
  recentToolProjects.delete(key);
  recentToolProjects.set(key, project);
  if (recentToolProjects.size > 96) recentToolProjects.delete(recentToolProjects.keys().next().value);
}
const RECENT_TIMING_KEYS = ["queueWaitMs", "inputMs", "explicitWaitMs", "settleMs", "captureMs", "encodeMs", "workerMs", "managerMs", "totalMs", "requestedActions", "executedActions"];
function recentTiming(value) {
  if (!value || typeof value !== "object") return null;
  const output = {};
  for (const key of RECENT_TIMING_KEYS) {
    const number = Number(value[key]);
    if (Number.isFinite(number) && number >= 0) output[key] = Math.round(number);
  }
  return Object.keys(output).length > 0 ? output : null;
}
let reauthorizationRequired = false;
let activeSocket = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let transportHeartbeatTimer = null;
let transportPongDeadlineTimer = null;
let stopping = false;

const TRANSPORT_PING_MS = Math.max(5000, Math.min(Number(process.env.AGENT_TRANSPORT_PING_MS) || 20000, 60000));
const TRANSPORT_PONG_TIMEOUT_MS = Math.max(3000, Math.min(Number(process.env.AGENT_TRANSPORT_PONG_TIMEOUT_MS) || 8000, 30000));
const FAST_RECONNECT_MS = Math.max(100, Math.min(Number(process.env.AGENT_FAST_RECONNECT_MS) || 250, 5000));
const FAST_RECONNECT_STABLE_MS = Math.max(5000, Math.min(Number(process.env.AGENT_FAST_RECONNECT_STABLE_MS) || 30000, 300000));
const HEARTBEAT_ACK_TIMEOUT_MS = Math.max(15000, Math.min(Number(process.env.AGENT_HEARTBEAT_ACK_TIMEOUT_MS) || 90000, 180000));
const heartbeatAckWatchdog = new HeartbeatAckWatchdog({
  timeoutMs: HEARTBEAT_ACK_TIMEOUT_MS,
  onTimeout: () => {
    const socket = activeSocket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    connectionState.markSocketError(HEARTBEAT_ACK_TIMEOUT_REASON);
    try { socket.terminate(); } catch {}
  },
});

// Legacy requests do not carry a task binding. While a Full terminal job
// holds agent-wide effects, reject overlapping legacy mutations. Existing
// legacy terminal sessions/batches must finish before a new owned job starts.
let legacyEffectsInFlight=0;
const inFlightRequests = new Map();
const LEGACY_EFFECTS=new Set(["fs.editMany","fs.write","fs.edit","fs.mkdir","fs.move","fs.delete","git.worktree.cleanup","process.kill",
  "desktop.clipboard.write","desktop.window.focus","desktop.mouse.click_image","desktop.mouse.click","desktop.keyboard.input","desktop.step",
  "terminal.exec","terminal.exec.compact","terminal.batch.start","terminal.batch.cancel","terminal.start","terminal.shell.start","terminal.write","terminal.kill"]);
const MUTATING_FULL_OPERATIONS = new Set(["full.workspace.edit", "full.job.start", "full.job.cancel", "full.desktop.step", "full.session.delete"]);
function isMutatingPayload(action, payload) {
  if (LEGACY_EFFECTS.has(action)) return true;
  return action === "full.invoke" && MUTATING_FULL_OPERATIONS.has(payload?.operation);
}
function legacyBusy(){
  if(legacyEffectsInFlight)return true;
  const observed=terminals.observability();
  return observed.sessions.some(s=>s.status==="running")||observed.drainingSessions>0||observed.activeExecJobs>0||observed.queuedJobs>0;
}
function currentWorkSummary() {
  const work=summarizeAgentWork({
    terminal: terminals.observability(),
    scheduler: scheduler.snapshot(),
    desktop: desktop.getConfig(),
  });
  return fullRuntime?{...work,activeFullRequests:fullRuntime.pending}:work;
}

const lifecycle = new AgentLifecycle({ workSummary: currentWorkSummary });

if (!relayUrl || !agentToken) {
  plainError("RELAY_URL and AGENT_TOKEN are required");
  process.exit(1);
}

const wsUrl = relayUrl.replace(/^http/, "ws").replace(/\/$/, "") +
  `/agent?agentId=${encodeURIComponent(agentId)}`;

function serializeResponse(requestId, payload, meta) {
  const response = JSON.stringify({ requestId, payload, ...(meta ? { meta } : {}) });
  const bytes = Buffer.byteLength(response, "utf8");
  if (bytes <= MAX_RESPONSE_BYTES) return { text: response, bytes };
  const fallback = JSON.stringify({
    requestId,
    payload: {
      ok: false,
      error: "response_too_large",
      maxBytes: MAX_RESPONSE_BYTES,
    },
  });
  return { text: fallback, bytes: Buffer.byteLength(fallback, "utf8") };
}

async function handlePayload(payload, metadata) {
  if (!payload || typeof payload !== "object") return payload;
  const action = String(payload.action ?? "");
  if (action === "full.invoke") {
    if (stopping || reauthorizationRequired || !fullRuntime?.available) return fullUnavailable();
    const gate=lifecycle.guard(String(payload.operation??action));
    if(gate)return gate;
    return fullRuntime.dispatch(payload,metadata);
  }
  if (hasFullSessionRequest(payload) || action.startsWith("full.")) return fullUnavailable();
  const lifecycleGate = lifecycle.guard(action);
  if (lifecycleGate) return lifecycleGate;

  switch (action) {
    case "ping":
      return { ok: true, action: "pong", at: new Date().toISOString(), agentId, agentName };

    case "agent.config":
      return processes.info({
        agentId,
        agentName,
        terminalEnabled,
        terminalBatch: terminals.getBatchConfig(),
        terminalExec: terminals.getExecConfig(),
        concurrency: scheduler.snapshot(),
        desktop: desktop.getConfig(),
        allowedRoots: files.getRoots(),
        reconnectMs: connectionState.baseReconnectMs,
        connection: { ...connectionState.snapshot(), processId: process.pid },
        heartbeatAckWatchdog: heartbeatAckWatchdog.snapshot(),
        lifecycle: lifecycle.snapshot(),
        ...(fullRuntime?{full:fullRuntime.status}:{}),
        terminalContinuity: {
          processId: process.pid,
          ...terminals.getContinuityConfig(),
        },
        protocol: {
          protocolVersion: agentHello.protocolVersion,
          agentVersion: agentHello.agentVersion,
          platform: agentHello.platform,
          arch: agentHello.arch,
          capabilities: fullRuntime ? [...agentHello.capabilities, ...fullRuntime.capabilities] : agentHello.capabilities,
        },
      });
    case "agent.recentCalls":
      return usage.recent(payload.limit);
    case "agent.recentCalls.page":
      return usage.page(payload.limit, payload.cursor);
    case "agent.usageStats":
      return usage.stats(payload.days);
    case "agent.lifecycle.status":
      return { ok: true, lifecycle: lifecycle.snapshot() };
    case "agent.lifecycle.drain":
      return lifecycle.drain();
    case "agent.lifecycle.resume":
      return lifecycle.resume();
    case "agent.lifecycle.restart": {
      const result = lifecycle.requestRestart();
      if (result.ok) setTimeout(restartAgentProcess, 150);
      return result;
    }
    case "agent.lifecycle.upgrade": {
      // The next Core release must be checked against the pinned Full artifact.
      // Do not hand an opted-in runner to an older CLI that may ignore --full.
      if(fullRuntime)return {ok:false,error:"full_manual_upgrade_required"};
      const result = lifecycle.requestUpgrade();
      if (result.ok) setTimeout(upgradeAgentProcess, 150);
      return result;
    }

    case "fs.stat":
      return files.stat(payload.path, payload.missingOk);
    case "fs.list":
      return files.list(payload.path, payload.depth, payload.offset, payload.limit, payload.maxBytes);
    case "fs.read":
      return files.read(payload.path, payload.offset, payload.length, payload.maxBytes, payload.tail);
    case "fs.readMany":
      return files.readMany(payload.paths, payload.maxTotalBytes);
    case "fs.readMany.relative":
      return files.readMany(payload.paths, payload.maxTotalBytes, payload.basePath);
    case "fs.batch":
      return files.batch(payload.operations, payload.maxTotalBytes);
    case "fs.batch.compact":
      return files.batch(payload.operations, payload.maxTotalBytes, {
        basePath: payload.basePath, deduplicatePreviews: payload.deduplicatePreviews,
      });
    case "fs.editMany":
      return files.editMany(payload.operations, payload.basePath);
    case "fs.artifact":
      return files.exportArtifact(payload.path, payload.maxBytes);
    case "fs.write":
      return files.write(payload.path, payload.content, payload.mode);
    case "fs.edit":
      return files.edit(payload.path, payload.oldText, payload.newText, payload.expectedReplacements);
    case "fs.mkdir":
      return files.mkdir(payload.path);
    case "fs.move":
      return files.move(payload.source, payload.destination);
    case "fs.delete":
      return files.remove(payload.path, payload.recursive);
    case "fs.search.start":
      return files.startSearch(payload.path, payload.pattern, payload.searchType, payload.maxResults, payload.previewLines, {
        patterns: payload.patterns,
        regex: payload.regex,
        caseSensitive: payload.caseSensitive,
      });
    case "fs.search.results":
      return files.getSearchResultsWithPreview(payload.sessionId, payload.offset, payload.length, payload.previewLines);

    case "git.worktree.cleanup":
      return gitWorktrees.cleanup(payload.repoPath, payload.worktreePath);

    case "process.list":
      return processes.list(payload.filter);
    case "process.kill":
      return processes.kill(payload.pid);

    case "desktop.screenshot":
      return desktop.screenshot(payload);
    case "desktop.clipboard.read":
      return desktop.clipboardRead(payload);
    case "desktop.clipboard.write":
      return desktop.clipboardWrite(payload);
    case "desktop.window.list":
      return desktop.listWindows(payload);
    case "desktop.window.focus":
      return desktop.focusWindow(payload);
    case "desktop.mouse.click_image":
      return desktop.clickImageTarget(payload);
    case "desktop.mouse.click":
      return desktop.mouseClick(payload);
    case "desktop.keyboard.input":
      return desktop.keyboardInput(payload);
    case "desktop.step":
      return desktop.step(payload);

    case "terminal.exec":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.exec(payload.command, payload.cwd, payload.timeoutMs);
    case "terminal.exec.compact":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.execCompact(payload.command, payload.cwd, payload.timeoutMs, payload.outputMode, payload.outputChars);
    case "terminal.batch.start":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.batchStart(payload.jobs, { cwd: payload.cwd, timeoutMs: payload.timeoutMs, concurrency: payload.concurrency, observability: payload.observability });
    case "terminal.batch.status":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.batchStatus(payload.batchId);
    case "terminal.batch.read":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.batchRead(payload.batchId, payload.maxChars);
    case "terminal.batch.read.compact":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.batchReadCompact(payload.batchId, payload.maxChars, payload.outputMode, payload.outputChars, payload.jobIndex);
    case "terminal.batch.cancel":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.batchCancel(payload.batchId);
    case "terminal.start":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.start(payload.command, payload.cwd, payload.observability);
    case "terminal.shell.start":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.startShell(payload.cwd, payload.observability);
    case "terminal.read":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return usage.observeTerminalRead(payload.waitMs ?? 0, observe => terminals.readWithWait(payload.sessionId, payload.afterSeq, payload.maxChars, payload.waitMs ?? 0, undefined, observe));
    case "terminal.read.compact":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return usage.observeTerminalRead(payload.waitMs ?? 0, observe => terminals.readCompact(payload.sessionId, payload.afterSeq, payload.maxChars, payload.waitMs ?? 0, payload.outputMode, payload.outputChars, undefined, observe));
    case "terminal.write":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.write(payload.sessionId, payload.input, payload.appendNewline !== false);
    case "terminal.kill":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.kill(payload.sessionId);
    case "terminal.list":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.list();
    case "terminal.observability":
      if (!terminalEnabled) return { ok: false, error: "terminal_disabled" };
      return terminals.observability();

    default:
      return { ok: false, error: "unknown_action" };
  }
}

function clearReconnectTimer() {
  if (!reconnectTimer) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function stopHeartbeat() {
  heartbeatAckWatchdog.stop();
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (transportHeartbeatTimer) {
    clearInterval(transportHeartbeatTimer);
    transportHeartbeatTimer = null;
  }
  if (transportPongDeadlineTimer) {
    clearTimeout(transportPongDeadlineTimer);
    transportPongDeadlineTimer = null;
  }
}

function armTransportPongDeadline(socket) {
  if (transportPongDeadlineTimer) clearTimeout(transportPongDeadlineTimer);
  transportPongDeadlineTimer = setTimeout(() => {
    if (socket !== activeSocket || socket.readyState !== WebSocket.OPEN) return;
    connectionState.markSocketError("transport_pong_timeout");
    try { socket.terminate(); } catch {}
  }, TRANSPORT_PONG_TIMEOUT_MS);
}

function sendTransportPing(socket) {
  if (socket !== activeSocket || socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.ping();
    armTransportPongDeadline(socket);
  } catch (error) {
    connectionState.markSocketError(error instanceof Error ? error.message : "transport_ping_failed");
    try { socket.terminate(); } catch {}
  }
}

function sendHeartbeat(socket) {
  if (socket !== activeSocket || socket.readyState !== WebSocket.OPEN) return;
  const now = Date.now();
  try {
    socket.send(JSON.stringify({
      control: "agent_heartbeat",
      at: now,
      agentId,
      processId: process.pid,
      heartbeatMs: connectionState.heartbeatMs,
      lifecycle: lifecycle.snapshot(),
      health: {
        reconnectCount: connectionState.reconnectCount,
        reconnectAttempt: connectionState.reconnectAttempt,
        processStartedAt: connectionState.processStartedAt,
        connectedAt: connectionState.connectedAt,
        lastDisconnectedAt: connectionState.lastDisconnectedAt,
        lastCloseCode: connectionState.lastCloseCode,
        lastDisconnectReason: connectionState.lastDisconnectReason,
        lastConnectionDurationMs: connectionState.lastConnectionDurationMs,
        lastSocketError: connectionState.lastSocketError,
        serverConnectionGeneration: connectionState.serverConnectionGeneration,
        lastRecoveryMs: connectionState.lastRecoveryMs,
        disconnectsWithInFlight: connectionState.disconnectsWithInFlight,
        inFlightAtDisconnectTotal: connectionState.inFlightAtDisconnectTotal,
        mutatingInFlightAtDisconnect: connectionState.mutatingInFlightAtDisconnect,
        responsesDroppedAfterDisconnect: connectionState.responsesDroppedAfterDisconnect,
        mutatingResponsesDropped: connectionState.mutatingResponsesDropped,
        heartbeatAckWatchdog: heartbeatAckWatchdog.snapshot(now),
        queues: scheduler.snapshot(),
      },
    }));
    connectionState.markHeartbeat(now);
  } catch {}
}

function startHeartbeat(socket) {
  stopHeartbeat();
  heartbeatAckWatchdog.start();
  sendHeartbeat(socket);
  heartbeatTimer = setInterval(() => sendHeartbeat(socket), connectionState.heartbeatMs);
  transportHeartbeatTimer = setInterval(() => sendTransportPing(socket), TRANSPORT_PING_MS);
}

function sendSocketResponse(socket, requestId, payload, meta) {
  if (socket !== activeSocket || socket.readyState !== WebSocket.OPEN) return;
  try { socket.send(serializeResponse(requestId, payload, meta).text); } catch {}
}

function scheduleReconnect(code, reason) {
  if (stopping || reauthorizationRequired) return;
  const delay = connectionState.disconnectDelay(code, reason, {
    fastMs: FAST_RECONNECT_MS,
    stableMs: FAST_RECONNECT_STABLE_MS,
  });
  connectionState.scheduleReconnect(delay);
  emitUi("connection", {
    state: "reconnecting",
    reconnects: connectionState.snapshot().reconnectCount,
    delayMs: delay,
    closeCode: code ?? null,
    reason: safeConnectionReason(reason) || "socket_closed",
    category: connectionState.lastDisconnectCategory,
  });
  clearReconnectTimer();
  plainLog(`Reconnect scheduled in ${delay}ms`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}


function requireProtocolUpdate(details = {}) {
  if (stopping) return;
  stopping = true;
  connectionState.markStopping("protocol_incompatible");
  clearReconnectTimer();
  stopHeartbeat();
  const socket = activeSocket;
  activeSocket = null;
  try { socket?.terminate(); } catch {}
  terminals.close();
  desktop.close();
  const expected = details.expectedProtocolVersion ?? "current";
  const received = details.receivedProtocolVersion ?? agentHello.protocolVersion;
  plainError(`Agent protocol is incompatible (local=${received}, relay=${expected}). Update Chat Relay, then reconnect.`);
  exitWithFullDrain(3);
}

function requireReauthorization(reason = "credential_revoked") {
  if (reauthorizationRequired) return;
  reauthorizationRequired = true;
  connectionState.markReauthorization(reason);
  clearReconnectTimer();
  stopHeartbeat();
  const socket = activeSocket;
  activeSocket = null;
  try { socket?.terminate(); } catch {}
  terminals.close();
  desktop.close();
  plainError("Agent credential was revoked or rejected.");
  plainError('Recovery: run "chat-relay login --force", then "chat-relay remote".');
  exitWithFullDrain(2);
}

function connect() {
  if (stopping || reauthorizationRequired) return;
  clearReconnectTimer();
  connectionState.markConnecting();
  emitUi("connection", {
    state: connectionState.snapshot().reconnectCount > 0 ? "reconnecting" : "connecting",
    reconnects: connectionState.snapshot().reconnectCount,
  });
  plainLog(`Connecting to ${wsUrl}`);
  plainLog(`Terminal access: ${terminalEnabled ? "enabled" : "disabled"}`);
  const desktopConfig = desktop.getConfig();
  plainLog("Desktop access: " + (!desktopEnabled ? "disabled" : desktopConfig.supported ? "enabled" : `unsupported (${desktopConfig.platform})`));

  const socket = new WebSocket(wsUrl, {
    headers: { Authorization: `Bearer ${agentToken}` },
  });
  activeSocket = socket;

  socket.on("open", () => {
    if (socket !== activeSocket) return;
    socket.send(JSON.stringify(fullRuntime ? { ...agentHello, capabilities: [...agentHello.capabilities, ...fullRuntime.capabilities] } : agentHello));
    connectionState.markConnected();
    emitUi("connection", { state: "connected", reconnects: connectionState.snapshot().reconnectCount });
    startHeartbeat(socket);
    plainLog("Agent connected");
  });

  socket.on("pong", () => {
    if (socket !== activeSocket) return;
    if (transportPongDeadlineTimer) {
      clearTimeout(transportPongDeadlineTimer);
      transportPongDeadlineTimer = null;
    }
  });

  socket.on("message", async (raw) => {
    if (socket !== activeSocket) return;
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (message?.control === "agent_heartbeat_ack") {
      heartbeatAckWatchdog.acknowledge();
      if (!connectionState.markServerConnectionGeneration(message.connectionGeneration)) {
        try { socket.terminate(); } catch {}
      }
      return;
    }
    if (message?.control === "learn_activity") {
      const activity = message.activity && typeof message.activity === "object" ? message.activity : null;
      const change = message.change && typeof message.change === "object" ? message.change : null;
      if(monitorEnabled&&activity?.accountId&&activity.accountId!==monitorAccountId)return;
      emitUi("learn", {
        ...(activity ? { activity } : {}),
        ...(change ? { change } : {}),
      });
      return;
    }
    if (message?.control === "credential_revoked") {
      requireReauthorization("credential_revoked");
      return;
    }
    if (message?.control === "protocol_incompatible") {
      requireProtocolUpdate(message);
      return;
    }

    if (!message || typeof message.requestId !== "string") return;

    const startedAt = Date.now();
    const action = message.payload && typeof message.payload === "object"
      ? String(message.payload.action ?? "unknown")
      : "unknown";
    const callSummary = humanizeToolCall(message.payload);
    const uiActivity = describeToolActivity(message.payload, files.getRoots(), recentToolProjects);
    const requestBytes = Buffer.byteLength(raw);
    const ownedFull=action==="full.invoke"&&!!monitorAccountId&&message.payload?.principal?.accountId===monitorAccountId&&message.payload?.principal?.agentId===agentId;
    // Old Workers may still supply their authenticated attribution hint.
    // Use only the account for display authorization, never resolve a session.
    const observedAccount=monitorEnabled?(message.monitorAccountId??(validAutomaticSessionContext(message.autoSession)?message.autoSession.accountId:null)):null;
    const ownedCore=action!=="full.invoke"&&monitorEnabled&&!!monitorAccountId&&observedAccount===monitorAccountId;
    const pollTarget=ownedFull&&message.payload.operation==="full.job.read"?message.payload.input?.jobId:action==="terminal.read"||action==="terminal.read.compact"?message.payload.sessionId:null;
    const pollOwner=ownedFull?[message.payload.principal.accountId,message.payload.input?.taskSessionId]:ownedCore?[monitorAccountId]:null;
    const monitorPollKey=monitorEnabled&&pollOwner&&typeof pollTarget==="string"&&pollTarget.length>0&&pollTarget.length<=256?createHash("sha256").update(JSON.stringify([pollOwner,pollTarget])).digest("hex").slice(0,24):null;
    const capture=monitorEnabled&&(ownedCore||ownedFull)?captureActivityFor(message.payload):null;
    const captured=result=>{try{return finishActivityCapture(capture,message.payload,result);}catch{return null;}};
    emitUi("tool:start", { requestId: message.requestId, action, summary: callSummary, ...uiActivity, requestBytes,
      ...(monitorPollKey?{monitorPollKey}:{}),
      ...(monitorEnabled&&(ownedCore||ownedFull)?describeLocalSearch(message.payload):{}),
      ...(ownedFull?{monitorAction:message.payload.operation,monitorOperation:describeFullMonitorActivity(message.payload.operation,message.payload.input),monitorTaskSessionId:message.payload.input?.taskSessionId}:{}),
      monitorOwned:ownedCore||ownedFull });
    fullEvents?.publish("tool.accepted", message.requestId, action, message.payload?.observability);
    let scheduleMeta = { lane: "unknown", queueWaitMs: 0, queueDepthAtStart: 0, activeAtStart: 0 };
    let handlerDurationMs = 0;
    const mutating = isMutatingPayload(action, message.payload);
    inFlightRequests.set(message.requestId, { socket, action, mutating, startedAt });
    try {
      const schedulingAction = (action === "terminal.read" || action === "terminal.read.compact") && Number(message.payload?.waitMs) > 0
        ? "terminal.read.wait" : action;
      const run=action==="full.invoke"?work=>work({lane:"fullBroker"}):work=>scheduler.run(schedulingAction,work);
      const result = await run(async (meta = {}) => {
        scheduleMeta = { ...scheduleMeta, ...meta };
        const handlerStartedAt = Date.now();
        try {
          const effect=!!fullRuntime&&LEGACY_EFFECTS.has(action);
          if(effect&&fullRuntime.blocksLegacyEffects())return {ok:false,error:"full_scoped_effect_active"};
          if(effect)legacyEffectsInFlight++;
          try{return await runActivityCapture(capture,()=>handlePayload(message.payload,{requestId:message.requestId,requestBytes}));}
          finally{if(effect)legacyEffectsInFlight--;}
        } finally {
          handlerDurationMs = Math.max(0, Date.now() - handlerStartedAt);
        }
      });
      const responseMeta = {
        agentQueueWaitMs: scheduleMeta.queueWaitMs,
        agentHandlerMs: handlerDurationMs,
        lane: scheduleMeta.lane,
      };
      const advised = result && typeof result === "object" && result.ok === false && result.error
        ? { ...result, ...toolErrorGuidance(action, String(result.error), message.payload) }
        : result;
      const serialized = serializeResponse(message.requestId, advised, responseMeta);
      // Flush the wire response before local usage, diff capture, and monitor UI bookkeeping.
      let delivered = false;
      if (socket === activeSocket && socket.readyState === WebSocket.OPEN) {
        try { socket.send(serialized.text); delivered = true; } catch {}
      }
      if (!delivered) {
        connectionState.recordDroppedResponse({ mutating });
      }
      const durationMs = Date.now() - startedAt;
      const timing = recentTiming(result?.timing);
      if (result?.ok !== false) {
        if (action === "terminal.batch.start") rememberToolProject(result?.batchId, uiActivity.project);
        if (action === "terminal.start" || action === "terminal.shell.start" || action === "fs.search.start") {
          rememberToolProject(result?.sessionId, uiActivity.project);
        }
      }
      if (action === "terminal.exec.compact") rememberToolProject(result?.rawOutputId, uiActivity.project);
      const recentEntry = {
        at: new Date().toISOString(),
        action,
        summary: callSummary,
        durationMs,
        queueWaitMs: scheduleMeta.queueWaitMs,
        handlerDurationMs,
        lane: scheduleMeta.lane,
        ...(timing ? { timing } : {}),
        ...(typeof result?.execMode === "string" ? { execMode: result.execMode } : {}),
        ok: !(result && typeof result === "object" && result.ok === false),
        ...(result && typeof result === "object" && result.ok === false && result.error ? { error: String(result.error) } : {}),
      };
      const responseBytes = serialized.bytes;
      try { usage.record({ ...recentEntry, requestBytes, responseBytes }, message.payload, result); } catch {}
      let activityDetails=captured(result);
      if(monitorTerminalEnabled&&(ownedCore||ownedFull)){
        const terminal=ownedFull?observedTerminalResult(message.payload.operation,result?.result):observedTerminalResult(action,result);
        if(terminal)activityDetails={...(activityDetails??{files:[],omitted:0}),terminal};
      }
      if(ownedFull&&message.payload.operation==="full.coding.prepare"&&result?.result?.taskSessionId){
        monitorActivity?.bindSession(message.requestId,result.result.taskSessionId);
      }
      if(ownedFull&&message.payload.operation==="full.session.ensure"&&result?.ok===true&&result.result?.session?.taskSessionId){
        monitorActivity?.bindSession(message.requestId,result.result.session.taskSessionId);
      }
      const partialFailure=activityDetails?.files?.some(file=>file.outcome==="failed")||ownedFull&&result?.result?.ok===false;
      emitUi("tool:end", {
        requestId: message.requestId,
        action,
        summary: callSummary,
        ok: !(result && typeof result === "object" && result.ok === false)&&!partialFailure,
        durationMs,
        responseBytes,
        ...(result && typeof result === "object" && result.ok === false && result.error ? { error: String(result.error) } : partialFailure?{error:"partial_failure"}:{}),
      },activityDetails);
      if(action==="full.invoke"&&message.payload.operation==="full.session.delete"&&result?.ok===true&&result.result?.acknowledged===true){
        if(ownedFull)monitorActivity?.forgetSession(message.payload.input.taskSessionId);
      }
      fullEvents?.publish("tool.completed", message.requestId, action, message.payload?.observability, {
        ok: !(result && typeof result === "object" && result.ok === false), durationMs,
      });
    } catch (error) {
      const errorPayload = {
        ok: false,
        error: error instanceof Error ? error.message : "agent_error",
        ...(error?.mismatch && typeof error.mismatch === "object" ? { mismatch: error.mismatch } : {}),
      };
      const advisedError = { ...errorPayload, ...toolErrorGuidance(action, errorPayload.error, message.payload) };
      const serializedError = serializeResponse(message.requestId, advisedError);
      let deliveredError = false;
      if (socket === activeSocket && socket.readyState === WebSocket.OPEN) {
        try { socket.send(serializedError.text); deliveredError = true; } catch {}
      }
      if (!deliveredError) {
        connectionState.recordDroppedResponse({ mutating });
      }
      const durationMs = Date.now() - startedAt;
      const recentEntry = {
        at: new Date().toISOString(),
        action,
        summary: callSummary,
        durationMs,
        queueWaitMs: scheduleMeta.queueWaitMs,
        handlerDurationMs,
        lane: scheduleMeta.lane,
        ok: false,
        error: errorPayload.error,
      };
      const responseBytes = serializedError.bytes;
      try { usage.record({ ...recentEntry, requestBytes, responseBytes }, message.payload, errorPayload); } catch {}
      emitUi("tool:end", {
        requestId: message.requestId,
        action,
        summary: callSummary,
        ok: false,
        durationMs,
        responseBytes,
        error: errorPayload.error,
      },captured(errorPayload));
      fullEvents?.publish("tool.completed", message.requestId, action, message.payload?.observability, { ok: false, durationMs });
    } finally {
      inFlightRequests.delete(message.requestId);
    }
  });

  socket.on("unexpected-response", (_request, response) => {
    response.resume();
    if (socket !== activeSocket || stopping || reauthorizationRequired) return;
    const statusCode = Number(response.statusCode) || 0;
    if (statusCode === 401 || statusCode === 403) {
      requireReauthorization("credential_rejected");
      return;
    }
    activeSocket = null;
    stopHeartbeat();
    const reason = statusCode > 0 ? `unexpected_response_${statusCode}` : "unexpected_response";
    connectionState.markSocketError(reason);
    scheduleReconnect(null, reason);
  });

  socket.on("close", (code, reason) => {
    if (socket !== activeSocket) return;
    let inFlightCount = 0;
    let mutatingInFlightCount = 0;
    for (const entry of inFlightRequests.values()) {
      if (entry.socket === socket) {
        inFlightCount++;
        if (entry.mutating) mutatingInFlightCount++;
      }
    }
    connectionState.recordDisconnectImpact({ inFlightCount, mutatingInFlightCount });
    activeSocket = null;
    stopHeartbeat();
    const reasonText = reason.toString();
    plainLog("Agent disconnected (" + code + ") " + (safeConnectionReason(reasonText) || "socket_closed"));
    if (code === 4001 || reasonText === "credential_revoked") {
      requireReauthorization("credential_revoked");
      return;
    }
    if (code === 4002 || reasonText === "protocol_incompatible") {
      requireProtocolUpdate({ receivedProtocolVersion: agentHello.protocolVersion });
      return;
    }
    scheduleReconnect(code, safeConnectionReason(reasonText) || "socket_closed");
  });

  socket.on("error", (error) => {
    if (socket === activeSocket && !stopping && !reauthorizationRequired) {
      connectionState.markSocketError(error.message);
      plainError("WebSocket error:", safeConnectionReason(error.message));
    }
  });
}

function restartAgentProcess() {
  if (stopping) return;
  stopping = true;
  connectionState.markStopping("restart_requested");
  clearReconnectTimer();
  stopHeartbeat();
  const socket = activeSocket;
  activeSocket = null;
  try { socket?.close(1012, "restart_requested"); } catch {}
  terminals.close();
  desktop.close();
  exitWithFullDrain(AGENT_RESTART_EXIT_CODE, 50);
}

function upgradeAgentProcess() {
  if (stopping) return;
  stopping = true;
  connectionState.markStopping("upgrade_requested");
  clearReconnectTimer();
  stopHeartbeat();
  const socket = activeSocket;
  activeSocket = null;
  try { socket?.close(1012, "upgrade_requested"); } catch {}
  terminals.close();
  desktop.close();
  exitWithFullDrain(AGENT_UPGRADE_EXIT_CODE, 50);
}

function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  connectionState.markStopping(reason);
  clearReconnectTimer();
  stopHeartbeat();
  const socket = activeSocket;
  activeSocket = null;
  try { socket?.close(1000, "client_shutdown"); } catch {}
  terminals.close();
  desktop.close();
  exitWithFullDrain(0, 50);
}

function exitWithFullDrain(code,delay=0) {
  void (async()=>{
    const terminalDrain=terminals.close();
    let exitCode=code;
    try {
      if(fullRuntime||fullStarting){
        const runtime=fullRuntime??await fullStarting;
        const result=await runtime.dispose();
        if(!result?.confirmed||result.code!==0||result.forced){
          plainError("Full shutdown requires guarded recovery before further scoped writes.");
          exitCode=FULL_STARTUP_EXIT_CODE;
        }
      }
    }catch{exitCode=FULL_STARTUP_EXIT_CODE;}
    await terminalDrain;
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    process.exit(exitCode);
  })();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("exit", () => { fullEvents?.close(); usage.close(); terminals.close(); desktop.close(); void files.close(); });

if(fullBootstrap){
  // Runner IPC is private to the parent/child pair, not the relay socket.
  let desktopOpening=false;
  process.on("message",message=>{
    if(message?.type==="chat-relay-runner"&&message.command==="shutdown"){shutdown("runner_shutdown");return;}
    if(message?.type!=="chat-relay-full-desktop"||message.kind!=="open"||
      typeof message.requestId!=="string"||!/^[a-f0-9-]{36}$/.test(message.requestId)||
      typeof message.accountId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(message.accountId)||
      Object.keys(message).some(key=>!["type","kind","requestId","accountId"].includes(key)))return;
    const reply=result=>{if(process.connected)try{
      process.send({type:"chat-relay-full-desktop",kind:"result",requestId:message.requestId,...result},()=>{});
    }catch{}};
    if(stopping||reauthorizationRequired||desktopOpening){reply({ok:false,error:"full_unavailable"});return;}
    desktopOpening=true;
    void (async()=>{
      const runtime=fullRuntime??await fullStarting;
      if(stopping||reauthorizationRequired||!runtime?.available)throw Object.assign(new Error("full_unavailable"),{code:"full_unavailable"});
      const result=await runtime.openDesktop({accountId:message.accountId});
      reply({ok:true,alreadyOpen:result.alreadyOpen});
    })().catch(error=>reply({ok:false,error:typeof error?.code==="string"&&/^full_[a-z0-9_]+$/.test(error.code)?error.code:"full_desktop_reopen_unavailable"}))
      .finally(()=>{desktopOpening=false;});
  });
  process.once("disconnect",()=>shutdown("runner_disconnected"));
  const desktopAuthorization=fullBootstrap.headless?null:createParentAuthorizationClient();
  if(desktopAuthorization)process.once("exit",()=>desktopAuthorization.close());
  try {
    fullStarting=startSupervisedFull({bootstrap:fullBootstrap,agentId,authorizePrincipal:desktopAuthorization?.authorize,monitorSnapshot,monitorDetails:monitorActivity?(activityId,fileId)=>monitorActivity.detail(activityId,fileId):undefined,requestQuit:()=>{setTimeout(()=>shutdown("local_gui_quit"),250);},workspaceBroker:{git:gitWorktrees,roots:()=>files.getRoots(),files,scheduler,terminalEnabled,legacyBusy,desktop},onState:state=>{
      if(stopping||reauthorizationRequired)return;
      plainError("Full host: "+state.state+" ("+state.reason+"). Core remains connected; unknown effects remain fenced.");
      if(activeSocket?.readyState===WebSocket.OPEN)try{activeSocket.send(JSON.stringify({...agentHello,capabilities:[...agentHello.capabilities,...(fullRuntime?.capabilities??[])]}));}catch{}
    }});
    fullRuntime=await fullStarting;
    fullStarting=null;
    fullBootstrap=null;
    if(!fullRuntime.available&&!stopping)throw new Error("full_unavailable");
    if(monitorEnabled&&process.connected&&fullRuntime.desktopStatus?.state==="running"){
      try{process.send({type:"chat-relay-runner",event:"full-gui-ready"},()=>{});}catch{}
    }
  } catch(error) {
    plainError("Full runtime unavailable: "+(typeof error?.code==="string"?error.code:"full_startup_failed")+". No Core fallback was started.");
    process.exit(FULL_STARTUP_EXIT_CODE);
  }
}
if(!stopping&&!reauthorizationRequired)connect();
