import { DurableObject } from "cloudflare:workers";
import { DashboardHub } from "./dashboard-hub";
import { Audit } from "./audit";
import { Registry } from "./registry";
import { Usage } from "./usage";
import { Learning } from "./learning";
import { AGENT_PROTOCOL_VERSION, agentConnectionGeneration, agentLiveness, appendAgentConnectionEvent, emptyAgentDiagnostics, isAuthoritativeAgentSocket, nextAgentConnectionGeneration, normalizeAgentHealth, normalizeAgentHello, normalizeAgentLifecycle, normalizeAgentText, readAgentAttachment, recordAgentProcessEpoch, revokeAgentSocket, selectLatestAgentSocket, writeAgentAttachment, type AgentConnectionEventType, type AgentDiagnostics, type AgentSocketAttachment } from "./agent-state";
import workerApp from "./worker-app";
import { publishDashboard } from "./do-clients";
import { MAX_BYTES, error, hasPayload } from "./http-utils";
import { monitorAccountId, monitorActivityId, normalizeLearnMonitorMetadata } from "../packages/full-contracts/monitor-metadata.mjs";
import { activityPreview } from "../packages/full-contracts/presentation-redaction.mjs";
import { relayResultHeaders } from "./relay-result";
import type { Env } from "./env";

export { Audit, DashboardHub, Registry, Usage, Learning };
export default workerApp;

type Pending = {
  resolve: (response: Response) => void;
  timeout: ReturnType<typeof setTimeout>;
  startedAt: number;
  maxResponseBytes: number;
};

const TIMEOUT_MS = 30_000;
const AGENT_DIAGNOSTICS_KEY = "agent:diagnostics";
const TEMP_ARTIFACT_DEFAULT_TTL_SECONDS = 300;
const TEMP_ARTIFACT_MAX_TTL_SECONDS = 900;
const MAX_NATIVE_SCREENSHOT_BYTES = 2 * 1024 * 1024;
const MAX_NATIVE_SCREENSHOT_RESPONSE_BYTES = 3 * 1024 * 1024;
const TEMP_ARTIFACT_TABLE = "relay_temp_artifact_v3";
const TEMP_ARTIFACT_SQL_CHUNK_BYTES = 1_850_000;
const TEMP_ARTIFACT_MAX_STORED_BYTES = 16 * 1024 * 1024;
const TEMP_ARTIFACT_MAX_STORED_COUNT = 64;
const LEGACY_TEMP_SWEEP_KEY = "migration:temp-artifact-v3-complete";
const TEMP_ARTIFACT_MIME_TYPES = new Set([
  "text/plain; charset=utf-8",
  "text/markdown; charset=utf-8",
  "application/json",
  "application/octet-stream",
  "image/jpeg",
  "image/png",
]);

function safeArtifactFilename(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 180);
  return normalized || null;
}

const TEXT_ENCODER = new TextEncoder();

