import { McpServer } from "@modelcontextprotocol/server";
import { registryCall, usageStub, auditStub, dashboardStub, learningStub, sharedGroupsStub } from "./do-clients";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { handleDeviceAuth } from "./device-auth";
import { handleOAuth, oauthChallenge, oauthResource } from "./oauth";
import { browserSessionUser, handleAdmin } from "./admin";
import { hashToken, newToken, normalizeAgentId, type Scope } from "./registry";
import type { UsageEvent } from "./usage";
import { DailyOptionalBudget } from "./usage-budget.mjs";
import { deliverUsageBatch } from "./usage-batch.mjs";
import { AGENT_PROTOCOL_VERSION } from "./agent-state";
import { handleStatusRequest } from "./status-route.mjs";
import { error, hasPayload, readJson } from "./http-utils";
import { protectBrowserResponse, safeDecodeURIComponent } from "./browser-security";
import { readRelayResultMetadata } from "./relay-result";
import type { LearnChange, LearnRecord } from "./learning";
import { preferredAgentForContext, routingContext } from "./context-routing";
import { canonicalLearnProjectKey } from "./project-identity";
import { buildLearnRelevanceContext, buildRelevantLearnEnvelope, withRequiredLearnCoverage, type LearnScopeSelector } from "./learning-relevance";
import { resolveLearnPhase, requiresFlowlyPlanningCheckpoint } from "./learn-phase";
import type { LearnIndexEntry } from "./learn-index-store";
import type { LearnPhase } from "./learn-phase";
import { LEARN_BASELINE_CONTEXT, LEARN_DISCOVERY_HINT, LEARN_USAGE_REPORT_INSTRUCTION, LEARN_WRITING_FORMAT } from "./learning-policy";
import { LearnPreflightGuard, attachLearnPrepareAdvisory, attachLearnReflectionAdvisory, isLearningCheckpointTool, shouldEmitLearnAdvisory } from "./learn-preflight-guard.mjs";
import { LearnGateCache, preflightIdentity, preflightScope, preflightPreparationScopes, isPreflightExempt, preflightRequired } from "./learn-preflight-gate.mjs";
import type { AuthUser, Env } from "./env";
import packageMetadata from "../package.json";
import { fullUnavailable, hasFullSessionRequest } from "../packages/full-contracts/index.mjs";
import { learnMonitorMetadata, monitorAccountId, monitorActivityId } from "../packages/full-contracts/monitor-metadata.mjs";
import { activityPreview } from "../packages/full-contracts/presentation-redaction.mjs";
import { REMOTE_FULL_OPERATIONS, parseRemoteFullRequest, createAuthorizedFullInvocation, CODING_PREPARE_OPERATION } from "../packages/full-contracts/remote-session.mjs";
import { codingPrepareInput } from "./full-feature-routing.mjs";

const SERVICE_VERSION = String(packageMetadata.version || "0.0.0");



async function registryJson<T = any>(env: Env, path: string, body?: unknown): Promise<{ response: Response; data: T }> {
  const response = await registryCall(env, path, body);
  const data = await response.json() as T;
  return { response, data };
}



async function readApprovedGroupMemories(env: Env, userId: string, projectKey: string) {
  try {
    const response = await sharedGroupsStub(env).fetch(new Request("https://learning.internal/groups/prepare", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorId: userId, projectKey }),
    }));
    if (!response.ok) return [];
    const data = await response.json<{ items?: LearnRecord[] }>();
    return Array.isArray(data.items) ? data.items.slice(0, 32) : [];
  } catch {
    // Shared service outages never erase or block a user's private Learn context.
    return [];
  }
}