function decodeBase64Bytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export class Relay extends DurableObject {
  private agent: WebSocket | null = null;
  private readonly pending = new Map<string, Pending>();
  private readonly relayEnv: Env;
  private diagnosticsWrites: Promise<void> = Promise.resolve();
  private legacyTempSweepComplete = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.relayEnv = env;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ${TEMP_ARTIFACT_TABLE} (
        token TEXT NOT NULL,
        part INTEGER NOT NULL,
        kind TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        data BLOB NOT NULL,
        filename TEXT,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (token, part)
      ) WITHOUT ROWID
    `);
    this.ctx.storage.sql.exec(`
      CREATE INDEX IF NOT EXISTS relay_temp_artifact_v3_expires
      ON ${TEMP_ARTIFACT_TABLE}(expires_at)
    `);
    this.agent = this.recoverAgentSocket();
  }

  private recoverAgentSocket(): WebSocket | null {
    return selectLatestAgentSocket(this.ctx.getWebSockets());
  }

  private resolveAgent(): WebSocket | null {
    const sockets = this.ctx.getWebSockets();
    if (this.agent && sockets.length === 1 && sockets[0] === this.agent) {
      return this.agent;
    }
    if (sockets.length === 0) {
      this.agent = this.agent ? selectLatestAgentSocket([this.agent]) : null;
      return this.agent;
    }
    this.agent = selectLatestAgentSocket(
      this.agent && !sockets.includes(this.agent) ? [this.agent, ...sockets] : sockets,
    );
    return this.agent;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/temp-shot/")) {
      return this.getTempShot(path.slice("/temp-shot/".length));
    }
    if (path.startsWith("/temp-artifact/")) {
      return this.getTempArtifact(path.slice("/temp-artifact/".length));
    }
    switch (path) {
      case "/agent": return this.connectAgent(request);
      case "/status": return this.agentStatus();
      case "/disconnect": return this.disconnectAgent();
      case "/relay": return this.relay(request);
      case "/control": return this.control(request);
      case "/temp-shot": return this.storeTempShot(request);
      case "/temp-artifact": return this.storeTempArtifact(request);
      default: return error(404, "not_found");
    }
  }

  private async control(request: Request): Promise<Response> {
    if (request.method !== "POST") return error(405, "method_not_allowed");
    const body = await request.json<any>().catch(() => null);
    if (body?.control === "learn_activity" && body?.activity && typeof body.activity === "object") {
      const activity = body.activity;
      const tools = new Set(["learn_prepare", "learn_get", "learn_put", "learn_delete", "learn_feedback", "learn_usage_report"]);
      const tool = tools.has(String(activity.tool)) ? String(activity.tool) : "";
      if (!tool || typeof activity.ok !== "boolean") return error(400, "invalid_learn_activity");

      const rawDurationMs = Number(activity.durationMs);
      const durationMs = Number.isFinite(rawDurationMs)
        ? Math.max(0, Math.min(Math.round(rawDurationMs), 10 * 60_000))
        : null;
      const change = activity.change && typeof activity.change === "object" ? activity.change : null;
      let normalizedChange = null;
      if (change) {
        const types = new Set(["created", "updated", "reinforced", "weakened", "removed"]);
        const type = types.has(String(change.type)) ? String(change.type) : "";
        const key = normalizeAgentText(change.key, 160);
        if (type && key) {
          normalizedChange = {
            eventId: normalizeAgentText(change.eventId, 160),
            memoryId: normalizeAgentText(change.memoryId, 160),
            type,
            key,
            kind: normalizeAgentText(change.kind, 40),
            scope: normalizeAgentText(change.scope, 20),
            scopeKey: normalizeAgentText(change.scopeKey, 200) || null,
            ...(tool === "learn_put" && activity.ok && ["created", "updated"].includes(type) ? { summary: activityPreview(change.summary) } : {}),
            confidence: Number.isFinite(Number(change.confidence)) ? Number(change.confidence) : null,
            previousConfidence: Number.isFinite(Number(change.previousConfidence)) ? Number(change.previousConfidence) : null,
            at: normalizeAgentText(change.at, 64) || new Date().toISOString(),
          };
        }
      }

      const agent = this.resolveAgent();
      const accountId = monitorAccountId(activity.accountId);
      if (!agent || !accountId || readAgentAttachment(agent).ownerUserId !== accountId) return Response.json({ ok: true, delivered: false });
      const metadata = normalizeLearnMonitorMetadata(activity.metadata);
      const conversation = monitorActivityId(activity.activityId);
      try {
        agent.send(JSON.stringify({
          control: "learn_activity",
          activity: {
            eventId: normalizeAgentText(activity.eventId, 160) || "learn-call-" + crypto.randomUUID(),
            tool,
            accountId,
            ...(conversation ? {activityId: conversation} : {}),
            ...(metadata ? { metadata } : {}),
            ok: activity.ok,
            durationMs,
            at: normalizeAgentText(activity.at, 64) || new Date().toISOString(),
            scopeSummary: normalizeAgentText(activity.scopeSummary, 80) || null,
            kind: normalizeAgentText(activity.kind, 40) || null,
            feedback: activity.feedback === "positive" || activity.feedback === "negative" ? activity.feedback : null,
            ...(normalizedChange ? { change: normalizedChange } : {}),
          },
        }));
        return Response.json({ ok: true, delivered: true });
      } catch {
        return Response.json({ ok: true, delivered: false });
      }
    }

    if (body?.control !== "learn_activity" || !body?.change || typeof body.change !== "object") {
      return error(400, "invalid_control");
    }
    const change = body.change;
    const types = new Set(["created", "updated", "reinforced", "weakened", "removed"]);
    const type = types.has(String(change.type)) ? String(change.type) : "";
    const memoryId = normalizeAgentText(change.memoryId, 160);
    const key = normalizeAgentText(change.key, 160);
    const summary = normalizeAgentText(change.summary, 320);
    if (!type || !memoryId || !key || !summary) return error(400, "invalid_learn_activity");

    const agent = this.resolveAgent();
    const accountId = monitorAccountId(body.accountId);
    if (!agent || !accountId || readAgentAttachment(agent).ownerUserId !== accountId) return Response.json({ ok: true, delivered: false });
    try {
      agent.send(JSON.stringify({
        control: "learn_activity",
        change: {
          eventId: normalizeAgentText(change.eventId, 160),
          memoryId,
          type,
          key,
          kind: normalizeAgentText(change.kind, 40),
          scope: normalizeAgentText(change.scope, 20),
          scopeKey: normalizeAgentText(change.scopeKey, 200) || null,
          summary,
          confidence: Number.isFinite(Number(change.confidence)) ? Number(change.confidence) : null,
          previousConfidence: Number.isFinite(Number(change.previousConfidence)) ? Number(change.previousConfidence) : null,
          at: normalizeAgentText(change.at, 64) || new Date().toISOString(),
        },
      }));
      return Response.json({ ok: true, delivered: true });
    } catch {
      return Response.json({ ok: true, delivered: false });
    }
  }

  private async readDiagnostics(): Promise<AgentDiagnostics> {
    await this.diagnosticsWrites;
    try {
      return await this.ctx.storage.get<AgentDiagnostics>(AGENT_DIAGNOSTICS_KEY) ?? emptyAgentDiagnostics();
    } catch {
      return emptyAgentDiagnostics();
    }
  }

  private queueDiagnosticsUpdate(update: (current: AgentDiagnostics) => AgentDiagnostics, persisted?: () => void): Promise<void> {
    const write = this.diagnosticsWrites.then(async () => {
      const current = await this.ctx.storage.get<AgentDiagnostics>(AGENT_DIAGNOSTICS_KEY) ?? emptyAgentDiagnostics();
      await this.ctx.storage.put(AGENT_DIAGNOSTICS_KEY, update(current));
      persisted?.();
    });
    const safeWrite = write.catch(() => {});
    this.diagnosticsWrites = safeWrite;
    this.ctx.waitUntil(safeWrite);
    return safeWrite;
  }

  private recordConnectionEvent(type: AgentConnectionEventType, closeCode?: number, inFlightCount?: number): Promise<void> {
    return this.queueDiagnosticsUpdate((current) => appendAgentConnectionEvent(current, { type, closeCode, inFlightCount }));
  }

  private async agentStatus(): Promise<Response> {
    const [diagnostics] = await Promise.all([this.readDiagnostics()]);
    return Response.json({ ...agentLiveness(this.resolveAgent()), diagnostics });
  }

  private nextConnectionGeneration(): number {
    let latest = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const generation = agentConnectionGeneration(socket);
      if (generation !== null) latest = Math.max(latest, generation);
    }
    return nextAgentConnectionGeneration(latest || undefined);
  }

  async alarm(): Promise<void> {
    await this.cleanupTempArtifacts();
  }


  private async storeTempShot(request: Request): Promise<Response> {
    return this.storeTempArtifact(request, "temp-shot:", true);
  }

  private async storeTempArtifact(
    request: Request,
    prefix = "temp-artifact:",
    screenshotOnly = false,
  ): Promise<Response> {
    if (request.method !== "POST") return error(405, "method_not_allowed");
    const body = await request.json<any>().catch(() => null);
    const mimeType = typeof body?.mimeType === "string" ? body.mimeType : "";
    if (typeof body?.data !== "string" ||
        (screenshotOnly ? mimeType !== "image/jpeg" : !TEMP_ARTIFACT_MIME_TYPES.has(mimeType))) {
      return error(400, screenshotOnly ? "invalid_screenshot" : "invalid_artifact");
    }

    let bytes: Uint8Array;
    try { bytes = decodeBase64Bytes(body.data); }
    catch { return error(400, screenshotOnly ? "invalid_screenshot" : "invalid_artifact"); }
    const maxArtifactBytes = screenshotOnly ? MAX_NATIVE_SCREENSHOT_BYTES : MAX_BYTES;
    if (bytes.byteLength <= 0 || bytes.byteLength > maxArtifactBytes) {
      return error(413, screenshotOnly ? "screenshot_too_large" : "artifact_too_large", { maxBytes: maxArtifactBytes });
    }

    // Admission is synchronous with the insert: concurrent requests cannot
    // both reserve the same space. Only artifact creation pays this cost.
    const capacity = () => this.ctx.storage.sql.exec<{count: number; bytes: number}>(
      `SELECT COUNT(DISTINCT token) AS count, COALESCE(SUM(length(data)), 0) AS bytes FROM ${TEMP_ARTIFACT_TABLE}`
    ).toArray()[0];
    let usage = capacity();
    if (usage.count >= TEMP_ARTIFACT_MAX_STORED_COUNT ||
        usage.bytes + bytes.byteLength > TEMP_ARTIFACT_MAX_STORED_BYTES) {
      this.ctx.storage.sql.exec(`DELETE FROM ${TEMP_ARTIFACT_TABLE} WHERE expires_at <= ?`, Date.now());
      usage = capacity();
      if (usage.count >= TEMP_ARTIFACT_MAX_STORED_COUNT ||
          usage.bytes + bytes.byteLength > TEMP_ARTIFACT_MAX_STORED_BYTES) {
        return error(429, "temp_artifact_capacity", {
          maxCount: TEMP_ARTIFACT_MAX_STORED_COUNT, maxBytes: TEMP_ARTIFACT_MAX_STORED_BYTES,
        });
      }
    }

    const requestedTtl = Number(body?.ttlSeconds);
    const ttlSeconds = screenshotOnly
      ? TEMP_ARTIFACT_DEFAULT_TTL_SECONDS
      : Number.isFinite(requestedTtl)
        ? Math.min(Math.max(Math.trunc(requestedTtl), 1), TEMP_ARTIFACT_MAX_TTL_SECONDS)
        : TEMP_ARTIFACT_DEFAULT_TTL_SECONDS;
    const token = crypto.randomUUID().replaceAll("-", "");
    const expiresAt = Date.now() + ttlSeconds * 1000;
    const filename = screenshotOnly ? null : safeArtifactFilename(body?.filename);
    const kind = prefix === "temp-shot:" ? "shot" : "artifact";
    const chunks: ArrayBuffer[] = [];
    for (let offset = 0; offset < bytes.byteLength; offset += TEMP_ARTIFACT_SQL_CHUNK_BYTES) {
      const end = Math.min(bytes.byteLength, offset + TEMP_ARTIFACT_SQL_CHUNK_BYTES);
      chunks.push(bytes.buffer.slice(bytes.byteOffset + offset, bytes.byteOffset + end) as ArrayBuffer);
    }

    // Normal captures/artifacts are one WITHOUT ROWID SQL row. A native JPEG
    // above Cloudflare's 2 MB row ceiling is split into only two rows instead
    // of the old dozens of 48 KiB KV writes.
    const values = chunks.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
    const bindings: Array<string | number | ArrayBuffer | null> = [];
    chunks.forEach((chunk, part) => {
      bindings.push(token, part, kind, mimeType, chunk, filename, expiresAt);
    });
    this.ctx.storage.sql.exec(
      `INSERT INTO ${TEMP_ARTIFACT_TABLE}
       (token, part, kind, mime_type, data, filename, expires_at)
       VALUES ${values}`,
      ...bindings,
    );

    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || currentAlarm > expiresAt) {
      await this.ctx.storage.setAlarm(expiresAt);
    }

    return Response.json({ ok: true, token, expiresAt, ttlSeconds });
  }

  private async getTempShot(token: string): Promise<Response> {
    return this.getTempArtifact(token, "temp-shot:", "invalid_screenshot");
  }

  private async getTempArtifact(
    token: string,
    prefix = "temp-artifact:",
    invalidCode = "invalid_artifact",
  ): Promise<Response> {
    if (!/^[a-f0-9]{32}$/.test(token)) return error(404, "not_found");

    const kind = prefix === "temp-shot:" ? "shot" : "artifact";
    const rows = this.ctx.storage.sql.exec<{
      part: number;
      mime_type: string;
      data: ArrayBuffer;
      filename: string | null;
      expires_at: number;
    }>(
      `SELECT part, mime_type, data, filename, expires_at
       FROM ${TEMP_ARTIFACT_TABLE}
       WHERE token = ? AND kind = ?
       ORDER BY part`,
      token,
      kind,
    ).toArray();
    const row = rows[0];
    if (row) {
      if (Date.now() >= Number(row.expires_at)) {
        this.ctx.storage.sql.exec(`DELETE FROM ${TEMP_ARTIFACT_TABLE} WHERE token = ?`, token);
        return error(410, "expired");
      }
      const parts = rows.map((entry) => new Uint8Array(entry.data as ArrayBuffer));
      const totalBytes = parts.reduce((sum, part) => sum + part.byteLength, 0);
      const bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      const filename = safeArtifactFilename(row.filename);
      return new Response(bytes, {
        headers: {
          "content-type": row.mime_type || "application/octet-stream",
          "cache-control": "private, no-store, max-age=0",
          "content-disposition": filename ? `inline; filename="${filename}"` : "inline",
          "x-content-type-options": "nosniff",
        },
      });
    }

    // Rolling-deploy compatibility for artifacts created by the old KV/chunk path.
    const key = prefix + token;
    const artifact = await this.ctx.storage.get<any>(key);
    if (!artifact) return error(404, "not_found");
    if (artifact.expired === true || typeof artifact.expiresAt !== "number" || Date.now() >= artifact.expiresAt) {
      if (artifact.chunked === true && prefix === "temp-shot:" && Number.isInteger(artifact.chunkCount)) {
        const chunkKeys = Array.from({ length: artifact.chunkCount }, (_, index) => `temp-shot-chunk:${token}:${index}`);
        if (chunkKeys.length) await this.ctx.storage.delete(chunkKeys);
      }
      await this.ctx.storage.delete(key);
      return error(410, "expired");
    }

    let bytes: Uint8Array<ArrayBuffer>;
    try {
      if (artifact.chunked === true && prefix === "temp-shot:" && Number.isInteger(artifact.chunkCount)) {
        const chunkKeys = Array.from({ length: artifact.chunkCount }, (_, index) => `temp-shot-chunk:${token}:${index}`);
        const chunks = await this.ctx.storage.get<Uint8Array>(chunkKeys);
        const ordered = chunkKeys.map((chunkKey) => chunks.get(chunkKey));
        if (ordered.some((chunk) => !(chunk instanceof Uint8Array))) throw new Error("missing_screenshot_chunk");
        const totalBytes = ordered.reduce((sum, chunk) => sum + chunk!.byteLength, 0);
        bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of ordered) {
          bytes.set(chunk!, offset);
          offset += chunk!.byteLength;
        }
      } else {
        bytes = Uint8Array.from(atob(artifact.data), (c) => c.charCodeAt(0));
      }
    } catch {
      await this.ctx.storage.delete(key);
      return error(500, invalidCode);
    }

    const filename = safeArtifactFilename(artifact.filename);
    return new Response(bytes, {
      headers: {
        "content-type": artifact.mimeType || "application/octet-stream",
        "cache-control": "private, no-store, max-age=0",
        "content-disposition": filename ? `inline; filename="${filename}"` : "inline",
        "x-content-type-options": "nosniff",
      },
    });
  }

  private async cleanupTempArtifacts(): Promise<void> {
    const now = Date.now();

    this.ctx.storage.sql.exec(
      `DELETE FROM ${TEMP_ARTIFACT_TABLE} WHERE expires_at <= ?`,
      now,
    );
    let nextExpiry: number | null = null;

    // Finish the legacy migration once, rather than listing empty KV prefixes
    // on every SQL artifact expiration. New code never writes those prefixes.
    if (!this.legacyTempSweepComplete) {
      this.legacyTempSweepComplete = (await this.ctx.storage.get<boolean>(LEGACY_TEMP_SWEEP_KEY)) === true;
    }
    if (!this.legacyTempSweepComplete) {
    const [shots, artifacts] = await Promise.all([
      this.ctx.storage.list<any>({ prefix: "temp-shot:" }),
      this.ctx.storage.list<any>({ prefix: "temp-artifact:" }),
    ]);
    for (const [entries, isShot] of [[shots, true], [artifacts, false]] as const) {
      for (const [key, artifact] of entries) {
        const expiresAt = typeof artifact?.expiresAt === "number" ? artifact.expiresAt : 0;
        if (expiresAt <= now) {
          if (isShot && artifact?.chunked === true && Number.isInteger(artifact.chunkCount)) {
            const token = key.slice("temp-shot:".length);
            const chunkKeys = Array.from({ length: artifact.chunkCount }, (_, index) => `temp-shot-chunk:${token}:${index}`);
            if (chunkKeys.length) await this.ctx.storage.delete(chunkKeys);
          }
          await this.ctx.storage.delete(key);
        } else if (nextExpiry === null || expiresAt < nextExpiry) {
          nextExpiry = expiresAt;
        }
      }
    }

    // A later alarm is still needed while any legacy artifact remains.
    const liveLegacy = [...shots.values(), ...artifacts.values()].some(artifact =>
      typeof artifact?.expiresAt === "number" && artifact.expiresAt > now);
    if (!liveLegacy) {
      await this.ctx.storage.put(LEGACY_TEMP_SWEEP_KEY, true);
      this.legacyTempSweepComplete = true;
    }
    }

    // Re-read SQL expiry after the awaited legacy sweep, which may overlap a new export.
    const sqlNext = this.ctx.storage.sql.exec<{ expires_at: number | null }>(
      `SELECT MIN(expires_at) AS expires_at FROM ${TEMP_ARTIFACT_TABLE}`,
    ).toArray()[0]?.expires_at;
    if (sqlNext !== null && sqlNext !== undefined) nextExpiry = nextExpiry === null ? Number(sqlNext) : Math.min(nextExpiry, Number(sqlNext));
    if (nextExpiry === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(nextExpiry);
  }

  private async connectAgent(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return error(426, "websocket_required");
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const connectionGeneration = this.nextConnectionGeneration();

    const existingAgent = this.resolveAgent();
    const existingGeneration = agentConnectionGeneration(existingAgent);
    if (existingGeneration !== null && existingGeneration >= connectionGeneration) {
      try { server.close(1000, "superseded"); } catch {}
      return error(409, "connection_superseded");
    }

    this.ctx.acceptWebSocket(server);
    const connectedAt = Date.now();
    const ownerUserId = monitorAccountId(request.headers.get("x-relay-agent-owner"));
    writeAgentAttachment(server, { connectionGeneration, connectedAt, lastSeenAt: connectedAt, heartbeatEnabled: false, ...(ownerUserId ? {ownerUserId} : {}) });
    this.agent = server;
    if (existingAgent) {
      try { existingAgent.close(1000, "replaced"); } catch {}
      this.failPending(503, "agent_disconnected");
      this.recordConnectionEvent("replaced", 1000);
    }
    this.recordConnectionEvent("accepted");
    this.ctx.waitUntil(publishDashboard(this.relayEnv, ["overview", "users", "agents"]));
    return new Response(null, { status: 101, webSocket: client });
  }

  private async disconnectAgent(): Promise<Response> {
    const resolvedAgent = this.resolveAgent();
    const sockets = [...new Set([
      ...(resolvedAgent ? [resolvedAgent] : []),
      ...this.ctx.getWebSockets(),
    ])];
    this.agent = null;
    for (const socket of sockets) revokeAgentSocket(socket);
    this.failPending(503, "agent_disconnected");
    if (sockets.length > 0) this.recordConnectionEvent("revoked", 4001);
    this.ctx.waitUntil(publishDashboard(this.relayEnv, ["overview", "users", "agents"]));
    return Response.json({ ok: true, disconnected: sockets.length });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    this.handleMessage(socket, message);
  }

  webSocketClose(socket: WebSocket, code: number): void {
    this.disconnect(socket, "closed", code);
  }

  webSocketError(socket: WebSocket): void {
    this.disconnect(socket, "error");
  }

  private handleMessage(socket: WebSocket, data: string | ArrayBuffer): void {
    if (!isAuthoritativeAgentSocket(socket, this.resolveAgent()) || typeof data !== "string") return;

    // Bound parsing by the largest negotiated response, not the order of JSON keys.
    // The request-specific limit is enforced using the parsed top-level ID.
    if (data.length > MAX_NATIVE_SCREENSHOT_RESPONSE_BYTES) {
      this.failPending(502, "agent_response_too_large");
      try { socket.close(1009, "response_too_large"); } catch {}
      return;
    }
    const responseBytes = data.length * 3 <= MAX_BYTES ? data.length : TEXT_ENCODER.encode(data).byteLength;
    if (responseBytes > MAX_NATIVE_SCREENSHOT_RESPONSE_BYTES) {
      this.failPending(502, "agent_response_too_large");
      try { socket.close(1009, "response_too_large"); } catch {}
      return;
    }
    let message: unknown;
    try { message = JSON.parse(data); } catch { return; }
    const id = typeof message === "object" && message !== null ? (message as any).requestId : null;
    const matched = typeof id === "string" ? this.pending.get(id) : undefined;
    if (responseBytes > (matched?.maxResponseBytes ?? MAX_BYTES)) {
      if (!matched) return;
      clearTimeout(matched.timeout);
      this.pending.delete(id);
      matched.resolve(error(502, "agent_response_too_large", {maxBytes: matched.maxResponseBytes, executionStatus: "unknown", retrySafe: false}));
      return;
    }
    const control = typeof message === "object" && message !== null
      ? String((message as any).control ?? "")
      : "";
    if (control === "agent_hello") {
      const hello = normalizeAgentHello(message);
      if (hello.protocolVersion !== AGENT_PROTOCOL_VERSION) {
        try {
          socket.send(JSON.stringify({
            control: "protocol_incompatible",
            expectedProtocolVersion: AGENT_PROTOCOL_VERSION,
            receivedProtocolVersion: hello.protocolVersion,
          }));
        } catch {}
        this.agent = null;
        this.failPending(503, "agent_incompatible");
        this.ctx.waitUntil(publishDashboard(this.relayEnv, ["overview", "users", "agents"]));
        try { socket.close(4002, "protocol_incompatible"); } catch {}
        return;
      }
      writeAgentAttachment(socket, {
        lastSeenAt: Date.now(),
        protocolVersion: hello.protocolVersion,
        ...(hello.agentVersion ? { agentVersion: hello.agentVersion } : {}),
        ...(hello.platform ? { platform: hello.platform } : {}),
        ...(hello.arch ? { arch: hello.arch } : {}),
        capabilities: hello.capabilities,
      });
      return;
    }
    if (control === "agent_heartbeat") {
      const health = normalizeAgentHealth((message as any).health);
      const previous = readAgentAttachment(socket);
      const epochSignature = (processId: unknown, value: any) => JSON.stringify([
        Number(processId), value?.processStartedAt, value?.reconnectCount, value?.lastDisconnectedAt,
        value?.lastCloseCode, value?.lastDisconnectReason, value?.lastSocketError, value?.lastConnectionDurationMs,
      ]);
      const signature = epochSignature((message as any).processId, health);
      const changed = previous.persistedEpochSignature !== signature;
      writeAgentAttachment(socket, {
        lastSeenAt: Date.now(),
        heartbeatEnabled: true,
        heartbeatMs: Number((message as any).heartbeatMs),
        processId: Number((message as any).processId),
        lifecycle: normalizeAgentLifecycle((message as any).lifecycle),
        health,
      });
      if (changed) this.queueDiagnosticsUpdate((current) => recordAgentProcessEpoch(current, {
        processId: (message as any).processId,
        health,
      }), () => writeAgentAttachment(socket, { persistedEpochSignature: signature }));
      try {
        socket.send(JSON.stringify({
          control: "agent_heartbeat_ack",
          at: Date.now(),
          connectionGeneration: agentConnectionGeneration(socket),
        }));
      } catch {}
      return;
    }
    const attachment = readAgentAttachment(socket);
    if (attachment.heartbeatEnabled === true) {
      const now = Date.now();
      if (!attachment.lastSeenAt || now - attachment.lastSeenAt >= 5_000) {
        writeAgentAttachment(socket, { lastSeenAt: now });
      }
    }
    if (!hasPayload(message) || typeof (message as { requestId?: unknown }).requestId !== "string") return;

    const requestId = id as string;
    const pending = this.pending.get(requestId);
    if (!pending) return;

    clearTimeout(pending.timeout);
    this.pending.delete(requestId);
    const agentMeta = (message as any).meta && typeof (message as any).meta === "object" ? (message as any).meta : {};
    const relayRoundTripMs = Math.max(0, Date.now() - pending.startedAt);
    const agentQueueWaitMs = Math.max(0, Number(agentMeta.agentQueueWaitMs) || 0);
    const agentHandlerMs = Math.max(0, Number(agentMeta.agentHandlerMs) || 0);
    const transportMs = Math.max(0, relayRoundTripMs - agentQueueWaitMs - agentHandlerMs);
    const responseBody = {
      requestId,
      payload: message.payload,
      meta: {
        relayRoundTripMs,
        transportMs,
        agentQueueWaitMs,
        agentHandlerMs,
        lane: normalizeAgentText(agentMeta.lane, 32),
      },
    };
    pending.resolve(new Response(JSON.stringify(responseBody), {
      headers: relayResultHeaders(message.payload, {
        relayRoundTripMs,
        transportMs,
        agentQueueWaitMs,
        agentHandlerMs,
      }),
    }));
  }

  private disconnect(socket: WebSocket, type: "closed" | "error" = "closed", closeCode?: number): void {
    if (!isAuthoritativeAgentSocket(socket, this.resolveAgent())) return;
    const inFlightCount = this.pending.size;
    this.agent = null;
    this.failPending(503, "agent_disconnected");
    this.recordConnectionEvent(type, closeCode, inFlightCount);
    this.ctx.waitUntil(publishDashboard(this.relayEnv, ["overview", "users", "agents"]));
  }

  private failPending(status: number, code: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.resolve(error(status, code, { executionStatus: "unknown", retrySafe: false }));
    }
    this.pending.clear();
  }

  private async relay(request: Request): Promise<Response> {
    const body: unknown = await request.json().catch(() => null);
    if (!hasPayload(body)) return error(400, "payload_required");
    const currentAgent = this.resolveAgent();
    if (!currentAgent) return error(503, "agent_offline");
    const liveness = agentLiveness(currentAgent);
    if (liveness.stale) {
      const staleAgent = currentAgent;
      this.agent = null;
      try { staleAgent.close(4000, "heartbeat_timeout"); } catch {}
      this.failPending(503, "agent_stale");
      this.recordConnectionEvent("stale", 4000);
      this.ctx.waitUntil(publishDashboard(this.relayEnv, ["overview", "users", "agents"]));
      return error(503, "agent_stale", { lastSeenAt: liveness.lastSeenAt, heartbeatTtlMs: liveness.heartbeatTtlMs });
    }

    const requestId = crypto.randomUUID();
    const agent = currentAgent;

    return new Promise<Response>((resolve) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(error(504, "agent_timeout", { executionStatus: "unknown", retrySafe: false }));
      }, TIMEOUT_MS);

      const payload = (body as any).payload;
      const isNativeScreenshot = payload?.action === "desktop.screenshot" && payload?.native === true;
      this.pending.set(requestId, {
        resolve,
        timeout,
        startedAt: Date.now(),
        maxResponseBytes: isNativeScreenshot ? MAX_NATIVE_SCREENSHOT_RESPONSE_BYTES : MAX_BYTES,
      });
      try {
        // This value is set by the authenticated Worker, never a public caller.
        const owner = monitorAccountId((body as any).monitorAccountId);
        agent.send(JSON.stringify({ requestId, payload: body.payload, ...(owner ? {monitorAccountId:owner} : {}) }));
      } catch {
        this.disconnect(agent);
      }
    });
  }
}