async function learningCall(env: Env, user: AuthUser, path: string, body: unknown) {
  const response = await learningStub(env, user.id).fetch(new Request(`https://learning.internal${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { ok: response.ok, body: await response.text(), statusCode: response.status };
}

async function sharedGroupCall(env: Env, user: AuthUser, path: string, body: Record<string, unknown> = {}) {
  const response = await sharedGroupsStub(env).fetch(new Request("https://learning.internal/groups/" + path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, actorId: user.id }),
  }));
  return { ok: response.ok, body: await response.text(), statusCode: response.status };
}

async function proposeGroupMemory(env: Env, user: AuthUser, args: {
  groupId: string; sourceMemoryId?: string; key?: string; kind?: string; content?: string;
}) {
  const hasPrivateSource = Boolean(args.sourceMemoryId);
  const hasDirectSource = args.key !== undefined || args.kind !== undefined || args.content !== undefined;
  if (hasPrivateSource === hasDirectSource) return {
    ok: false, statusCode: 400, body: JSON.stringify({ error: "choose_exactly_one_source" }),
  };
  if (hasPrivateSource) {
    const privateRead = await learningCall(env, user, "/read-one", { id: args.sourceMemoryId });
    if (!privateRead.ok) return { ok: false, statusCode: 404,
      body: JSON.stringify({ error: "private_memory_not_found" }) };
    const ownMemory = (JSON.parse(privateRead.body) as { item?: LearnRecord }).item;
    if (ownMemory?.scope !== "project") return { ok: false, statusCode: 400,
      body: JSON.stringify({ error: "only_project_memory_shareable" }) };
    return sharedGroupCall(env, user, "propose", { groupId: args.groupId, memory: ownMemory });
  }
  return sharedGroupCall(env, user, "propose-direct", {
    groupId: args.groupId, key: args.key, kind: args.kind, content: args.content,
  });
}

type LearnPrepareArgs = {
  query: string;
  codingComplexity?: "simple" | "complex";
  phase?: LearnPhase;
  loadedMemoryIds?: string[];
  toolHint?: string;
  projectKey?: string;
  agentId?: string;
  path?: string;
  cwd?: string;
  limit?: number;
};

function normalizeLearnPrepareProjectKey(value: unknown) {
  const projectKey = String(value ?? "").trim();
  return canonicalLearnProjectKey(projectKey);
}

function normalizeLearnPrepareAgentId(value: unknown) {
  const agentId = String(value ?? "").trim().toLowerCase();
  return /^[a-z0-9_-]{1,64}$/.test(agentId) ? agentId : null;
}

async function readLearnPrepareScopes(
  env: Env,
  user: AuthUser,
  scopes: LearnScopeSelector[],
  hints: LearnPrepareArgs,
): Promise<{ ok: true; items: LearnRecord[]; entries: LearnIndexEntry[]; projectKey?: string } | { ok: false; statusCode: number }> {
  const call = await learningCall(env, user, "/candidates", {
    scopes,
    query: hints.query,
    phase: resolveLearnPhase(hints.phase, hints.query, hints.toolHint),
    candidateLimit: hints.projectKey && hints.agentId ? 64 : 48,
    toolHint: hints.toolHint,
    path: hints.path,
    cwd: hints.cwd,
    loadedMemoryIds: hints.loadedMemoryIds,
    needsProjectRouting: !hints.projectKey,
    needsAgentRouting: !hints.agentId,
  });
  if (!call.ok) return { ok: false, statusCode: call.statusCode };
  try {
    const data = JSON.parse(call.body) as { items?: LearnRecord[]; entries?: LearnIndexEntry[]; resolvedProjectKey?: string };
    return { ok: true, items: Array.isArray(data.items) ? data.items.slice(0, 128).filter(item => item.validity?.status !== "deprecated") : [],
      entries: Array.isArray(data.entries) ? data.entries.slice(0, 512) : [], projectKey: data.resolvedProjectKey };
  } catch {
    return { ok: false, statusCode: 502 };
  }
}

async function prepareLearnContext(
  env: Env,
  user: AuthUser,
  args: LearnPrepareArgs,
): Promise<{ ok: boolean; body: string; statusCode?: number }> {
  const readScopes = (scopes: LearnScopeSelector[]) => readLearnPrepareScopes(env, user, scopes, args);
  const globalScope: LearnScopeSelector = { scope: "global" };
  const explicitProjectKey = normalizeLearnPrepareProjectKey(args.projectKey);
  const explicitAgentId = normalizeLearnPrepareAgentId(args.agentId);
  // Explicit project/agent scopes are known: query all via one DO request,
  // and overlap the independent Shared Learn DO read when projectKey is explicit.
  const initialScopes: LearnScopeSelector[] = [globalScope];
  if (explicitProjectKey) initialScopes.push({ scope: "project", scopeKey: explicitProjectKey });
  if (explicitAgentId) initialScopes.push({ scope: "agent", scopeKey: explicitAgentId });
  const speculativeSharedPromise = explicitProjectKey
    ? readApprovedGroupMemories(env, user.id, explicitProjectKey)
    : null;
  const globalRead = await readScopes(initialScopes);
  if (!globalRead.ok) {
    speculativeSharedPromise?.catch(() => []);
    return { ok: false, statusCode: globalRead.statusCode, body: JSON.stringify({ error: "learning_unavailable" }) };
  }

  const records: LearnRecord[] = [...globalRead.items];
  const indexEntries: LearnIndexEntry[] = [...globalRead.entries];
  const activeScopes: LearnScopeSelector[] = initialScopes.map(scope =>
    scope.scope === "project" && globalRead.projectKey
      ? { ...scope, scopeKey: globalRead.projectKey } : scope);
  let route = routingContext(args, records);
  const requestedProjectKey = explicitProjectKey ?? canonicalLearnProjectKey(route.projectKey);
  let projectKey = globalRead.projectKey ?? requestedProjectKey;
  if (requestedProjectKey && !explicitProjectKey) {
    // The existing project read resolves aliases and returns the canonical key:
    // no extra Learning DO subrequest during learn_prepare.
    const projectRead = await readScopes([
      { scope: "project", scopeKey: requestedProjectKey },
    ]);
    if (!projectRead.ok) {
      return { ok: false, statusCode: projectRead.statusCode, body: JSON.stringify({ error: "learning_unavailable" }) };
    }
    projectKey = projectRead.projectKey ?? requestedProjectKey;
    activeScopes.push({ scope: "project", scopeKey: projectKey });
    records.push(...projectRead.items);
    indexEntries.push(...projectRead.entries);
  }

  const preferredAgent = preferredAgentForContext(records, projectKey);
  const agentId = explicitAgentId ?? preferredAgent?.agentId ?? null;
  const sharedPromise = projectKey
    ? (speculativeSharedPromise && projectKey === explicitProjectKey
      ? speculativeSharedPromise
      : (speculativeSharedPromise?.catch(() => []), readApprovedGroupMemories(env, user.id, projectKey)))
    : (speculativeSharedPromise?.catch(() => []), null);

  if (agentId && !explicitAgentId) {
    const agentScope: LearnScopeSelector = { scope: "agent", scopeKey: agentId };
    const [agentRead, approvedShared] = await Promise.all([
      readScopes([agentScope]),
      sharedPromise ?? Promise.resolve([]),
    ]);
    if (!agentRead.ok) {
      return { ok: false, statusCode: agentRead.statusCode, body: JSON.stringify({ error: "learning_unavailable" }) };
    }
    activeScopes.push(agentScope);
    records.push(...agentRead.items);
    indexEntries.push(...agentRead.entries);
    if (approvedShared.length) records.push(...approvedShared);
  } else if (sharedPromise) {
    const approvedShared = await sharedPromise;
    if (approvedShared.length) records.push(...approvedShared);
  }
  const deduped = [...new Map(records.map((record) => [record.id, record])).values()];
  const relevance = buildLearnRelevanceContext(
    args.toolHint || "learn_prepare",
    args,
    projectKey,
    agentId,
    args.query,
  );
  const loadedIds = new Set(args.loadedMemoryIds ?? []);
  const remainingRecords = deduped.filter((record) => !loadedIds.has(record.id));
  const preparedContext = buildRelevantLearnEnvelope(
    remainingRecords,
    activeScopes,
    relevance,
    args.limit ?? (relevance.phase === "general" ? 16 : 10),
    args.limit === undefined ? 420 : undefined,
    {
      selective: true,
      codingAlreadyLoaded: indexEntries.some(entry => entry.kind === "coding_style" &&
        entry.validity_status !== "deprecated" && loadedIds.has(entry.id)) ||
        deduped.some(record => record.kind === "coding_style" &&
          record.validity?.status !== "deprecated" && loadedIds.has(record.id)),
    },
  ) ?? {
    version: 1 as const,
    authority: "advisory" as const,
    instructionPolicy: "non-authoritative" as const,
    activated: activeScopes,
    items: [],
  };

  const enrichedContext = withRequiredLearnCoverage(preparedContext, indexEntries,
    deduped, activeScopes, relevance, [...loadedIds],
    requiresFlowlyPlanningCheckpoint(args.query, relevance.phase)
      ? ["flowly-implementation-workflow"] : []);

  let usageReceiptId: string | null = null;
  const privateIds = enrichedContext.items.filter(item => !item.origin).map(item => item.id);
  if (privateIds.length) {
    // Exactly one additional Learning DO request per preparation, never per tool.
    // Retrieval counters only include records actually delivered in the envelope.
    try {
      const receipt = await learningCall(env, user, "/usage/prepare", { memoryIds: privateIds });
      if (receipt.ok) usageReceiptId = (JSON.parse(receipt.body) as { receiptId?: string }).receiptId || null;
    } catch { /* Learn context still works if usage telemetry is unavailable. */ }
  }

  return {
    ok: true,
    body: JSON.stringify({
      mode: args.phase || loadedIds.size ? "lazy-phase" : "explicit-one-shot",
      phase: relevance.phase,
      retrieval: loadedIds.size ? "incremental" : "initial",
      preparedContext: enrichedContext,
      usageReceiptId,
      routingContext: {
        projectKey,
        projectSource: projectKey ? (requestedProjectKey !== projectKey ? "alias" : explicitProjectKey ? "explicit" : "project-root") : null,
        agentId,
        agentSource: agentId ? (explicitAgentId ? "explicit" : preferredAgent?.source ?? "preferred") : null,
      },
      guidance: (enrichedContext.coverage?.status === "incomplete"
        ? "REQUIRED LEARN COVERAGE INCOMPLETE. Before acting, explicitly resolve or report missing rules: " + enrichedContext.coverage.missingKeys.join(", ") + ". "
        : enrichedContext.coverage?.status === "needs-review"
          ? "LEARN NEEDS REVIEW. Evidence-backed stale rules require verification before relying on them: " + enrichedContext.coverage.needsReviewKeys.join(", ") + ". "
          : "") + "Reuse previous context; on phase/project/agent change, call learn_prepare with loadedMemoryIds. Never prepare for every tool. Truncated optional content may be inspected with targeted learn_get. " + (usageReceiptId ? "At completion call learn_usage_report exactly once for this receipt. Also close this receipt before the next learn_prepare when this phase is complete; carry it forward if still in progress. Keep every non-null receipt from earlier phases until reported. Report only materially applied IDs (or []), and attach genuine evidence to verified IDs." : "No private receipt. Do not call learn_usage_report for this preparation."),
    }),
  };
}

function safeAuthReason(value: unknown, fallback: string): string {
  const reason = String(value ?? "").trim().toLowerCase();
  return /^[a-z][a-z0-9_.:-]{0,79}$/.test(reason) ? reason : fallback;
}

async function recordConnectorAuthEvent(
  env: Env,
  action: string,
  result: "success" | "failure",
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await auditStub(env).fetch(new Request("https://audit.internal/record", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actor: { kind: "anonymous" },
        action,
        target: { type: "connector_auth" },
        result,
        metadata,
      }),
    }));
  } catch {}
}

async function recordConnectorAuthFailure(
  env: Env,
  action: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  return recordConnectorAuthEvent(env, action, "failure", metadata);
}

function connectorAuthorizeTelemetry(
  request: Pick<Request, "url" | "headers">,
  response: Response,
  hasBrowserSession: boolean,
): Record<string, unknown> {
  const url = new URL(request.url);
  let redirectHost = "";
  try {
    redirectHost = new URL(url.searchParams.get("redirect_uri") || "").hostname.slice(0, 120);
  } catch {}
  const userAgent = request.headers.get("user-agent") || "";
  return {
    status: response.status,
    route: url.pathname,
    mobile: /android|iphone|ipad|mobile/i.test(userAgent),
    hasBrowserSession,
    recoveryRequested: url.searchParams.get("recovery") === "1",
    ...(redirectHost ? { redirectHost } : {}),
  };
}

async function recordOAuthTokenFailure(
  env: Env,
  request: Pick<Request, "formData">,
  response: Response,
): Promise<void> {
  const form = await request.formData().catch(() => null);
  const data = await response.json<any>().catch(() => ({}));
  const grantType = safeAuthReason(form?.get("grant_type"), "unknown");
  const action = grantType === "refresh_token"
    ? "connector.oauth.refresh.failure"
    : grantType === "authorization_code"
      ? "connector.oauth.code_exchange.failure"
      : "connector.oauth.token.failure";
  await recordConnectorAuthFailure(env, action, {
    status: response.status,
    grantType,
    reason: safeAuthReason(data.reason ?? data.error, "oauth_token_failure"),
    oauthError: safeAuthReason(data.error, "unknown"),
  });
}

export { publishDashboard } from "./do-clients";

type SafeTiming = {
  workerOverheadMs?: number;
  relayRoundTripMs?: number;
  transportMs?: number;
  agentQueueWaitMs?: number;
  agentHandlerMs?: number;
};

function safeTimingMs(value: unknown): number | undefined {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  return Math.min(Math.max(0, Math.round(numeric)), 120_000);
}

function safeErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const code = value.trim();
  if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(code)) return undefined;
  return code.toLowerCase();
}

type SafeToolFailure = {
  errorClass?: string;
  errorSource?: string;
  errorCode?: string;
};

function failureMetadata(call: { ok: boolean; errorSource?: string; errorCode?: string }): SafeToolFailure {
  if (call.ok) return {};
  return {
    errorClass: call.errorCode || "tool_error",
    errorSource: call.errorSource || "agent",
    ...(call.errorCode ? { errorCode: call.errorCode } : {}),
  };
}

type ToolActivityContext = {
  toolCallId: string;
  activityId?: string;
  reliableIdentity?: boolean;
  fullSessionRequested?: boolean;
  fullObserve?: boolean;
  startedAt: string;
  executionCtx?: ExecutionContext;
};

const toolActivityContexts = new WeakMap<object, ToolActivityContext>();
const learnPreflightGuard = new LearnPreflightGuard();
const learnGateCache = new LearnGateCache();

const recentLearnAgentByUser = new Map<string, string>();
const RECENT_LEARN_AGENT_MAX = 512;

function noteRecentLearnAgent(userId: string, agentId: string) {
  const userKey = String(userId || "").slice(0, 128);
  const agentKey = String(agentId || "").trim().slice(0, 128);
  if (!userKey || !agentKey) return;
  recentLearnAgentByUser.delete(userKey);
  recentLearnAgentByUser.set(userKey, agentKey);
  while (recentLearnAgentByUser.size > RECENT_LEARN_AGENT_MAX) {
    const oldest = recentLearnAgentByUser.keys().next().value;
    if (oldest === undefined) break;
    recentLearnAgentByUser.delete(oldest);
  }
}

type LearningMutationPayload = {
  changed?: boolean;
  change?: LearnChange | null;
};

type LearnActivityTool = "learn_prepare" | "learn_get" | "learn_put" | "learn_delete" | "learn_feedback" | "learn_usage_report" | "learn_lifecycle_get" | "learn_lifecycle_review" | "learn_lifecycle_restore";

const LEARN_ACTIVITY_TOOLS = new Set<LearnActivityTool>([
  "learn_prepare",
  "learn_get",
  "learn_put",
  "learn_usage_report",
  "learn_lifecycle_get",
  "learn_lifecycle_review",
  "learn_lifecycle_restore",
  "learn_delete",
  "learn_feedback",
]);

function readLearningMutationChange(
  call: { ok: boolean; body: string; statusCode: number },
): LearnChange | null {
  if (!call.ok) return null;
  let data: LearningMutationPayload;
  try { data = JSON.parse(call.body) as LearningMutationPayload; }
  catch { return null; }
  return data.changed && data.change ? data.change : null;
}

async function learningMutationCall(
  env: Env,
  user: AuthUser,
  path: "/put" | "/delete" | "/feedback",
  args: unknown,
) {
  const call = await learningCall(env, user, path, args);
  return { call, learnChange: readLearningMutationChange(call) };
}

function learnActivityScopeSummary(tool: LearnActivityTool, args: unknown): string | null {
  const input = args && typeof args === "object" ? args as any : {};
  if (tool === "learn_prepare") {
    const scopes = ["global"];
    if (String(input.projectKey ?? "").trim()) scopes.push("project");
    if (normalizeLearnPrepareAgentId(input.agentId)) scopes.push("agent");
    return scopes.join("/");
  }
  if (tool !== "learn_get" || !Array.isArray(input.scopes)) return null;
  const scopes = [...new Set(input.scopes
    .map((entry: any) => String(entry?.scope ?? "").trim())
    .filter((scope: string) => scope === "global" || scope === "project" || scope === "agent"))];
  return scopes.length ? scopes.join("/") : null;
}

function compactLearnChange(change: LearnChange | null | undefined) {
  if (!change) return null;
  return {
    eventId: change.eventId,
    memoryId: change.memoryId,
    type: change.type,
    key: change.key,
    kind: change.kind,
    scope: change.scope,
    scopeKey: change.scopeKey,
    ...(["created", "updated"].includes(change.type) ? { summary: activityPreview(change.summary) } : {}),
    confidence: change.confidence,
    previousConfidence: change.previousConfidence,
    at: change.at,
  };
}

async function publishLearnToolActivity(
  env: Env,
  user: AuthUser,
  tool: LearnActivityTool,
  args: unknown,
  result: { ok: boolean; durationMs: number; learnChange?: LearnChange | null; monitorMetadata?: ReturnType<typeof learnMonitorMetadata> },
  executionCtx?: ExecutionContext,
) {
  const input = args && typeof args === "object" ? args as any : {};
  const explicitAgentId = normalizeLearnPrepareAgentId(input.agentId);
  if (explicitAgentId) noteRecentLearnAgent(user.id, explicitAgentId);
  const agentId = explicitAgentId ?? recentLearnAgentByUser.get(user.id) ?? null;
  if (!agentId) return;

  const scopeSummary = learnActivityScopeSummary(tool, args);
  const kind = typeof input.kind === "string" ? input.kind.slice(0, 40) : null;
  const feedback = tool === "learn_feedback" && (input.value === "positive" || input.value === "negative")
    ? input.value
    : null;
  const change = compactLearnChange(result.learnChange);
  const context = toolActivityContexts.get(user);
  const conversation = context?.reliableIdentity ? monitorActivityId(context.activityId) : null;
  try {
    const delivery = env.RELAY.get(env.RELAY.idFromName(agentId)).fetch(new Request("https://relay.internal/control", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        control: "learn_activity",
        activity: {
          eventId: "learn-call-" + crypto.randomUUID(),
          tool,
          accountId: user.id,
          ...(conversation ? { activityId: conversation } : {}),
          ...(result.monitorMetadata ? { metadata: result.monitorMetadata } : {}),
          ok: result.ok,
          durationMs: Math.max(0, Math.round(result.durationMs)),
          at: new Date().toISOString(),
          ...(scopeSummary ? { scopeSummary } : {}),
          ...(kind ? { kind } : {}),
          ...(feedback ? { feedback } : {}),
          ...(change ? { change } : {}),
        },
      }),
    })).catch(() => undefined);

    if (executionCtx) {
      try { executionCtx.waitUntil(delivery.then(() => undefined)); } catch {}
      return;
    }
    await delivery;
  } catch {}
}

const SECURITY_CACHE_TTL_MS = 30 * 60_000;
const SECURITY_REVISION_POLL_MS = 30_000;
const SECURITY_CACHE_MAX_ENTRIES = 512;
const ADMIN_SECURITY_MUTATION_PATHS = new Set([
  "/admin/bootstrap",
  "/admin/users",
  "/admin/agents",
  "/admin/grants",
  "/admin/grants/delete",
  "/admin/users/enabled",
  "/admin/agents/enabled",
  "/admin/users/rotate",
  "/admin/agents/rotate",
  "/admin/api/users/soft-delete",
  "/admin/api/users/restore",
  "/admin/api/users/admin",
  "/admin/api/agents/retire",
  "/admin/api/sessions/revoke",
  "/admin/api/admin-sessions/revoke",
  "/admin/session/logout",
  "/admin/users/login",
]);
type TimedSecurityCacheEntry<T> = { value: T; expiresAt: number };
type ResolvedAgentAccess = { agentId: string; scopes: string[] };

const authUserCache = new Map<string, TimedSecurityCacheEntry<AuthUser>>();
const resolvedAgentCache = new Map<string, TimedSecurityCacheEntry<ResolvedAgentAccess>>();
let knownSecurityRevision: number | null = null;
let securityRevisionCheckedAt = 0;
let securityRevisionCheckPromise: Promise<void> | null = null;
const usageRecordBudget = new DailyOptionalBudget();
const USAGE_BATCH_MAX_EVENTS = 96;
const USAGE_BUFFER_MAX_EVENTS = USAGE_BATCH_MAX_EVENTS * 4;
const USAGE_BATCH_DELAY_MS = 3_000;
const usageEventBuffer: UsageEvent[] = [];
let usageFlushPromise: Promise<void> | null = null;
let usageFlushWake: (() => void) | null = null;
let usageDeliveryFailures = 0;
let usageDeliveryUncertain = 0;

function securityCacheGet<T>(cache: Map<string, TimedSecurityCacheEntry<T>>, key: string): T | undefined {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function securityCachePut<T>(cache: Map<string, TimedSecurityCacheEntry<T>>, key: string, value: T) {
  if (cache.size >= SECURITY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + SECURITY_CACHE_TTL_MS });
}

function invalidateLocalSecurityCaches() {
  authUserCache.clear();
  resolvedAgentCache.clear();
  knownSecurityRevision = null;
  securityRevisionCheckedAt = 0;
}

function noteSecurityRevision(value: unknown) {
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 0) return;
  if (knownSecurityRevision !== null && knownSecurityRevision !== revision) {
    authUserCache.clear();
    resolvedAgentCache.clear();
  }
  knownSecurityRevision = revision;
  securityRevisionCheckedAt = Date.now();
}

async function ensureSecurityRevisionFresh(env: Env) {
  const now = Date.now();
  if (now - securityRevisionCheckedAt < SECURITY_REVISION_POLL_MS) return;
  if (securityRevisionCheckPromise) return securityRevisionCheckPromise;

  securityRevisionCheckPromise = (async () => {
    const checkedAt = Date.now();
    try {
      const { response, data } = await registryJson<{ revision?: number }>(env, "/security/revision");
      if (!response.ok || !Number.isSafeInteger(data.revision)) {
        invalidateLocalSecurityCaches();
        securityRevisionCheckedAt = checkedAt;
        return;
      }
      noteSecurityRevision(data.revision);
    } catch {
      invalidateLocalSecurityCaches();
      securityRevisionCheckedAt = checkedAt;
    }
  })();

  try {
    await securityRevisionCheckPromise;
  } finally {
    securityRevisionCheckPromise = null;
  }
}

function grantAllows(scopes: string[], required: Scope) {
  return scopes.includes("*") || scopes.includes(required);
}

const ACTIVITY_ID_CACHE_MAX = 512;
const activityIdCache = new Map<string, string>();

async function activityIdForSource(source: string | undefined): Promise<string | undefined> {
  if (!source) return undefined;
  const cached = activityIdCache.get(source);
  if (cached) {
    activityIdCache.delete(source);
    activityIdCache.set(source, cached);
    return cached;
  }

  const activityId = "act_" + (await hashToken("chat-relay-activity:" + source)).slice(0, 20);
  activityIdCache.set(source, activityId);
  while (activityIdCache.size > ACTIVITY_ID_CACHE_MAX) {
    const oldest = activityIdCache.keys().next().value;
    if (oldest === undefined) break;
    activityIdCache.delete(oldest);
  }
  return activityId;
}

async function activityContextForRequest(request: Request): Promise<ToolActivityContext & { requestedTool?: string }> {
  let meta: Record<string, unknown> | undefined;
  let fullSessionRequested = false;
  let requestedTool: string | undefined;
  if (request.method === "POST" && request.headers.get("content-type")?.includes("application/json")) {
    try {
      const body = await request.clone().json() as { method?: string; params?: { name?: string; _meta?: Record<string, unknown>; arguments?: unknown } };
      if (body.method === "tools/call") {
        meta = body.params?._meta;
        fullSessionRequested = hasFullSessionRequest(meta) || hasFullSessionRequest(body.params?.arguments);
        if (typeof body.params?.name === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(body.params.name)) {
          requestedTool = body.params.name;
        }
      }
    } catch {}
  }
  const identity = preflightIdentity(meta, request.headers);
  const activitySource = identity.source;
  const activityId = await activityIdForSource(activitySource);
  return {
    toolCallId: "tc_" + crypto.randomUUID().replace(/-/g, ""),
    ...(activityId ? { activityId } : {}),
    reliableIdentity: identity.reliable,
    ...(fullSessionRequested ? { fullSessionRequested: true } : {}),
    ...(meta?.["chat-relay/full-observe"] === true ? { fullObserve: true } : {}),
    ...(requestedTool ? { requestedTool } : {}),
    startedAt: new Date().toISOString(),
  };
}

async function flushUsageEvents(env: Env) {
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (usageFlushWake === done) usageFlushWake = null;
      resolve();
    };
    const timer = setTimeout(done, USAGE_BATCH_DELAY_MS);
    usageFlushWake = done;
  });

  while (usageEventBuffer.length) {
    const events = usageEventBuffer.splice(0, USAGE_BATCH_MAX_EVENTS);
    const outcome = await deliverUsageBatch(events, (batch: UsageEvent[], batchId: string) =>
      usageStub(env).fetch(new Request("https://usage.internal/record-batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ events: batch, batchId }),
      })),
    );
    if (!outcome.delivered) {
      usageDeliveryFailures += events.length;
      if (outcome.uncertain) usageDeliveryUncertain += events.length;
    }
  }
}

function recordUsage(
  env: Env,
  event: UsageEvent,
  executionCtx?: ExecutionContext,
): void {
  try {
    const budget = usageRecordBudget.consume(env.USAGE_RECORD_DAILY_BUDGET);
    if (!budget.allowed) return;

    if (usageEventBuffer.length >= USAGE_BUFFER_MAX_EVENTS) {
      // Fail optional telemetry gracefully rather than growing unbounded memory.
      usageDeliveryFailures++;
      usageFlushWake?.();
      return;
    }
    usageEventBuffer.push(event);
    if (!usageFlushPromise) {
      const flush = flushUsageEvents(env).finally(() => {
        usageFlushPromise = null;
        usageFlushWake = null;
      });
      usageFlushPromise = flush;
      if (executionCtx) {
        try { executionCtx.waitUntil(flush); } catch {}
      }
    }

    if (!executionCtx || usageEventBuffer.length >= USAGE_BATCH_MAX_EVENTS) {
      usageFlushWake?.();
    }
  } catch {
    // Optional telemetry must never fail or delay the primary tool path.
  }
}

async function flushPendingUsage(env: Env): Promise<void> {
  const pending = usageFlushPromise;
  if (!pending) return;
  usageFlushWake?.();
  await pending;
}

type InstrumentToolOutcome<T> = {
  value: T;
  ok: boolean;
  agentId?: string;
  errorClass?: string;
  errorSource?: string;
  errorCode?: string;
  statusCode?: number;
  exitCode?: number | null;
  timing?: SafeTiming;
  learnChange?: LearnChange | null;
};

async function instrumentTool<T>(
  env: Env,
  user: AuthUser,
  tool: string,
  args: unknown,
  run: () => Promise<InstrumentToolOutcome<T>>,
): Promise<T> {
  const startedAtMs = Date.now();
  const activity = toolActivityContexts.get(user);
  const executionCtx = activity?.executionCtx;
  const activityId = activity?.activityId;
  const requestedAgentId = typeof args === "object" && args !== null && typeof (args as any).agentId === "string"
    ? String((args as any).agentId).slice(0, 128)
    : undefined;
  let outcome: InstrumentToolOutcome<T> | undefined;
  try {
    if (activityId && activity?.reliableIdentity && !isPreflightExempt(tool)) {
      const scope = preflightScope(args);
      const cached = learnGateCache.get(user.id, activityId, scope);
      if (!cached?.prepared && !cached?.bypass) {
        let prepared = false;
        try {
          const response = await learningCall(env, user, "/preflight-check", { activityId, scope });
          if (response.ok) prepared = Boolean(JSON.parse(response.body).prepared);
          else learnGateCache.bypass(user.id, activityId, scope);
        } catch {
          // Fail open on storage outages, not on regular unprepared state.
          learnGateCache.bypass(user.id, activityId, scope);
        }
        if (prepared) learnGateCache.markPrepared(user.id, activityId, [scope]);
        else if (!learnGateCache.get(user.id, activityId, scope)?.bypass
          && learnGateCache.blockedOrFallback(user.id, activityId, scope)) {
          return toolResult({ ok: false, body: JSON.stringify(preflightRequired(tool, scope)) }) as T;
        }
      }
    }
    outcome = await run();

    let learnBody: any = null;
    if (outcome.ok && (tool === "learn_prepare" || tool === "learn_get" || tool === "learn_usage_report")) {
      try { learnBody = JSON.parse((outcome.value as any)?.content?.find((item: any) => item.type === "text")?.text || "{}"); } catch {}
    }
    if (tool === "learn_prepare" && outcome.ok && activityId) {
      learnPreflightGuard.markPrepared(user.id, activityId);
      const projectKey: string | null = learnBody?.routingContext?.projectKey || null;
      const scopes = preflightPreparationScopes(args, projectKey);
      learnGateCache.markPrepared(user.id, activityId, scopes);
      if (activity?.reliableIdentity) {
        // A single durable write on preparation. No write on ordinary tool calls.
        try { await learningCall(env, user, "/preflight-mark", { activityId, scopes }); } catch {}
      }
    }

    if (tool === "learn_put" && outcome.ok && outcome.learnChange && activityId) {
      learnPreflightGuard.markLearned(user.id, activityId);
    }

    if (outcome.agentId && (outcome.ok || outcome.errorSource === "agent")) {
      noteRecentLearnAgent(user.id, outcome.agentId);
    }

    if (LEARN_ACTIVITY_TOOLS.has(tool as LearnActivityTool)) {
      await publishLearnToolActivity(env, user, tool as LearnActivityTool, args, {
        ok: outcome.ok,
        durationMs: Date.now() - startedAtMs,
        learnChange: outcome.learnChange,
        monitorMetadata: learnMonitorMetadata(tool, learnBody),
      }, executionCtx);
    }

    const canAttachLearnAdvisory = activityId
      && shouldEmitLearnAdvisory(activity?.reliableIdentity)
      && !LEARN_ACTIVITY_TOOLS.has(tool as LearnActivityTool)
      && Array.isArray((outcome.value as any)?.content);
    if (canAttachLearnAdvisory
      && shouldEmitLearnAdvisory(
        activity?.reliableIdentity,
        learnGateCache.get(user.id, activityId, preflightScope(args))?.prepared,
      )
      && learnPreflightGuard.claimReminder(user.id, activityId)) {
      return attachLearnPrepareAdvisory(outcome.value).value as T;
    }

    // Reconsider durable user corrections at one work checkpoint per activity.
    // No automatic Learn storage reads or writes; Chat still chooses the content.
    if (outcome.ok && canAttachLearnAdvisory && isLearningCheckpointTool(tool, args)
      && learnPreflightGuard.claimReflection(user.id, activityId)) {
      return attachLearnReflectionAdvisory(outcome.value).value as T;
    }

    return outcome.value;
  } catch (cause) {
    if (LEARN_ACTIVITY_TOOLS.has(tool as LearnActivityTool)) {
      await publishLearnToolActivity(env, user, tool as LearnActivityTool, args, {
        ok: false,
        durationMs: Date.now() - startedAtMs,
      }, executionCtx);
    }
    recordUsage(env, {
      userId: user.id,
      ...(requestedAgentId ? { agentId: requestedAgentId } : {}),
      timestamp: new Date().toISOString(),
      tool,
      durationMs: Date.now() - startedAtMs,
      ok: false,
      errorClass: cause instanceof Error ? cause.name.slice(0, 80) : "tool_exception",
      errorSource: "worker",
      errorCode: "tool_exception",
    }, executionCtx);
    throw cause;
  } finally {
    if (outcome) {
      recordUsage(env, {
        userId: user.id,
        ...(outcome.agentId ? { agentId: outcome.agentId } : {}),
        timestamp: new Date().toISOString(),
        tool,
        durationMs: Date.now() - startedAtMs,
        ok: outcome.ok,
        ...(outcome.errorClass ? { errorClass: outcome.errorClass } : {}),
        ...(outcome.errorSource ? { errorSource: outcome.errorSource } : {}),
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        ...(outcome.statusCode !== undefined ? { statusCode: outcome.statusCode } : {}),
        ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
        ...(outcome.timing?.workerOverheadMs !== undefined ? { workerOverheadMs: outcome.timing.workerOverheadMs } : {}),
        ...(outcome.timing?.relayRoundTripMs !== undefined ? { relayRoundTripMs: outcome.timing.relayRoundTripMs } : {}),
        ...(outcome.timing?.transportMs !== undefined ? { transportMs: outcome.timing.transportMs } : {}),
        ...(outcome.timing?.agentQueueWaitMs !== undefined ? { agentQueueWaitMs: outcome.timing.agentQueueWaitMs } : {}),
        ...(outcome.timing?.agentHandlerMs !== undefined ? { agentHandlerMs: outcome.timing.agentHandlerMs } : {}),
      }, executionCtx);
    }
  }
}

function bearerToken(request: Request): string | null {
  const value = request.headers.get("authorization");
  return value?.startsWith("Bearer ") ? value.slice(7) : null;
}

async function authenticateUserResult(
  request: Request,
  env: Env,
): Promise<{ user: AuthUser | null; response?: Response; reason?: string }> {
  const url = new URL(request.url);
  const queryToken = url.searchParams.get("key");
  const headerToken = bearerToken(request);
  const token = queryToken || headerToken;
  if (!token) return { user: null };
  const tokenHash = await hashToken(token);
  const resource = !queryToken && headerToken && url.pathname === "/mcp"
    ? oauthResource(request)
    : undefined;
  const cacheKey = tokenHash + "|" + (resource || "");
  const cached = securityCacheGet(authUserCache, cacheKey);
  if (cached) {
    await ensureSecurityRevisionFresh(env);
    const fresh = securityCacheGet(authUserCache, cacheKey);
    if (fresh) return { user: fresh };
  }
  const { response, data } = await registryJson<{
    user?: AuthUser;
    reason?: string;
    error?: string;
    securityRevision?: number;
  }>(env, "/auth/user", {
    tokenHash,
    ...(resource ? { resource } : {}),
  });
  noteSecurityRevision(data.securityRevision);
  if (!response.ok || !data.user) {
    return {
      user: null,
      response,
      reason: safeAuthReason(data.reason ?? data.error, "unauthorized"),
    };
  }
  securityCachePut(authUserCache, cacheKey, data.user);
  return { user: data.user };
}

async function authenticateUser(request: Request, env: Env): Promise<AuthUser | null> {
  return (await authenticateUserResult(request, env)).user;
}

async function authenticateAgent(request: Request, env: Env, agentId: string): Promise<{ownerUserId: string | null} | null> {
  const token = bearerToken(request);
  if (!token) return null;
  const tokenHash = await hashToken(token);
  const { response, data } = await registryJson<{agent?: {ownerUserId?: string | null}}>(env, "/auth/agent", { tokenHash, agentId });
  return response.ok ? {ownerUserId: monitorAccountId(data?.agent?.ownerUserId)} : null;
}

async function resolveAgent(
  env: Env,
  userId: string,
  scope: Scope,
  requestedAgentId?: string,
): Promise<{ ok: true; agentId: string; scopes: string[]; securityRevision?: number } | { ok: false; response: Response }> {
  const { response, data } = await registryJson<any>(env, "/resolve", {
    userId,
    scope,
    agentId: requestedAgentId,
  });
  if (!response.ok) {
    return { ok: false, response: Response.json(data, { status: response.status }) };
  }
  return {
    ok: true,
    agentId: data.agent.id,
    scopes: Array.isArray(data.scopes) ? data.scopes : [],
    securityRevision: Number.isSafeInteger(data.securityRevision) ? data.securityRevision : undefined,
  };
}

function scopeForAction(action: string): Scope {
  if (action.startsWith("fs.write") || action.startsWith("fs.edit") ||
      action.startsWith("fs.mkdir") || action.startsWith("fs.move") ||
      action.startsWith("fs.delete")) return "write";
  if (action.startsWith("terminal.")) return "terminal";
  if (["agent.lifecycle.drain", "agent.lifecycle.resume", "agent.lifecycle.restart", "agent.lifecycle.upgrade"].includes(action)) return "process";
  if (action === "process.kill" || action === "process.list") return "process";
  if (action === "desktop.screenshot") return "desktop_read";
  if (action === "desktop.mouse.click" || action === "desktop.mouse.click_image" || action === "desktop.keyboard.input" || action === "desktop.step") return "desktop_control";
  return "read";
}

async function resolveAgentForScopes(
  env: Env,
  userId: string,
  scopes: Scope[],
  requestedAgentId?: string,
): Promise<{ ok: true; agentId: string; scopes: string[] } | { ok: false; response: Response }> {
  const uniqueScopes = [...new Set(scopes)].sort();
  const cacheKey = requestedAgentId
    ? userId + "|" + requestedAgentId
    : userId + "|auto|" + uniqueScopes.join(",");
  const cached = securityCacheGet(resolvedAgentCache, cacheKey);
  if (cached) {
    await ensureSecurityRevisionFresh(env);
    const fresh = securityCacheGet(resolvedAgentCache, cacheKey);
    if (fresh && uniqueScopes.every(scope => grantAllows(fresh.scopes, scope))) {
      return { ok: true, agentId: fresh.agentId, scopes: fresh.scopes };
    }
  }

  const firstScope = uniqueScopes[0] || "read";
  const resolved = await resolveAgent(env, userId, firstScope, requestedAgentId);
  if (!resolved.ok) return resolved;
  noteSecurityRevision(resolved.securityRevision);
  if (!uniqueScopes.every(scope => grantAllows(resolved.scopes, scope))) {
    return { ok: false, response: Response.json({ error: "permission_denied" }, { status: 403 }) };
  }
  securityCachePut(resolvedAgentCache, cacheKey, { agentId: resolved.agentId, scopes: resolved.scopes });
  return { ok: true, agentId: resolved.agentId, scopes: resolved.scopes };
}

async function callAgent(
  env: Env,
  user: AuthUser,
  scope: Scope | Scope[],
  requestedAgentId: string | undefined,
  payload: unknown,
): Promise<{ok:boolean; body:string; agentId?:string; statusCode:number; exitCode?:number|null; errorCode?:string; errorSource?:string; timing?:SafeTiming}> {
  const scopes = Array.isArray(scope) ? scope : [scope];
  const resolved = await resolveAgentForScopes(env, user.id, scopes, requestedAgentId);
  if (!resolved.ok) {
    const body = await resolved.response.text();
    let errorCode: string | undefined;
    try {
      const parsed = JSON.parse(body) as any;
      errorCode = safeErrorCode(parsed?.errorCode) || safeErrorCode(parsed?.error);
    } catch {}
    return {
      ok: false,
      body,
      agentId: requestedAgentId,
      statusCode: resolved.response.status,
      errorSource: "relay",
      errorCode: errorCode || ("http_" + resolved.response.status),
    };
  }

  if ((payload as any)?.action === "full.invoke" && (!requestedAgentId || resolved.agentId !== requestedAgentId)) {
    return { ok: false, body: JSON.stringify({ error: "permission_denied" }), agentId: requestedAgentId, statusCode: 403, errorSource: "relay", errorCode: "permission_denied" };
  }
  const stub = env.RELAY.get(env.RELAY.idFromName(resolved.agentId));
  const workerStartedAt = Date.now();
  const response = await stub.fetch(new Request("https://relay.internal/relay", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload, monitorAccountId:user.id }),
  }));
  const body = await response.text();

  let ok = response.ok;
  let exitCode: number | null | undefined;
  let errorCode: string | undefined;
  let errorSource: string | undefined;
  let timing: SafeTiming | undefined;
  const relayMetadata = readRelayResultMetadata(response.headers);

  if (relayMetadata.present) {
    if (relayMetadata.payloadOk === false) ok = false;
    if (relayMetadata.exitCode !== undefined) exitCode = relayMetadata.exitCode;
    const workerTotalMs = Math.max(0, Date.now() - workerStartedAt);
    timing = {
      ...(relayMetadata.relayRoundTripMs === undefined ? {} : { relayRoundTripMs: relayMetadata.relayRoundTripMs }),
      ...(relayMetadata.transportMs === undefined ? {} : { transportMs: relayMetadata.transportMs }),
      ...(relayMetadata.agentQueueWaitMs === undefined ? {} : { agentQueueWaitMs: relayMetadata.agentQueueWaitMs }),
      ...(relayMetadata.agentHandlerMs === undefined ? {} : { agentHandlerMs: relayMetadata.agentHandlerMs }),
      ...(relayMetadata.relayRoundTripMs === undefined
        ? {}
        : { workerOverheadMs: Math.max(0, workerTotalMs - relayMetadata.relayRoundTripMs) }),
    };
    if (!ok) {
      errorCode = relayMetadata.errorCode;
      errorSource = response.ok ? "agent" : "relay";
    }
  } else {
    // Rolling-deploy fallback for responses emitted before Relay metadata headers existed.
    try {
      const parsed = JSON.parse(body) as any;
      const agentPayload = parsed?.payload;
      const relayRoundTripMs = safeTimingMs(parsed?.meta?.relayRoundTripMs);
      const transportMs = safeTimingMs(parsed?.meta?.transportMs);
      const agentQueueWaitMs = safeTimingMs(parsed?.meta?.agentQueueWaitMs);
      const agentHandlerMs = safeTimingMs(parsed?.meta?.agentHandlerMs);
      const workerTotalMs = Math.max(0, Date.now() - workerStartedAt);
      timing = {
        ...(relayRoundTripMs === undefined ? {} : { relayRoundTripMs }),
        ...(transportMs === undefined ? {} : { transportMs }),
        ...(agentQueueWaitMs === undefined ? {} : { agentQueueWaitMs }),
        ...(agentHandlerMs === undefined ? {} : { agentHandlerMs }),
        ...(relayRoundTripMs === undefined ? {} : { workerOverheadMs: Math.max(0, workerTotalMs - relayRoundTripMs) }),
      };
      if (agentPayload?.ok === false) ok = false;
      if (agentPayload?.exitCode === null) exitCode = null;
      else if (Number.isFinite(Number(agentPayload?.exitCode))) exitCode = Number(agentPayload?.exitCode);
      if (!ok) {
        errorCode = safeErrorCode(agentPayload?.errorCode) || safeErrorCode(agentPayload?.error) ||
          safeErrorCode(parsed?.errorCode) || safeErrorCode(parsed?.error);
        errorSource = agentPayload && (agentPayload.errorCode !== undefined || agentPayload.error !== undefined)
          ? "agent"
          : "relay";
      }
    } catch {
      if (!response.ok) errorSource = "relay";
    }
  }
  if (!ok && !errorCode && !response.ok) errorCode = "http_" + response.status;

  return {
    ok,
    body,
    agentId: resolved.agentId,
    statusCode: response.status,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(errorSource ? { errorSource } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(timing ? { timing } : {}),
  };
}

function toolResult(result: { ok: boolean; body: string }) {
  return {
    ...(result.ok ? {} : { isError: true }),
    content: [{ type: "text" as const, text: result.body }],
  };
}

async function screenshotToolResult(env: Env, agentId: string | undefined, result: { ok: boolean; body: string }) {
  if (!result.ok) return toolResult(result);
  try {
    const envelope = JSON.parse(result.body) as { payload?: any };
    const payload = envelope?.payload;
    if (!payload?.ok || payload.mimeType !== "image/jpeg" || typeof payload.data !== "string" || !agentId) {
      return toolResult({ ok: false, body: JSON.stringify({ error: payload?.error || "invalid_screenshot_result" }) });
    }

    const stub = env.RELAY.get(env.RELAY.idFromName(agentId));
    const stored = await stub.fetch(new Request("https://relay.internal/temp-shot", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mimeType: payload.mimeType, data: payload.data }),
    }));
    if (!stored.ok) {
      return toolResult({ ok: false, body: JSON.stringify({ error: "temp_screenshot_store_failed" }) });
    }

    const temp = await stored.json<any>();
    const tempPath = "/tmp-shot/" + encodeURIComponent(agentId) + "/" + temp.token;
    const baseUrl = String(env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
    const metadata = {
      width: payload.width,
      height: payload.height,
      desktopOriginX: payload.desktopOriginX,
      desktopOriginY: payload.desktopOriginY,
      desktopWidth: payload.desktopWidth,
      desktopHeight: payload.desktopHeight,
      scaleX: payload.scaleX,
      scaleY: payload.scaleY,
      byteLength: payload.byteLength,
      monitorIndex: payload.monitorIndex,
      isPrimary: payload.isPrimary === true,
      deviceName: payload.deviceName,
      virtualDesktopOriginX: payload.virtualDesktopOriginX,
      virtualDesktopOriginY: payload.virtualDesktopOriginY,
      virtualDesktopWidth: payload.virtualDesktopWidth,
      virtualDesktopHeight: payload.virtualDesktopHeight,
      monitorCount: payload.monitorCount,
      jpegQuality: payload.jpegQuality,
      native: payload.native === true,
      tempUrl: baseUrl ? baseUrl + tempPath : tempPath,
      expiresAt: new Date(temp.expiresAt).toISOString(),
      expiresInSeconds: 300,
      ...(payload.timing && typeof payload.timing === "object" ? { timing: payload.timing } : {}),
    };

    return {
      structuredContent: metadata,
      content: [
        ...(payload.native === true ? [] : [{ type: "image" as const, data: payload.data, mimeType: payload.mimeType }]),
        { type: "text" as const, text: JSON.stringify(metadata) },
      ],
    };
  } catch {
    return toolResult({ ok: false, body: JSON.stringify({ error: "invalid_screenshot_result" }) });
  }
}

async function tempArtifactToolResult(
  env: Env,
  agentId: string | undefined,
  result: { ok: boolean; body: string },
  ttlSeconds?: number,
) {
  if (!result.ok) return toolResult(result);
  try {
    const envelope = JSON.parse(result.body) as { payload?: any };
    const payload = envelope?.payload;
    if (!payload?.ok || typeof payload.data !== "string" ||
        typeof payload.mimeType !== "string" || !agentId) {
      return toolResult({ ok: false, body: JSON.stringify({ error: payload?.error || "invalid_artifact_result" }) });
    }

    const stub = env.RELAY.get(env.RELAY.idFromName(agentId));
    const stored = await stub.fetch(new Request("https://relay.internal/temp-artifact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        mimeType: payload.mimeType,
        data: payload.data,
        filename: payload.filename,
        ttlSeconds,
      }),
    }));
    if (!stored.ok) {
      return toolResult({ ok: false, body: JSON.stringify({ error: "temp_artifact_store_failed" }) });
    }

    const temp = await stored.json<any>();
    const tempPath = "/tmp-artifact/" + encodeURIComponent(agentId) + "/" + temp.token;
    const baseUrl = String(env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
    const metadata = {
      ok: true,
      filename: payload.filename,
      mimeType: payload.mimeType,
      byteLength: payload.byteLength,
      tempUrl: baseUrl ? baseUrl + tempPath : tempPath,
      expiresAt: new Date(temp.expiresAt).toISOString(),
      expiresInSeconds: temp.ttlSeconds,
    };
    return {
      structuredContent: metadata,
      content: [{ type: "text" as const, text: JSON.stringify(metadata) }],
    };
  } catch {
    return toolResult({ ok: false, body: JSON.stringify({ error: "invalid_artifact_result" }) });
  }
}

async function listUserAgents(env: Env, user: AuthUser) {
  const { response, data } = await registryJson<any>(env, "/list-agents", { userId: user.id });
  if (!response.ok) return { ok: false, body: JSON.stringify(data) };

  const agents = await Promise.all((data.agents ?? []).map(async (agent: any) => {
    const stub = env.RELAY.get(env.RELAY.idFromName(agent.id));
    const status = await stub.fetch("https://relay.internal/status").then((r) => r.json<any>()).catch(() => ({ online: false }));
    const { online, ...connection } = status;
    return { ...agent, online: Boolean(online), connection };
  }));

  return { ok: true, body: JSON.stringify({ user, agents }) };
}

const agentIdSchema = z.string().regex(/^[a-z0-9_-]{1,64}$/).optional();
const terminalSessionIdSchema = z.union([
  z.string().uuid(),
  z.string().regex(/^terminal:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
]);

const READ_ONLY_TOOLS = new Set([
  "whoami", "list_agents", "learn_prepare", "learn_get", "learn_lifecycle_get", "learn_group_list", "learn_group_get", "ping_agent", "get_config", "get_recent_tool_calls", "agent_lifecycle_status",
  "stat_path", "list_directory", "read_file", "read_multiple_files", "fs_batch",
  "start_search", "get_more_search_results", "list_processes", "screenshot", "clipboard_read", "list_windows",
  "terminal_read", "terminal_list", "terminal_batch_status", "terminal_batch_read", "read_process_output", "list_sessions",
]);
const OPEN_WORLD_TOOLS = new Set([
  "mouse_click", "keyboard_input", "desktop_step", "clipboard_write", "focus_window",
  "terminal_exec", "terminal_start", "terminal_start_shell", "terminal_write",
  "terminal_batch_start", "terminal_batch_cancel",
  "start_process", "interact_with_process", "upgrade_agent",
]);

const DESTRUCTIVE_TOOLS = new Set([
  "write_file", "edit_block", "edit_files", "move_path", "delete_path", "kill_process", "learn_delete", "learn_merge_projects",
  "mouse_click", "keyboard_input", "desktop_step", "clipboard_write", "focus_window",
  "terminal_exec", "terminal_start", "terminal_start_shell", "terminal_write", "terminal_kill",
  "terminal_batch_start", "terminal_batch_cancel",
  "start_process", "interact_with_process", "force_terminate", "restart_agent", "upgrade_agent",
]);

function annotationsForTool(name: string, override: Record<string, boolean> = {}) {
  return {
    readOnlyHint: READ_ONLY_TOOLS.has(name),
    openWorldHint: OPEN_WORLD_TOOLS.has(name),
    destructiveHint: DESTRUCTIVE_TOOLS.has(name),
    ...override,
  };
}

function oauthToolSecurity() {
  const securitySchemes = [{ type: "oauth2", scopes: ["mcp", "offline_access"] }];
  return {
    securitySchemes,
    _meta: { securitySchemes },
  };
}

const SCREENSHOT_UI_URI = "ui://chat-relay/screenshot-v3.html";

export function createMcpServer(env: Env, user: AuthUser, requestedTool?: string) {
  const server = new McpServer({ name: "chat-relay", version: SERVICE_VERSION });
  const want = (name: string) => !requestedTool || requestedTool === name;

  // OpenAI supplies a tool-name hint for tools/call. Only register that tool
  // on this request, avoiding the CPU cost of registering the entire catalog.
  // Each invocation still gets a fresh server and request-scoped user/env.
  const registerTool = ((name: string, config: any, callback: (args: any, extra: any) => any) => {
    if (requestedTool && name !== requestedTool) return;
    // A raw taskSessionId can otherwise be stripped by input-schema validation.
    // Until the live broker is wired, reject before any legacy tool side effect.
    const unavailable = () => toolResult({ ok: false, body: JSON.stringify(fullUnavailable()) });
    if (toolActivityContexts.get(user)?.fullSessionRequested) {
      return server.registerTool(name, config, async () => unavailable());
    }
    // Do not advertise a field that cannot be used. Strict input validation
    // also fences in-memory and non-HTTP callers before Core side effects.
    if (config.inputSchema && Object.hasOwn(config.inputSchema, "agentId")) {
      return server.registerTool(name, {
        ...config, inputSchema: z.strictObject(config.inputSchema),
      }, callback);
    }
    return server.registerTool(name, config, callback);
  });

  if (want("full_session")) registerTool(
    "full_session",
    {
      description: "Optional Full session lifecycle, explicitly scoped workspaces, diagnostics and durable jobs. Use ordinary Core filesystem, search, edit and terminal tools for coding at every complexity; Full monitors authorized local tool activity without creating task sessions. No preparation, indexing or verification plan is required. Choose a verified online agent and reuse taskSessionId when explicitly managing a session. Bind the exact registered checkout; isolation requires explicit mode:isolated. Never switch to main after a binding error. For long owned jobs use full.job.start/read; confirm settled exitCode 0. Session export/delete require confirmation; deletion requires terminal idle session and revision. Retired intelligence/verification operations are compatibility-only for older agents that advertise them. Never retry uncertain effects.",
      inputSchema: { agentId: z.string().regex(/^[a-z0-9_-]{1,64}$/), operation: z.enum([...REMOTE_FULL_OPERATIONS] as [string, ...string[]]), input: z.record(z.string(), z.unknown()) },
      annotations: annotationsForTool("full_session", { readOnlyHint: false, destructiveHint: true }),
      ...oauthToolSecurity(),
    } as any,
    async (args: any) => instrumentTool(env, user, "full_session", args, async () => {
      let parsed: ReturnType<typeof parseRemoteFullRequest>, invocation: ReturnType<typeof createAuthorizedFullInvocation>;
      try {
        const input = args.operation === CODING_PREPARE_OPERATION
          ? codingPrepareInput(args.input, toolActivityContexts.get(user)) : args.input;
        parsed = parseRemoteFullRequest({ operation: args.operation, input });
        invocation = createAuthorizedFullInvocation({ operation: parsed.operation, input: parsed.input }, { accountId: user.id, agentId: args.agentId });
      } catch (cause: any) {
        return { value: toolResult({ ok: false, body: JSON.stringify({ error: safeErrorCode(cause?.code) || "full_invalid_remote_input" }) }), ok: false };
      }
      const call = await callAgent(env, user, parsed.requiredScopes as Scope[], args.agentId, invocation);
      return { value: toolResult(call), ok: call.ok, agentId: call.agentId, errorCode: call.errorCode, errorSource: call.errorSource, timing: call.timing };
    }),
  );

  if (want("whoami")) registerTool(
    "whoami",
    { description: "Show the authenticated relay user. " + LEARN_DISCOVERY_HINT, inputSchema: {}, annotations: annotationsForTool("whoami"), ...oauthToolSecurity() } as any,
    async () => instrumentTool(env, user, "whoami", {}, async () => {
      const value = toolResult({ ok: true, body: JSON.stringify({ user }) });
      return { value, ok: true };
    }),
  );

  if (want("list_agents")) registerTool(
    "list_agents",
    { description: "List agents this user can access, including scopes and online status. " + LEARN_DISCOVERY_HINT, inputSchema: {}, annotations: annotationsForTool("list_agents"), ...oauthToolSecurity() } as any,
    async () => instrumentTool(env, user, "list_agents", {}, async () => {
      const call = await listUserAgents(env, user);
      return { value: toolResult(call), ok: call.ok };
    }),
  );

  const learnScopeSchema = z.object({ scope: z.enum(["global", "project", "agent"]), scopeKey: z.string().min(1).max(200).optional() });
  const learnKindSchema = z.enum(["preference", "response_style", "work_style", "coding_style", "problem_solving", "project_context", "tool_pattern", "workflow", "correction", "agent_context"]);

  if (want("learn_prepare")) registerTool(
    "learn_prepare",
    {
      description: LEARN_BASELINE_CONTEXT + " Specify phase and loadedMemoryIds from earlier envelopes; keep earlier context. Fresh accounts work too. Core tools suffice; skip extra preparation for tiny edits.",
      inputSchema: {
        query: z.string().min(1).max(1200),
        codingComplexity: z.enum(["simple", "complex"]).optional(),
        phase: z.enum(["general", "read", "plan", "implement", "review", "test"]).optional(),
        loadedMemoryIds: z.array(z.string().min(1).max(128)).max(64).optional(),
        toolHint: z.string().min(1).max(80).optional(),
        projectKey: z.string().min(1).max(200).optional(),
        agentId: agentIdSchema,
        path: z.string().min(1).max(2048).optional(),
        cwd: z.string().min(1).max(2048).optional(),
        limit: z.number().int().min(1).max(32).optional(),
      },
      annotations: annotationsForTool("learn_prepare", { readOnlyHint: false }),
      ...oauthToolSecurity(),
    } as any,
    async (args: LearnPrepareArgs) => instrumentTool(env, user, "learn_prepare", args, async () => {
      const call = await prepareLearnContext(env, user, args);
      return {
        value: toolResult(call),
        ok: call.ok,
        statusCode: call.statusCode,
        ...(call.ok ? {} : { errorSource: "worker", errorCode: "learn_prepare_failed" }),
      };
    }),
  );

  if (want("learn_usage_report")) registerTool("learn_usage_report", {
    description: LEARN_USAGE_REPORT_INSTRUCTION + " Inputs: receiptId from learn_prepare, appliedMemoryIds containing only actually used prepared private IDs, and optional verified [{memoryId, evidenceRef}] for genuinely checked use. A submitted receipt is idempotent; an empty appliedMemoryIds still evaluates prepared private memories. Verified is evidence-referenced self-report, not an independent audit; missing reports are not negative outcomes.",
    inputSchema: {
      receiptId: z.string().uuid(),
      appliedMemoryIds: z.array(z.string().regex(/^mem_[a-f0-9]{64}$/)).max(32),
      verified: z.array(z.object({
        memoryId: z.string().regex(/^mem_[a-f0-9]{64}$/),
        evidenceRef: z.string().min(8).max(200),
      })).max(32).optional(),
    },
    annotations: annotationsForTool("learn_usage_report", { destructiveHint: false }),
    ...oauthToolSecurity(),
  } as any, async (args) => instrumentTool(env, user, "learn_usage_report", args, async () => {
    const call = await learningCall(env, user, "/usage/report", args);
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (want("learn_get")) registerTool("learn_get", { description: "Read raw learned memories for targeted inspection or deduplication. Prefer lazy learn_prepare when task phase changes; do not call learn_get automatically before ordinary MCP tools.", inputSchema: { scopes: z.array(learnScopeSchema).min(1).max(8), kind: learnKindSchema.optional(), limit: z.number().int().min(1).max(100).optional() }, annotations: annotationsForTool("learn_get"), ...oauthToolSecurity() } as any,
    async (args) => instrumentTool(env, user, "learn_get", args, async () => { const call = await learningCall(env, user, "/get", args); return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode }; }));

  // Shared project Learn is opt-in and approval-gated. These tools never
  // change another account's private Learn, and only run on explicit calls.
  const groupIdSchema = z.string().regex(/^grp_[a-f0-9-]{36}$/);
  if (want("learn_group_list")) registerTool("learn_group_list", {
    description: "List Shared Learn project groups accessible to this account. Use before proposing team knowledge or when identifying a group. Only approved shared rules are included in learn_prepare for an explicitly resolved matching project.",
    inputSchema: {},
    annotations: annotationsForTool("learn_group_list"), ...oauthToolSecurity(),
  } as any, async () => instrumentTool(env, user, "learn_group_list", {}, async () => {
    const call = await sharedGroupCall(env, user, "list");
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (want("learn_group_get")) registerTool("learn_group_get", {
    description: "Inspect an authorized Shared Learn group, its approved project knowledge and pending proposals (visible according to your group role). Never inspect other accounts' private Learn.",
    inputSchema: { groupId: groupIdSchema },
    annotations: annotationsForTool("learn_group_get"), ...oauthToolSecurity(),
  } as any, async (args) => instrumentTool(env, user, "learn_group_get", args, async () => {
    const call = await sharedGroupCall(env, user, "detail", args);
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (want("learn_group_propose")) registerTool("learn_group_propose", {
    description: "Propose one reusable rule into Shared Learn for group review. Choose EITHER sourceMemoryId from YOUR OWN project-scope Private Learn (call learn_get to find it) OR key+kind+content for a new Markdown rule. It remains Pending until approved; never automatically expose private or one-off data. Call this when user asks Chat to add Learn to a group.",
    inputSchema: {
      groupId: groupIdSchema,
      sourceMemoryId: z.string().regex(/^mem_[a-f0-9]{64}$/).optional(),
      key: z.string().min(1).max(160).optional(),
      kind: learnKindSchema.optional(),
      content: z.string().min(1).max(4000).optional(),
    },
    annotations: annotationsForTool("learn_group_propose", { destructiveHint: false }), ...oauthToolSecurity(),
  } as any, async (args) => instrumentTool(env, user, "learn_group_propose", args, async () => {
    const call = await proposeGroupMemory(env, user, args);
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (want("learn_group_review")) registerTool("learn_group_review", {
    description: "Approve or reject an existing Pending Shared Learn proposal only at an explicit user's request. Approval publishes the rule to all group members; group ACL is enforced server-side. Inspect with learn_group_get first. replace=true replaces an explicitly conflicting existing approved rule and requires user approval.",
    inputSchema: {
      groupId: groupIdSchema, proposalId: z.string().regex(/^prp_[a-f0-9-]{36}$/),
      decision: z.enum(["approve", "reject"]), replace: z.boolean().optional(),
    },
    annotations: annotationsForTool("learn_group_review", { destructiveHint: true }), ...oauthToolSecurity(),
  } as any, async (args) => instrumentTool(env, user, "learn_group_review", args, async () => {
    const call = await sharedGroupCall(env, user, "review", args);
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (!requestedTool || requestedTool === "learn_merge_projects") registerTool(
    "learn_merge_projects",
    {
      description: "Safely merge two Learn projects for the authenticated account. ALWAYS call action=preview first, show the preview counts/conflicts and ASK the user to confirm. NEVER call action=commit unless the user explicitly confirms after seeing that preview. On approval, call action=commit with confirmed=true and confirmationToken. Tokens are one-time, expire after 10 minutes and become stale if source/target memories change. Merging creates a permanent alias and preserves memories/feedback. Do not infer that similarly named projects are the same.",
      inputSchema: {
        from: z.string().min(1).max(200),
        to: z.string().min(1).max(200),
        action: z.enum(["preview", "commit"]),
        confirmed: z.boolean().optional(),
        confirmationToken: z.string().uuid().optional(),
      },
      annotations: annotationsForTool("learn_merge_projects"),
      ...oauthToolSecurity(),
    } as any,
    async (args) => instrumentTool(env, user, "learn_merge_projects", args, async () => {
      const path = args.action === "commit" ? "/project-merge-confirm" : "/project-merge-preview";
      const call = await learningCall(env, user, path, args);
      return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
    }),
  );

  // Validity is separate from usage/retrieval. No automatic stale-data rewrites.
  if (want("learn_lifecycle_get")) registerTool("learn_lifecycle_get", {
    description: "Read evidence-backed validity, revision history and rollback snapshots of a private Learn memory.",
    inputSchema: { id: z.string().regex(/^mem_[a-f0-9]{64}$/) },
    annotations: annotationsForTool("learn_lifecycle_get"), ...oauthToolSecurity(),
  } as any, async (args) => instrumentTool(env, user, "learn_lifecycle_get", args, async () => {
    const call = await learningCall(env, user, "/lifecycle", args);
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (want("learn_lifecycle_review")) registerTool("learn_lifecycle_review", {
    description: "Explicitly mark a private Learn valid, needs-review or deprecated ONLY with a concrete evidence reference and reason. Usage ranking must not change factual validity.",
    inputSchema: {
      id: z.string().regex(/^mem_[a-f0-9]{64}$/),
      status: z.enum(["valid", "needs-review", "deprecated"]),
      reason: z.string().min(8).max(400),
      evidenceRef: z.string().min(8).max(200),
      sourceFingerprint: z.string().max(160).optional(),
    },
    annotations: annotationsForTool("learn_lifecycle_review", { destructiveHint: false }), ...oauthToolSecurity(),
  } as any, async (args) => instrumentTool(env, user, "learn_lifecycle_review", args, async () => {
    const call = await learningCall(env, user, "/lifecycle/status", args);
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (want("learn_lifecycle_restore")) registerTool("learn_lifecycle_restore", {
    description: "Explicitly restore one retained prior Learn content revision with evidence; this is a reversible account-scoped write.",
    inputSchema: {
      id: z.string().regex(/^mem_[a-f0-9]{64}$/),
      revision: z.number().int().min(1),
      reason: z.string().min(8).max(400),
      evidenceRef: z.string().min(8).max(200),
    },
    annotations: annotationsForTool("learn_lifecycle_restore", { destructiveHint: true }), ...oauthToolSecurity(),
  } as any, async (args) => instrumentTool(env, user, "learn_lifecycle_restore", args, async () => {
    const call = await learningCall(env, user, "/lifecycle/restore", args);
    return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode };
  }));

  if (want("learn_put")) registerTool("learn_put", { description: LEARN_WRITING_FORMAT + " Never expose private memories to other accounts, never store secrets or raw tool output. Shared Learn requires group proposal and approval. Store or materially update one compact structured memory only when Chat decides durable learning is warranted. Never write memory merely because an ordinary MCP tool ran. Project-scoped project_context is automatically canonicalized/compacted; prefer narrower Learn kinds for feature-specific behavior. This is adaptive memory, not model training.", inputSchema: { key: z.string().min(1).max(160), kind: learnKindSchema, scope: z.enum(["global", "project", "agent"]), scopeKey: z.string().min(1).max(200).optional(), content: z.string().min(1).max(4000), confidence: z.number().int().min(0).max(100).optional() }, annotations: annotationsForTool("learn_put", { destructiveHint: false }), ...oauthToolSecurity() } as any,
    async (args) => instrumentTool(env, user, "learn_put", args, async () => {
      const { call, learnChange } = await learningMutationCall(env, user, "/put", args);
      return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode, learnChange };
    }));

  if (want("learn_delete")) registerTool("learn_delete", { description: "Remove a learned memory when it is no longer valid or useful.", inputSchema: { id: z.string().min(1).max(400) }, annotations: annotationsForTool("learn_delete"), ...oauthToolSecurity() } as any,
    async (args) => instrumentTool(env, user, "learn_delete", args, async () => {
      const { call, learnChange } = await learningMutationCall(env, user, "/delete", args);
      return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode, learnChange };
    }));

  if (want("learn_feedback")) registerTool("learn_feedback", { description: "Reinforce or weaken one learned memory for this authenticated account.", inputSchema: { id: z.string().min(1).max(400), value: z.enum(["positive", "negative"]) }, annotations: annotationsForTool("learn_feedback", { destructiveHint: false }), ...oauthToolSecurity() } as any,
    async (args) => instrumentTool(env, user, "learn_feedback", args, async () => {
      const { call, learnChange } = await learningMutationCall(env, user, "/feedback", args);
      return { value: toolResult(call), ok: call.ok, statusCode: call.statusCode, learnChange };
    }));

  if (want("ping_agent")) registerTool(
    "ping_agent",
    {
      description: "Check whether a permitted local agent is reachable. " + LEARN_DISCOVERY_HINT,
      inputSchema: { agentId: agentIdSchema },
      annotations: annotationsForTool("ping_agent"),
      ...oauthToolSecurity(),
    } as any,
    async ({ agentId }) => instrumentTool(env, user, "ping_agent", { agentId }, async () => {
      const call = await callAgent(env, user, "read", agentId, { action: "ping" });
      return { value: toolResult(call), ok: call.ok, agentId: call.agentId };
    }),
  );

  const register = (
    name: string,
    description: string,
    scope: Scope,
    inputSchema: Record<string, any>,
    payload: (args: any) => unknown,
    annotations?: Record<string, boolean>,
  ) => {
    if (requestedTool && name !== requestedTool) return;
    registerTool(
      name,
      {
        description,
        inputSchema: { agentId: agentIdSchema, ...inputSchema },
        annotations: annotationsForTool(name, annotations),
      ...oauthToolSecurity(),
      } as any,
      async (args: any) => instrumentTool(env, user, name, args, async () => {
        const agentPayload = payload(args) as any;
        const activity = toolActivityContexts.get(user);
        if (agentPayload) {
          const legacyJob = ["terminal.start", "terminal.shell.start", "terminal.batch.start"].includes(agentPayload.action);
          if (legacyJob || activity?.fullObserve) {
            agentPayload.observability = {
              ...(legacyJob ? { userId: user.id } : {}),
              ...(activity?.activityId ? { activityId: activity.activityId } : {}),
              ...(activity?.toolCallId ? { toolCallId: activity.toolCallId } : {}),
            };
          }
        }
        const call = await callAgent(env, user, scope, args.agentId, agentPayload);
        return {
          value: toolResult(call),
          ok: call.ok,
          agentId: call.agentId,
          statusCode: call.statusCode,
          ...(call.exitCode === undefined ? {} : { exitCode: call.exitCode }),
          ...(call.timing ? { timing: call.timing } : {}),
          ...failureMetadata(call),
        };
      }),
    );
  };

  if (want("get_config")) register("get_config", "Get local agent and machine configuration.", "read", {}, () => ({
    action: "agent.config",
  }));

  if (want("get_recent_tool_calls")) register(
    "get_recent_tool_calls",
    "Recent calls (legacy array, <=100), view=history for cursor pages of 1000 retained in RAM, view=stats for local 1-30 UTC day aggregates, batch sizes, estimated saved reads and terminal wait/empty-poll distributions (newer agents).",
    "read",
    {
      limit: z.number().int().min(1).max(100).optional(),
      view: z.enum(["recent", "history", "stats"]).optional(),
      cursor: z.string().regex(/^[0-9a-f-]{36}:[1-9][0-9]{0,15}$/i).optional(),
      days: z.number().int().min(1).max(30).optional(),
    },
    ({ limit, view, cursor, days }) => view === "stats" ? { action: "agent.usageStats", days }
      : view === "history" || cursor ? { action: "agent.recentCalls.page", limit, cursor }
      : { action: "agent.recentCalls", limit },
  );

  if (want("agent_lifecycle_status")) register(
    "agent_lifecycle_status",
    "Get local agent drain, restart, upgrade, and active-work state.",
    "read",
    {},
    () => ({ action: "agent.lifecycle.status" }),
  );

  if (want("drain_agent")) register(
    "drain_agent",
    "Stop admitting new work while allowing current work to finish before restart or upgrade.",
    "process",
    {},
    () => ({ action: "agent.lifecycle.drain" }),
  );

  if (want("resume_agent")) register(
    "resume_agent",
    "Cancel drain mode and resume normal local agent work admission.",
    "process",
    {},
    () => ({ action: "agent.lifecycle.resume" }),
  );

  if (want("restart_agent")) register(
    "restart_agent",
    "Restart the local agent after it is drained and no active work remains.",
    "process",
    {},
    () => ({ action: "agent.lifecycle.restart" }),
  );

  if (want("upgrade_agent")) register(
    "upgrade_agent",
    "Hand off the drained local agent to @anusornneal/chat-relay@latest and reconnect with saved configuration. Requires no active work.",
    "process",
    {},
    () => ({ action: "agent.lifecycle.upgrade" }),
  );

  if (want("stat_path")) register(
    "stat_path",
    "Get metadata within allowedRoots. missingOk=true returns exists:false for missing paths (supported by newer agents); permission errors remain errors.",
    "read",
    { path: z.string().min(1).max(2048), missingOk: z.boolean().optional() },
    ({ path, missingOk }) => ({ action: "fs.stat", path, missingOk }),
  );

  if (want("list_directory")) register(
    "list_directory",
    "List a directory with bounded pagination. Depth is limited to 0-3; use nextOffset to continue.",
    "read",
    {
      path: z.string().min(1).max(2048),
      depth: z.number().int().min(0).max(3).optional(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      maxBytes: z.number().int().min(4096).max(49152).optional(),
    },
    ({ path, depth, offset, limit, maxBytes }) => ({ action: "fs.list", path, depth, offset, limit, maxBytes }),
  );

  if (want("read_file")) register(
    "read_file",
    "Read one UTF-8 file range or last N lines via tail (mutually exclusive with offset). For 2+ independent known files prefer read_multiple_files or fs_batch (mixed operations), not repeated read_file or plain shell reads. Continue via nextOffset.",
    "read",
    {
      path: z.string().min(1).max(2048),
      offset: z.number().int().min(0).optional(),
      length: z.number().int().min(1).max(1000).optional(),
      tail: z.number().int().min(1).max(1000).optional(),
      maxBytes: z.number().int().min(1024).max(49152).optional(),
    },
    ({ path, offset, length, tail, maxBytes }) => ({
      action: "fs.read", path, offset, length, tail, maxBytes,
    }),
  );

  if (want("read_multiple_files")) register(
    "read_multiple_files",
    "For 2-20 independent known UTF-8 files prefer one MCP call over repeated read_file or terminal Get-Content; use shell for transformations. Optional absolute basePath + relative paths inside it. 48KiB total; continue via nextIndex/per-file nextOffset.",
    "read",
    {
      basePath: z.string().min(1).max(2048).optional(),
      paths: z.array(z.union([
        z.string().min(1).max(2048),
        z.object({
          path: z.string().min(1).max(2048),
          offset: z.number().int().min(0).optional(),
          length: z.number().int().min(1).max(1000).optional(),
          tail: z.number().int().min(1).max(1000).optional(),
          maxBytes: z.number().int().min(1024).max(49152).optional(),
        }),
      ])).min(1).max(20),
      maxTotalBytes: z.number().int().min(4096).max(49152).optional(),
    },
    ({ paths, maxTotalBytes, basePath }) => ({ action: basePath ? "fs.readMany.relative" : "fs.readMany", paths, maxTotalBytes, basePath }),
  );


  if (want("fs_batch")) register(
    "fs_batch",
    "For 2-20 INDEPENDENT mixed stat/read/list/search operations prefer one MCP call over separate calls; never batch dependent steps. Up to eight search patterns. Per-item errors isolated; ordered 48KiB result; continue via nextIndex or search sessionId/nextOffset. Use basePath + relative paths. deduplicatePreviews=true merges overlapping search previews into sharedPreviews; preview.ref points to its shared content (slice by offset/length).",
    "read",
    {
      basePath: z.string().min(1).max(2048).optional(),
      deduplicatePreviews: z.boolean().optional(),
      operations: z.array(z.object({
        id: z.string().min(1).max(128).optional(),
        op: z.enum(["stat", "read", "list", "search"]),
        path: z.string().min(1).max(2048),
        missingOk: z.boolean().optional(),
        depth: z.number().int().min(0).max(3).optional(),
        offset: z.number().int().min(0).optional(),
        length: z.number().int().min(1).max(1000).optional(),
        tail: z.number().int().min(1).max(1000).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        maxBytes: z.number().int().min(1024).max(49152).optional(),
        pattern: z.string().min(1).max(300).optional(),
        patterns: z.array(z.string().min(1).max(300)).min(1).max(10).optional(),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        searchType: z.enum(["files", "content"]).optional(),
        maxResults: z.number().int().min(1).max(20).optional(),
        previewLines: z.number().int().min(0).max(60).optional(),
      })).min(1).max(20),
      maxTotalBytes: z.number().int().min(4096).max(49152).optional(),
    },
    ({ operations, maxTotalBytes, basePath, deduplicatePreviews }) => ({
      action: basePath || deduplicatePreviews ? "fs.batch.compact" : "fs.batch",
      operations, maxTotalBytes, basePath, deduplicatePreviews,
    }),
  );

  if (want("start_search")) register(
    "start_search",
    "Search files/content within allowedRoots. Default is literal match; pass patterns[] for single-scan multi-pattern search or regex=true for bounded worker-thread regex. Optional previewLines<=60 includes context around content-match line. Batch different searches via fs_batch; continue matches with get_more_search_results. Skips generated/binary.",
    "read",
    {
      path: z.string().min(1).max(2048),
      pattern: z.string().min(1).max(300).optional(),
      patterns: z.array(z.string().min(1).max(300)).min(1).max(10).optional(),
      regex: z.boolean().optional(),
      caseSensitive: z.boolean().optional(),
      searchType: z.enum(["files", "content"]).optional(),
      maxResults: z.number().int().min(1).max(500).optional(),
      previewLines: z.number().int().min(0).max(60).optional(),
    },
    ({ path, pattern, patterns, regex, caseSensitive, searchType, maxResults, previewLines }) => ({
      action: "fs.search.start", path, pattern, patterns, regex, caseSensitive, searchType, maxResults, previewLines,
    }),
  );

  if (want("get_more_search_results")) register(
    "get_more_search_results",
    "Continue prior search by sessionId/nextOffset without rescanning. Optional previewLines<=60 includes bounded context near content match for this page; file preview.nextOffset continues via read_file.",
    "read",
    {
      sessionId: z.string().uuid(),
      offset: z.number().int().min(0).optional(),
      length: z.number().int().min(1).max(100).optional(),
      previewLines: z.number().int().min(0).max(60).optional(),
    },
    ({ sessionId, offset, length, previewLines }) => ({
      action: "fs.search.results", sessionId, offset, length, previewLines,
    }),
  );

  if (want("write_file")) register(
    "write_file",
    "Write or append UTF-8 text to a file. Batch independent writes via edit_files. New backup files must be necessary and stored inside the owning project's .workspace/backups/, never in a sibling directory.",
    "write",
    {
      path: z.string().min(1).max(2048),
      content: z.string().max(262144),
      mode: z.enum(["rewrite", "append"]).optional(),
    },
    ({ path, content, mode }) => ({ action: "fs.write", path, content, mode }),
    { destructiveHint: true },
  );

  if (want("edit_block")) register(
    "edit_block",
    "Replace an exact text block in a UTF-8 file. Batch independent edits via edit_files. Read current contents first; if replacement_count_mismatch occurs, re-read instead of retrying stale oldText.",
    "write",
    {
      path: z.string().min(1).max(2048),
      oldText: z.string().min(1).max(131072),
      newText: z.string().max(131072),
      expectedReplacements: z.number().int().min(1).max(100).optional(),
    },
    ({ path, oldText, newText, expectedReplacements }) => ({
      action: "fs.edit", path, oldText, newText, expectedReplacements,
    }),
    { destructiveHint: true },
  );

  if (want("edit_files")) register(
    "edit_files",
    "Batch independent edits/creates (1-20 files, 48KiB encoded, <=100 exact replacements). Read current text first; creates require missing target/existing parent. Optional basePath + relative paths. UTF-8, reject duplicates/stale text; atomic per file, inspect results, never retry successful entries.",
    "write",
    {
      basePath: z.string().min(1).max(2048).optional(),
      operations: z.array(z.union([
        z.object({ op: z.literal("create"), path: z.string().min(1).max(2048), content: z.string().max(49152) }),
        z.object({ op: z.literal("edit"), path: z.string().min(1).max(2048),
          edits: z.array(z.object({ oldText: z.string().min(1).max(49152), newText: z.string().max(49152),
            expectedReplacements: z.number().int().min(1).max(100).optional() })).min(1).max(20) }),
      ])).min(1).max(20),
    },
    ({ basePath, operations }) => ({ action: "fs.editMany", basePath, operations }),
    { destructiveHint: true },
  );

  if (want("create_directory")) register(
    "create_directory",
    "Create a directory recursively. Create new backup/worktree directories only when needed, under the verified target project's .workspace/backups/ or .workspace/worktrees/; never as project siblings.",
    "write",
    { path: z.string().min(1).max(2048) },
    ({ path }) => ({ action: "fs.mkdir", path }),
  );

  if (want("move_path")) register(
    "move_path",
    "Move or rename a file or directory.",
    "write",
    {
      source: z.string().min(1).max(2048),
      destination: z.string().min(1).max(2048),
    },
    ({ source, destination }) => ({ action: "fs.move", source, destination }),
    { destructiveHint: true },
  );

  if (want("delete_path")) register(
    "delete_path",
    "Delete a file or directory. Set recursive=true for non-empty directories.",
    "write",
    {
      path: z.string().min(1).max(2048),
      recursive: z.boolean().optional(),
    },
    ({ path, recursive }) => ({ action: "fs.delete", path, recursive }),
    { destructiveHint: true },
  );

  if (want("cleanup_worktree")) register(
    "cleanup_worktree",
    "Safely remove a completed Git worktree and delete its merged local branch. Refuses dirty, unmerged, protected, detached, unregistered, primary, or out-of-root targets.",
    "write",
    {
      repoPath: z.string().min(1).max(2048),
      worktreePath: z.string().min(1).max(2048),
    },
    ({ repoPath, worktreePath }) => ({ action: "git.worktree.cleanup", repoPath, worktreePath }),
    { destructiveHint: true },
  );

  if (want("list_processes")) register(
    "list_processes",
    "Prefer this for process inspection instead of shell Get-CimInstance/Win32_Process. Returns PID, name, command line, and executable path.",
    "process",
    { filter: z.string().max(200).optional() },
    ({ filter }) => ({ action: "process.list", filter }),
  );

  if (want("kill_process")) register(
    "kill_process",
    "Forcefully terminate a process tree by PID.",
    "process",
    { pid: z.number().int().min(101) },
    ({ pid }) => ({ action: "process.kill", pid }),
    { destructiveHint: true },
  );


  if (want("create_temp_artifact")) registerTool(
    "create_temp_artifact",
    {
      description: "Create a short-lived URL for one explicit local file inside the agent's allowed roots. The file is bounded to 40 KiB and the URL expires after 5 minutes by default.",
      inputSchema: {
        agentId: agentIdSchema,
        path: z.string().min(1).max(2048),
        maxBytes: z.number().int().min(1024).max(40960).optional(),
        ttlSeconds: z.number().int().min(1).max(900).optional(),
      },
      annotations: annotationsForTool("create_temp_artifact"),
      ...oauthToolSecurity(),
    } as any,
    async ({ agentId, path, maxBytes, ttlSeconds }: any) =>
      instrumentTool(env, user, "create_temp_artifact", { agentId, path, maxBytes, ttlSeconds }, async () => {
        const call = await callAgent(env, user, "read", agentId, {
          action: "fs.artifact",
          path,
          maxBytes,
        });
        return {
          value: await tempArtifactToolResult(env, call.agentId, call, ttlSeconds),
          ok: call.ok,
          agentId: call.agentId,
          ...failureMetadata(call),
        };
      }),
  );

  if (want("screenshot")) registerTool(
    "screenshot",
    {
      description: "Capture a full monitor and return a temporary JPEG URL valid for 5 minutes. monitor can be primary, secondary, or a zero-based monitor index. Set native=true to preserve native pixel dimensions; otherwise maxWidth controls the bounded preview size. Requires local desktop opt-in and desktop_read permission.",
      inputSchema: {
        agentId: agentIdSchema,
        monitor: z.union([z.enum(["primary", "secondary"]), z.number().int().min(0).max(15)]).optional(),
        maxWidth: z.number().int().min(320).max(1920).optional(),
        quality: z.number().int().min(20).max(85).optional(),
        native: z.boolean().optional(),
      },
      annotations: annotationsForTool("screenshot"),
      ...oauthToolSecurity(),
    } as any,
    async ({ agentId, monitor, maxWidth, quality, native }: any) => instrumentTool(env, user, "screenshot", { agentId, monitor, maxWidth, quality, native }, async () => {
      const call = await callAgent(env, user, "desktop_read", agentId, { action: "desktop.screenshot", monitor, maxWidth, quality, native });
      return {
        value: await screenshotToolResult(env, call.agentId, call),
        ok: call.ok,
        agentId: call.agentId,
        ...(call.timing ? { timing: call.timing } : {}),
        ...failureMetadata(call),
      };
    }),
  );

  if (want("clipboard_read")) register(
    "clipboard_read",
    "Read up to 8192 characters from the Windows clipboard. Requires desktop_read permission.",
    "desktop_read",
    {},
    () => ({ action: "desktop.clipboard.read" }),
  );

  if (want("clipboard_write")) register(
    "clipboard_write",
    "Replace the Windows clipboard text. Requires desktop_control permission.",
    "desktop_control",
    { text: z.string().max(8192) },
    ({ text }) => ({ action: "desktop.clipboard.write", text }),
    { destructiveHint: true },
  );

  if (want("list_windows")) register(
    "list_windows",
    "List visible top-level Windows application windows with stable window ids and desktop bounds.",
    "desktop_read",
    { limit: z.number().int().min(1).max(100).optional() },
    ({ limit }) => ({ action: "desktop.window.list", limit }),
  );

  if (want("focus_window")) register(
    "focus_window",
    "Restore and focus one visible Windows window by window id. Requires desktop_control permission.",
    "desktop_control",
    { windowId: z.string().regex(/^[1-9][0-9]{0,19}$/) },
    ({ windowId }) => ({ action: "desktop.window.focus", windowId }),
    { destructiveHint: true },
  );

  if (want("mouse_click")) register(
    "mouse_click",
    "Click a primary-desktop coordinate on the connected Windows PC. Coordinates use the desktop space described by screenshot metadata.",
    "desktop_control",
    {
      x: z.number().int().min(-32768).max(32767),
      y: z.number().int().min(-32768).max(32767),
      button: z.enum(["left", "right", "middle"]).optional(),
      clicks: z.union([z.literal(1), z.literal(2)]).optional(),
    },
    ({ x, y, button, clicks }) => ({ action: "desktop.mouse.click", x, y, button, clicks }),
    { destructiveHint: true },
  );

  if (want("mouse_click_image")) register(
    "mouse_click_image",
    "Click the center of a target rectangle identified in a screenshot. Provide screenshot image dimensions and desktopOrigin/desktopWidth/desktopHeight from that same screenshot's metadata. Never use display-scaled coordinates without converting them to image pixels. This maps to physical desktop pixels; a successful input delivery does not verify UI state.",
    "desktop_control",
    {
      x: z.number().int().min(0),
      y: z.number().int().min(0),
      targetWidth: z.number().int().positive().optional(),
      targetHeight: z.number().int().positive().optional(),
      imageWidth: z.number().int().positive(),
      imageHeight: z.number().int().positive(),
      desktopOriginX: z.number().int(),
      desktopOriginY: z.number().int(),
      desktopWidth: z.number().int().positive(),
      desktopHeight: z.number().int().positive(),
      button: z.enum(["left", "right", "middle"]).optional(),
      clicks: z.union([z.literal(1), z.literal(2)]).optional(),
    },
    (input) => ({ action: "desktop.mouse.click_image", ...input }),
    { destructiveHint: true },
  );  register(
    "keyboard_input",
    "Type Unicode text or send one named key/modifier chord to the active Windows desktop. Supply text or key, not both.",
    "desktop_control",
    {
      text: z.string().min(1).max(8192).optional(),
      key: z.enum([
        "Enter", "Tab", "Escape", "Backspace", "Delete",
        "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
        "Home", "End", "PageUp", "PageDown", "Space",
        "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
        "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
        "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
        "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
      ]).optional(),
      ctrl: z.boolean().optional(),
      alt: z.boolean().optional(),
      shift: z.boolean().optional(),
      win: z.boolean().optional(),
    },
    ({ text, key, ctrl, alt, shift, win }) => ({ action: "desktop.keyboard.input", text, key, ctrl, alt, shift, win }),
    { destructiveHint: true },
  );

  if (want("desktop_step")) registerTool(
    "desktop_step",
    {
      description: "Run 1-20 desktop actions and optionally capture a screenshot. Optional single headless accessibility action: {type:'accessibility',operation:'snapshot|click|set-value|status'}; requires an enabled local backend. Snapshot/status need desktop_read plus desktop_control. No automatic physical-input fallback.",
      inputSchema: {
        agentId: agentIdSchema,
        actions: z.array(z.union([
          z.object({
            type: z.literal("click"),
            x: z.number().int().min(-32768).max(32767),
            y: z.number().int().min(-32768).max(32767),
            button: z.enum(["left", "right", "middle"]).optional(),
            clicks: z.union([z.literal(1), z.literal(2)]).optional(),
          }),
          z.object({
            type: z.literal("text"),
            text: z.string().min(1).max(8192),
          }),
          z.object({
            type: z.literal("key"),
            key: z.enum([
              "Enter", "Tab", "Escape", "Backspace", "Delete",
              "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown",
              "Home", "End", "PageUp", "PageDown", "Space",
              "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
              "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
              "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
              "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
            ]),
            ctrl: z.boolean().optional(),
            alt: z.boolean().optional(),
            shift: z.boolean().optional(),
            win: z.boolean().optional(),
          }),
          z.object({
            type: z.literal("accessibility"),
            operation: z.enum(["snapshot", "click", "set-value", "status"]),
            app: z.string().min(1).max(100).optional(),
            ref: z.string().regex(/^@[A-Za-z0-9_-]{2,80}:e[1-9][0-9]{0,7}$/).optional(),
            root: z.string().regex(/^@[A-Za-z0-9_-]{2,80}:e[1-9][0-9]{0,7}$/).optional(),
            value: z.string().max(8192).optional(),
            interactive: z.boolean().optional(),
            skeleton: z.boolean().optional(),
            maxDepth: z.number().int().min(1).max(8).optional(),
          }),
          z.object({
            type: z.literal("wait"),
            ms: z.number().int().min(0).max(5000),
          }),
        ])).min(1).max(20),
        captureAfter: z.boolean().optional(),
        settleMs: z.number().int().min(0).max(5000).optional(),
        monitor: z.union([z.enum(["primary", "secondary"]), z.number().int().min(0).max(15)]).optional(),
        maxWidth: z.number().int().min(320).max(1920).optional(),
        quality: z.number().int().min(20).max(85).optional(),
      },
      annotations: annotationsForTool("desktop_step", { destructiveHint: true }),
      ...oauthToolSecurity(),
    } as any,
    async ({ agentId, actions, captureAfter, settleMs, monitor, maxWidth, quality }: any) => instrumentTool(
      env,
      user,
      "desktop_step",
      { agentId, actions, captureAfter, settleMs, monitor, maxWidth, quality },
      async () => {
        const wantsCapture = captureAfter === true;
        const needsRead = wantsCapture || actions.some((action: any) =>
          action?.type === "accessibility" && (action.operation === "snapshot" || action.operation === "status"));
        const call = await callAgent(
          env,
          user,
          needsRead ? ["desktop_control", "desktop_read"] : "desktop_control",
          agentId,
          { action: "desktop.step", actions, captureAfter, settleMs, monitor, maxWidth, quality },
        );
        return {
          value: wantsCapture ? await screenshotToolResult(env, call.agentId, call) : toolResult(call),
          ok: call.ok,
          agentId: call.agentId,
          ...(call.timing ? { timing: call.timing } : {}),
          ...failureMetadata(call),
        };
      },
    ),
  );

  if (want("terminal_exec")) register(
    "terminal_exec",
    "Use terminal_exec for Git, transformations, aggregation or one short shell command <=20s. For plain reads of 2+ known files prefer read_multiple_files/fs_batch. For INDEPENDENT test/lint jobs use terminal_batch_start; for long builds use terminal_start + terminal_read. Do not use Start-Sleep just to poll terminal output. Never retry blocked or executionStatus=unknown blindly; keep backups/worktrees under .workspace/. For checks use outputMode=summary/tail/errors (default full); replay captured output with terminal_read(rawOutputId).",
    "terminal",
    {
      command: z.string().min(1).max(4000),
      cwd: z.string().min(1).max(2048).optional(),
      timeoutMs: z.number().int().min(1000).max(20000).optional(),
      outputMode: z.enum(["full", "tail", "summary", "errors"]).optional(),
      outputChars: z.number().int().min(256).max(8192).optional(),
    },
    ({ command, cwd, timeoutMs, outputMode, outputChars }) => ({
      action: outputMode && outputMode !== "full" ? "terminal.exec.compact" : "terminal.exec",
      command, cwd, timeoutMs, outputMode, outputChars,
    }),
    { destructiveHint: true },
  );

  if (want("terminal_batch_start")) register(
    "terminal_batch_start",
    "Batch Verify: 2-20 INDEPENDENT test/lint jobs, max 20s/job. Prefer terminal_exec for tiny checks or one short combined command; terminal_start for >20s builds. Use terminal_batch_read after useful work for output/status, not frequent polling. Never parallelize dependent steps.",
    "terminal",
    {
      jobs: z.array(z.union([
        z.string().min(1).max(4000),
        z.object({ command: z.string().min(1).max(4000), cwd: z.string().min(1).max(2048).optional(), timeoutMs: z.number().int().min(1000).max(20000).optional() }),
      ])).min(2).max(20),
      cwd: z.string().min(1).max(2048).optional(),
      timeoutMs: z.number().int().min(1000).max(20000).optional(),
      concurrency: z.number().int().min(1).max(8).optional(),
    },
    ({ jobs, cwd, timeoutMs, concurrency }) => ({ action: "terminal.batch.start", jobs, cwd, timeoutMs, concurrency }),
    { destructiveHint: true },
  );

  if (want("terminal_batch_status")) register(
    "terminal_batch_status",
    "Read batch progress without output. Avoid tight polling loops (each costs an MCP call); prefer terminal_batch_read later.",
    "terminal",
    { batchId: z.string().uuid() },
    ({ batchId }) => ({ action: "terminal.batch.status", batchId }),
  );

  if (want("terminal_batch_read")) register(
    "terminal_batch_read",
    "Read bounded batch output, status and exit codes. Prefer this over separate status polling; read again later if still running. Optional outputMode=summary/tail/errors; replay a specific job with outputMode=full and jobIndex.",
    "terminal",
    { batchId: z.string().uuid(), maxChars: z.number().int().min(1024).max(24576).optional(),
      outputMode: z.enum(["full", "tail", "summary", "errors"]).optional(),
      outputChars: z.number().int().min(256).max(8192).optional(),
      jobIndex: z.number().int().min(0).max(19).optional() },
    ({ batchId, maxChars, outputMode, outputChars, jobIndex }) => ({
      action: (outputMode && outputMode !== "full") || jobIndex !== undefined ? "terminal.batch.read.compact" : "terminal.batch.read",
      batchId, maxChars, outputMode: outputMode || "full", outputChars, jobIndex,
    }),
  );

  if (want("terminal_batch_cancel")) register(
    "terminal_batch_cancel",
    "Cancel queued and running jobs in a terminal batch.",
    "terminal",
    { batchId: z.string().uuid() },
    ({ batchId }) => ({ action: "terminal.batch.cancel", batchId }),
    { destructiveHint: true },
  );

  if (want("terminal_start")) register(
    "terminal_start",
    "Use for long builds/tests or commands potentially >20s. Returns sessionId immediately; use terminal_read for output and exit. When truly waiting for output, prefer an opt-in bounded waitMs over a separate Start-Sleep command. New backups/worktrees only when necessary under the project .workspace/.",
    "terminal",
    {
      command: z.string().min(1).max(4000),
      cwd: z.string().min(1).max(2048).optional(),
    },
    ({ command, cwd }) => ({ action: "terminal.start", command, cwd }),
    { destructiveHint: true },
  );

  if (want("terminal_start_shell")) register(
    "terminal_start_shell",
    "Start a persistent interactive PowerShell session. Create new backups/Git worktrees only when needed inside the target project's .workspace/, not in sibling directories.",
    "terminal",
    { cwd: z.string().min(1).max(2048).optional() },
    ({ cwd }) => ({ action: "terminal.shell.start", cwd }),
    { destructiveHint: true },
  );

  if (want("terminal_read")) register(
    "terminal_read",
    "Read output since afterSeq; default is immediate. Optional waitMs (0-15000) waits for NEW output/exit only when none is buffered. While a command runs, do independent work first; read once when needed. Use a bounded wait only when blocked on new output or exit, never repeated long waits or a separate sleep. In-flight Durable Object requests can accrue duration. Older agents may return immediately. Compact outputMode=summary/tail/errors; full + rawAfterSeq replays. Accepts exec rawOutputId.",
    "terminal",
    {
      sessionId: terminalSessionIdSchema,
      afterSeq: z.number().int().min(0).optional(),
      maxChars: z.number().int().min(1024).max(24576).optional(),
      waitMs: z.number().int().min(0).max(15000).optional(),
      outputMode: z.enum(["full", "tail", "summary", "errors"]).optional(),
      outputChars: z.number().int().min(256).max(8192).optional(),
    },
    ({ sessionId, afterSeq, maxChars, waitMs, outputMode, outputChars }) => ({
      action: outputMode && outputMode !== "full" ? "terminal.read.compact" : "terminal.read",
      sessionId, afterSeq, maxChars, waitMs, outputMode, outputChars,
    }),
  );

  if (want("terminal_write")) register(
    "terminal_write",
    "Send input to a running command or interactive shell.",
    "terminal",
    {
      sessionId: terminalSessionIdSchema,
      input: z.string().min(1).max(8192),
      appendNewline: z.boolean().optional(),
    },
    ({ sessionId, input, appendNewline }) => ({
      action: "terminal.write", sessionId, input, appendNewline,
    }),
    { destructiveHint: true },
  );

  if (want("terminal_list")) register(
    "terminal_list",
    "List running and recently completed terminal sessions.",
    "terminal",
    {},
    () => ({ action: "terminal.list" }),
  );

  if (want("terminal_kill")) register(
    "terminal_kill",
    "Request terminal process-tree termination. After the root has exited, explicitly abandon remaining output capture without claiming descendants stopped.",
    "terminal",
    { sessionId: terminalSessionIdSchema },
    ({ sessionId }) => ({ action: "terminal.kill", sessionId }),
    { destructiveHint: true },
  );

  if (want("start_process")) register(
    "start_process",
    "Desktop-Commander-compatible alias for starting a long-running command.",
    "terminal",
    {
      command: z.string().min(1).max(4000),
      cwd: z.string().min(1).max(2048).optional(),
    },
    ({ command, cwd }) => ({ action: "terminal.start", command, cwd }),
    { destructiveHint: true },
  );

  if (want("read_process_output")) register(
    "read_process_output",
    "Alias for terminal_read, including compact output modes and raw replay.",
    "terminal",
    {
      sessionId: terminalSessionIdSchema,
      afterSeq: z.number().int().min(0).optional(),
      maxChars: z.number().int().min(1024).max(24576).optional(),
      waitMs: z.number().int().min(0).max(15000).optional(),
      outputMode: z.enum(["full", "tail", "summary", "errors"]).optional(),
      outputChars: z.number().int().min(256).max(8192).optional(),
    },
    ({ sessionId, afterSeq, maxChars, waitMs, outputMode, outputChars }) => ({
      action: outputMode && outputMode !== "full" ? "terminal.read.compact" : "terminal.read",
      sessionId, afterSeq, maxChars, waitMs, outputMode, outputChars,
    }),
  );

  if (want("interact_with_process")) register(
    "interact_with_process",
    "Desktop-Commander-compatible alias for sending input to a terminal session.",
    "terminal",
    {
      sessionId: terminalSessionIdSchema,
      input: z.string().min(1).max(8192),
      appendNewline: z.boolean().optional(),
    },
    ({ sessionId, input, appendNewline }) => ({
      action: "terminal.write", sessionId, input, appendNewline,
    }),
    { destructiveHint: true },
  );

  if (want("list_sessions")) register(
    "list_sessions",
    "Desktop-Commander-compatible alias for listing terminal sessions.",
    "terminal",
    {},
    () => ({ action: "terminal.list" }),
  );

  if (want("force_terminate")) register(
    "force_terminate",
    "Desktop-Commander-compatible alias for terminal_kill. After root exit, abandons remaining capture without claiming descendants stopped.",
    "terminal",
    { sessionId: terminalSessionIdSchema },
    ({ sessionId }) => ({ action: "terminal.kill", sessionId }),
    { destructiveHint: true },
  );

  return server;
}

async function handleDirectRelay(request: Request, env: Env, user: AuthUser): Promise<Response> {
  const url = new URL(request.url);
  const agentId = url.searchParams.get("agentId") || undefined;
  let body: unknown;
  try { body = await readJson(request); }
  catch (cause) {
    const code = cause instanceof Error && cause.message === "payload_too_large"
      ? "payload_too_large" : "invalid_json";
    return error(code === "payload_too_large" ? 413 : 400, code);
  }
  if (!hasPayload(body)) return error(400, "payload_required");

  const action = typeof body.payload === "object" && body.payload !== null
    ? String((body.payload as any).action ?? "")
    : "";
  if (REMOTE_FULL_OPERATIONS.includes(action)) {
    const publicPayload = body.payload as any;
    if (!agentId || hasFullSessionRequest(body) || Object.keys(publicPayload).some(key => !["action", "input"].includes(key))) {
      return error(400, "full_invalid_remote_input");
    }
    let parsed: ReturnType<typeof parseRemoteFullRequest>, invocation: ReturnType<typeof createAuthorizedFullInvocation>;
    try {
      parsed = parseRemoteFullRequest({ operation: action, input: publicPayload.input });
      invocation = createAuthorizedFullInvocation({ operation: parsed.operation, input: parsed.input }, { accountId: user.id, agentId });
    } catch (cause: any) { return error(400, safeErrorCode(cause?.code) || "full_invalid_remote_input"); }
    const resolved = await resolveAgentForScopes(env, user.id, parsed.requiredScopes as Scope[], agentId);
    if (!resolved.ok) return resolved.response;
    if (resolved.agentId !== agentId) return error(403, "permission_denied");
    return env.RELAY.get(env.RELAY.idFromName(agentId)).fetch(new Request("https://relay.internal/relay", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ payload: invocation }),
    }));
  }
  // No generic Full invocation or session-bound legacy effect is public.
  if (hasFullSessionRequest(body) || hasFullSessionRequest(body.payload) || action.startsWith("full.")) {
    return Response.json(fullUnavailable(), { status: 409 });
  }
  const step = (body.payload as any);
  const readsDesktop = action === "desktop.step" && (
    step?.captureAfter === true ||
    (Array.isArray(step?.actions) && step.actions.some((item: any) =>
      item?.type === "accessibility" && (item.operation === "snapshot" || item.operation === "status")))
  );
  const requestedScopes: Scope[] = readsDesktop
    ? ["desktop_control", "desktop_read"]
    : [scopeForAction(action)];
  const resolved = await resolveAgentForScopes(env, user.id, requestedScopes, agentId);
  if (!resolved.ok) return resolved.response;

  const stub = env.RELAY.get(env.RELAY.idFromName(resolved.agentId));
  return stub.fetch(new Request(request.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Never forward caller-supplied internal envelope metadata.
    body: JSON.stringify({payload:body.payload,monitorAccountId:user.id}),
  }));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/tmp-shot/")) {
      if (request.method !== "GET") return error(405, "method_not_allowed");
      const parts = path.split("/").filter(Boolean);
      if (parts.length !== 3) return error(404, "not_found");

      const agentId = safeDecodeURIComponent(parts[1]);
      const token = parts[2];
      if (agentId === null || !/^[a-z0-9_-]{1,64}$/.test(agentId) || !/^[a-f0-9]{32}$/.test(token)) {
        return error(404, "not_found");
      }

      const stub = env.RELAY.get(env.RELAY.idFromName(agentId));
      return stub.fetch("https://relay.internal/temp-shot/" + token);
    }
    if (path.startsWith("/tmp-artifact/")) {
      if (request.method !== "GET") return error(405, "method_not_allowed");
      const parts = path.split("/").filter(Boolean);
      if (parts.length !== 3) return error(404, "not_found");

      const agentId = safeDecodeURIComponent(parts[1]);
      const token = parts[2];
      if (agentId === null || !/^[a-z0-9_-]{1,64}$/.test(agentId) || !/^[a-f0-9]{32}$/.test(token)) {
        return error(404, "not_found");
      }

      const stub = env.RELAY.get(env.RELAY.idFromName(agentId));
      return stub.fetch("https://relay.internal/temp-artifact/" + token);
    }



    if ((path === "/" || path === "/admin") && env.ASSETS) {
      return Response.redirect(url.origin + "/dashboard/", 302);
    }
    if (path === "/dashboard" && env.ASSETS) {
      return Response.redirect(url.origin + "/dashboard/", 302);
    }
    if (path.startsWith("/dashboard/") && env.ASSETS) {
      const assetPath = path.slice("/dashboard".length) || "/index.html";
      const resolvedPath = assetPath === "/" ? "/" : assetPath;
      return protectBrowserResponse(await env.ASSETS.fetch(new Request(url.origin + resolvedPath, request)), request);
    }

    if (path === "/health") {
      return request.method === "GET"
        ? Response.json({
          status: "ok",
          service: "chat-relay",
          version: SERVICE_VERSION,
          optionalUsageBudget: usageRecordBudget.snapshot(env.USAGE_RECORD_DAILY_BUDGET),
          usageBatch: {
            pending: usageEventBuffer.length,
            maxEvents: USAGE_BATCH_MAX_EVENTS,
            maxPendingEvents: USAGE_BUFFER_MAX_EVENTS,
            delayMs: USAGE_BATCH_DELAY_MS,
            failedEvents: usageDeliveryFailures,
            uncertainEvents: usageDeliveryUncertain,
          },
        })
        : error(405, "method_not_allowed");
    }

    if (path === "/.well-known/openai-apps-challenge") {
      if (request.method !== "GET") return error(405, "method_not_allowed");
      const token = String(env.OPENAI_APPS_CHALLENGE || "").trim();
      if (!token) return error(404, "not_found");
      return new Response(token, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    const oauthSessionUser = path === "/authorize" && request.method === "GET"
      ? await browserSessionUser(request, env)
      : null;
    const oauthTelemetryRequest = path === "/token" && request.method === "POST"
      ? request.clone()
      : null;
    const oauthAuthorizeTelemetryRequest = request.method === "GET" &&
      (path === "/authorize" || path === "/authorize/google/start")
      ? request.clone()
      : null;
    const oauthResponse = await handleOAuth(
      request,
      (registryPath, body) => registryCall(env, registryPath, body),
      env,
      oauthSessionUser,
    );
    if (oauthResponse) {
      if (oauthAuthorizeTelemetryRequest) {
        const action = path === "/authorize"
          ? "connector.oauth.authorize.response"
          : "connector.oauth.google_start.response";
        ctx.waitUntil(recordConnectorAuthEvent(
          env,
          action,
          oauthResponse.status < 400 ? "success" : "failure",
          connectorAuthorizeTelemetry(
            oauthAuthorizeTelemetryRequest,
            oauthResponse,
            Boolean(oauthSessionUser?.id),
          ),
        ));
      }
      if (oauthTelemetryRequest && !oauthResponse.ok) {
        ctx.waitUntil(recordOAuthTokenFailure(
          env,
          oauthTelemetryRequest,
          oauthResponse.clone(),
        ));
      }
      return protectBrowserResponse(oauthResponse, request);
    }

    const authResponse = await handleDeviceAuth(
      request,
      (registryPath, body) => registryCall(env, registryPath, body),
      (authRequest) => authenticateUser(authRequest, env),
      env,
    );
    if (authResponse) {
      if (authResponse.ok && request.method === "POST" &&
          ["/auth/device/token", "/auth/session/revoke", "/auth/logout"].includes(path)) {
        invalidateLocalSecurityCaches();
      }
      return protectBrowserResponse(authResponse, request);
    }

    if (path.startsWith("/admin/")) {
      if (request.method === "GET" && ["/admin/api/overview", "/admin/api/summary"].includes(path)) {
        await flushPendingUsage(env);
      }
      const response = await handleAdmin(request, env);
      if (response.ok && request.method !== "GET" && ADMIN_SECURITY_MUTATION_PATHS.has(path)) {
        invalidateLocalSecurityCaches();
      }
      return protectBrowserResponse(response, request);
    }

    if (path === "/agent") {
      if (request.method !== "GET") return error(405, "method_not_allowed");
      const agentId = url.searchParams.get("agentId");
      if (!agentId) return error(400, "agent_id_required");
      const authorizedAgent = await authenticateAgent(request, env, agentId);
      if (!authorizedAgent) return error(401, "unauthorized");
      // Only authenticated registry ownership crosses this internal boundary.
      const headers = new Headers(request.headers);
      headers.delete("x-relay-agent-owner");
      if (authorizedAgent.ownerUserId) headers.set("x-relay-agent-owner", authorizedAgent.ownerUserId);
      const stub = env.RELAY.get(env.RELAY.idFromName(agentId));
      return stub.fetch(new Request(request, {headers}));
    }

    if (path === "/mcp") {
      const authResult = await authenticateUserResult(request, env);
      const authenticatedUser = authResult.user;
      if (!authenticatedUser) {
        if (bearerToken(request)) {
          ctx.waitUntil(recordConnectorAuthFailure(env, "connector.mcp.auth.failure", {
            status: authResult.response?.status ?? 401,
            reason: authResult.reason ?? "unauthorized",
          }));
        }
        return Response.json(
          { error: "unauthorized" },
          {
            status: 401,
            headers: {
              "WWW-Authenticate": oauthChallenge(url.origin),
              "cache-control": "no-store",
            },
          },
        );
      }

      const user: AuthUser = { ...authenticatedUser };
      const activityContext = await activityContextForRequest(request);
      toolActivityContexts.set(user, {
        ...activityContext,
        executionCtx: ctx,
      });
      // Headers are optimization hints only: MCP still validates the actual
      // JSON-RPC method, tool name, and arguments before invoking a callback.
      // Other MCP clients (no hints) keep the complete tool catalog unless body has tools/call.
      const hintedName = request.headers.get("mcp-name");
      const requestedTool = request.headers.get("mcp-method") === "tools/call"
        && hintedName && /^[a-z][a-z0-9_]{0,79}$/.test(hintedName)
        ? hintedName : activityContext.requestedTool;
      return createMcpHandler(() => createMcpServer(env, user, requestedTool), {
        route: "/mcp",
        responseMode: "json",
      })(request, env, ctx);
    }

    if (path === "/status") {
      if (request.method !== "GET") return error(405, "method_not_allowed");
      return handleStatusRequest({
        request,
        expectedProtocolVersion: AGENT_PROTOCOL_VERSION,
        authenticate: () => authenticateUserResult(request, env),
        resolveAgent: (userId: string) => resolveAgent(env, userId, "read"),
        getAgentAccess: (userId: string, agentId: string) => registryJson(env, "/agent-access", {
          userId,
          agentId,
        }),
        getRelayStatus: (agentId: string) => env.RELAY.get(env.RELAY.idFromName(agentId))
          .fetch("https://relay.internal/status"),
        features: { learn: true },
      });
    }
    if (path === "/relay") {
      if (request.method !== "POST") return error(405, "method_not_allowed");
      if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
        return error(415, "json_required");
      }
      const user = await authenticateUser(request, env);
      if (!user) return error(401, "unauthorized");
      return handleDirectRelay(request, env, user);
    }

    return error(404, "not_found");
  },
};
