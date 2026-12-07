import { DurableObject } from "cloudflare:workers";
import {
  PASSWORD_ITERATIONS,
  derivePasswordHash,
  randomSalt,
  secureEqual,
} from "./auth-crypto";
import { hashToken, newToken, normalizeAgentId } from "./token-utils";

export { hashToken, newToken, normalizeAgentId } from "./token-utils";

export type Scope = "read" | "write" | "terminal" | "process" | "desktop_read" | "desktop_control" | "admin";
export type UserRecord = {
  id: string;
  name: string;
  tokenHash?: string;
  login?: string;
  email?: string;
  googleSub?: string;
  passwordSalt?: string;
  passwordHash?: string;
  passwordIterations?: number;
  admin?: boolean;
  enabled: boolean;
  deletedAt?: string;
  createdAt: string;
};
export type AgentRecord = {
  id: string;
  name: string;
  tokenHash: string;
  ownerUserId?: string;
  enabled: boolean;
  createdAt: string;
  lastSeenAt?: string;
  retiredAt?: string;
};
export type GrantRecord = {
  userId: string;
  agentId: string;
  scopes: string[];
  createdAt: string;
};

type UserSessionRecord = {
  userId: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
};

type AdminSessionRecord = {
  userId: string;
  csrfHash: string;
  createdAt: string;
  expiresAt: string;
};

type DeviceAuthRecord = {
  deviceCodeHash: string;
  userCode: string;
  agentId: string;
  agentName: string;
  status: "pending" | "approved" | "consumed";
  userId?: string;
  createdAt: string;
  expiresAt: string;
};

type LoginAttemptRecord = {
  count: number;
  windowStartedAt: string;
  blockedUntil?: string;
};

type OAuthClientRecord = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: "none";
  createdAt: string;
};

type OAuthCodeRecord = {
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string[];
  resource: string;
  expiresAt: string;
};

type OAuthTokenRecord = {
  tokenHash: string;
  userId: string;
  clientId: string;
  scope: string[];
  resource: string;
  createdAt: string;
  expiresAt: string;
};

type OAuthRefreshReplayRecord = {
  userId: string;
  clientId: string;
  resource: string;
  response: Record<string, string | number>;
  createdAt: string;
  expiresAt: string;
};

type OAuthConsentRecord = {
  userId: string;
  clientFingerprint: string;
  resource: string;
  scope: string[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
};

type GoogleOAuthStateRecord = {
  nonce: string;
  verifier: string;
  continuation?: string;
  createdAt: string;
  expiresAt: string;
};

const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const REMEMBERED_ADMIN_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 5;
const DEVICE_START_WINDOW_MS = 10 * 60 * 1000;
const DEVICE_START_MAX = 30;
const DEVICE_APPROVE_WINDOW_MS = 15 * 60 * 1000;
const DEVICE_APPROVE_MAX = 60;
const OAUTH_ACCESS_TTL_MS = 60 * 60 * 1000;
const OAUTH_REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const OAUTH_CONSENT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const OAUTH_REFRESH_REPLAY_TTL_MS = 5 * 60 * 1000;
const GOOGLE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const OAUTH_REGISTER_WINDOW_MS = 15 * 60 * 1000;
const OAUTH_REGISTER_MAX = 60;
const json = (value: unknown, status = 200) => Response.json(value, { status });
const key = {
  user: (id: string) => `user:${id}`,
  userLogin: (login: string) => `ul:${login}`,
  userEmail: (email: string) => `ue:${email}`,
  userGoogleSub: (sub: string) => `ugs:${sub}`,
  userToken: (hash: string) => `ut:${hash}`,
  userSession: (hash: string) => `us:${hash}`,
  adminSession: (hash: string) => `admin-session:${hash}`,
  agent: (id: string) => `agent:${id}`,
  agentToken: (hash: string) => `at:${hash}`,
  grant: (userId: string, agentId: string) => `grant:${userId}:${agentId}`,
  device: (hash: string) => `device:${hash}`,
  deviceUserCode: (userCode: string) => `device-code:${userCode}`,
  loginAttempt: (login: string) => `login-attempt:${login}`,
  deviceStartRate: (sourceHash: string) => `device-start-rate:${sourceHash}`,
  deviceApproveRate: (sourceHash: string) => `device-approve-rate:${sourceHash}`,
  oauthClient: (clientId: string) => `oauth-client:${clientId}`,
  oauthConsent: (hash: string) => `oauth-consent:${hash}`,
  oauthCode: (hash: string) => `oauth-code:${hash}`,
  oauthAccess: (hash: string) => `oauth-access:${hash}`,
  oauthRefresh: (hash: string) => `oauth-refresh:${hash}`,
  oauthRefreshReplay: (hash: string) => `oauth-refresh-replay:${hash}`,
  googleOAuthState: (state: string) => `google-oauth-state:${state}`,
  oauthRegisterRate: (sourceHash: string) => `oauth-register-rate:${sourceHash}`,
};

function oauthClientFingerprint(client: OAuthClientRecord): string {
  return JSON.stringify({
    clientName: client.clientName,
    redirectUris: [...client.redirectUris].sort(),
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
  });
}

async function oauthConsentKey(userId: string, client: OAuthClientRecord, resource: string): Promise<string> {
  return key.oauthConsent(await hashToken(JSON.stringify({ userId, resource, client: oauthClientFingerprint(client) })));
}

function hasScope(grant: GrantRecord, scope: string): boolean {
  return grant.scopes.includes("*") || grant.scopes.includes(scope);
}

function normalizeLogin(value: string): string {
  const login = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,63}$/.test(login)) {
    throw new Error("invalid_login");
  }
  return login;
}

function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new Error("invalid_email");
  }
  return email;
}

function publicUser(user: UserRecord) {
  return {
    id: user.id,
    name: user.name,
    login: user.login ?? null,
    email: user.email ?? null,
    authProvider: user.googleSub ? "google" : "legacy",
    enabled: user.enabled,
    admin: user.admin === true,
    deletedAt: user.deletedAt ?? null,
    createdAt: user.createdAt,
  };
}

function isExpired(iso: string): boolean {
  return Date.parse(iso) <= Date.now();
}

const STATE_CACHE_TTL_MS = 30_000;
const SECURITY_REVISION_KEY = "security:revision";
const STATE_MUTATION_PATHS = new Set([
  "/bootstrap",
  "/users/create",
  "/agents/create",
  "/grants/upsert",
  "/grants/delete",
  "/users/set-enabled",
  "/users/soft-delete",
  "/users/restore",
  "/users/set-login",
  "/users/set-admin",
  "/agents/set-enabled",
  "/agents/rename",
  "/agents/retire",
  "/google/upsert",
]);
const SECURITY_MUTATION_PATHS = new Set([
  "/bootstrap",
  "/users/create",
  "/agents/create",
  "/grants/upsert",
  "/grants/delete",
  "/users/set-enabled",
  "/users/soft-delete",
  "/users/restore",
  "/users/set-admin",
  "/agents/set-enabled",
  "/agents/retire",
  "/google/upsert",
  "/users/rotate",
  "/agents/rotate",
  "/session/revoke",
  "/sessions/revoke-user",
  "/session/logout-agent",
]);

const CLEANUP_SCHEDULE_PATHS = new Set([
  "/device/start", "/device/lookup", "/device/approve", "/device/exchange", "/oauth/client/register",
  "/oauth/password", "/oauth/google-state/create", "/oauth/code/create", "/oauth/code/exchange",
  "/oauth/refresh/exchange", "/admin-session/create", "/admin-session/create-for-user",
]);

const CLEANUP_RATE_PATHS = new Set([
  "/device/start", "/device/lookup", "/device/approve", "/oauth/client/register",
  "/oauth/password", "/admin-session/create",
]);
const CLEANUP_CURSOR_KEY = "ops:cleanup:cursor:v1";
const CLEANUP_FOLLOWUP_MS = 24 * 60 * 60 * 1000;
type CleanupCursor = {index:number; after?:string; nextExpiry:number|null; rescanAt?:number|null};

export class Registry extends DurableObject {
  private cleanupAlarmAt: number | null = null;
  private cleanupCursorPending = false;
  private cleanupRescanAt: number | null = null;
  // Serialize cleanup and scheduling decisions, not normal auth or MCP reads.
  private cleanupTail: Promise<unknown> = Promise.resolve();
  private stateCache?: { expiresAt: number; data: any };
  private securityRevisionCache: number | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const body = request.method === "GET" ? null : await request.json<any>().catch(() => null);
    if (request.method !== "GET" && STATE_MUTATION_PATHS.has(path)) this.stateCache = undefined;
    if (request.method !== "GET" && SECURITY_MUTATION_PATHS.has(path)) await this.bumpSecurityRevision();

    const response = await this.dispatch(path, body, request.method);
    if (request.method !== "GET" && body && CLEANUP_SCHEDULE_PATHS.has(path) &&
        (response.ok || CLEANUP_RATE_PATHS.has(path))) {
      await this.ensureCleanupAlarm().catch(() => { /* Keep completed auth mutations successful; retry scheduling on the next auth call. */ });
    }
    return response;
  }

  private async dispatch(path: string, body: any, method: string): Promise<Response> {
    switch (path) {
      case "/bootstrap": return this.bootstrap(body);
      case "/users/create": return this.createUser(body);
      case "/users/lookup": return this.lookupGroupUser(body);
      case "/agents/create": return this.createAgent(body);
      case "/grants/upsert": return this.upsertGrant(body);
      case "/grants/delete": return this.deleteGrant(body);
      case "/users/set-enabled": return this.setUserEnabled(body);
      case "/users/soft-delete": return this.softDeleteUser(body);
      case "/users/restore": return this.restoreUser(body);
      case "/users/set-login": return this.setUserLogin(body);
      case "/agents/set-enabled": return this.setAgentEnabled(body);
      case "/agents/rename": return this.renameAgent(body);
      case "/agents/retire": return this.retireAgent(body);
      case "/users/rotate": return this.rotateUser(body);
      case "/agents/rotate": return this.rotateAgent(body);
      case "/device/start": return this.startDevice(body);
      case "/device/lookup": return this.lookupDevice(body);
      case "/device/approve": return this.approveDevice(body);
      case "/device/exchange": return this.exchangeDevice(body);
      case "/oauth/client/register": return this.registerOAuthClient(body);
      case "/oauth/client/get": return this.getOAuthClient(body);
      case "/oauth/client/authorized": return this.oauthClientAuthorized(body);
      case "/oauth/password": return this.oauthPassword(body);
      case "/google/upsert": return this.upsertGoogleUser(body);
      case "/oauth/google-state/create": return this.createGoogleOAuthState(body);
      case "/oauth/google-state/consume": return this.consumeGoogleOAuthState(body);
      case "/oauth/code/create": return this.createOAuthCode(body);
      case "/oauth/code/exchange": return this.exchangeOAuthCode(body);
      case "/oauth/refresh/exchange": return this.exchangeOAuthRefresh(body);
      case "/session/revoke": return this.revokeSession(body);
      case "/admin-session/create": return this.createAdminSession(body);
      case "/admin-session/create-for-user": return this.createAdminSessionForUser(body);
      case "/admin-session/auth": return this.authAdminSession(body);
      case "/admin-session/refresh-csrf": return this.refreshAdminSessionCsrf(body);
      case "/admin-session/revoke": return this.revokeAdminSession(body);
      case "/admin-session/revoke-user": return this.revokeAdminUserSessions(body);
      case "/users/set-admin": return this.setUserAdmin(body);
      case "/sessions/list": return this.listSessions(body);
      case "/sessions/revoke-user": return this.revokeUserSessions(body);
      case "/session/logout-agent": return this.logoutAgent(body);
      case "/security/revision": return method === "GET" ? this.securityRevision() : json({ error: "method_not_allowed" }, 405);
      case "/auth/user": return this.authUser(body);
      case "/auth/agent": return this.authAgent(body);
      case "/agent-access": return this.agentAccess(body);
      case "/resolve": return this.resolveAgent(body);
      case "/list-agents": return this.listAgents(body);
      case "/ops/cleanup": return json({ ok: true, ...(await this.cleanupExpiredAuthArtifacts(body?.limit)) });
      case "/ops/status": return json({ ok: true, lastCleanup: (await this.ctx.storage.get("ops:cleanup:last")) ?? null });
      case "/state": return this.state();
      default: return json({ error: "not_found" }, 404);
    }
  }

  private async readSecurityRevision(): Promise<number> {
    if (this.securityRevisionCache !== null) return this.securityRevisionCache;
    const value = await this.ctx.storage.get<number>(SECURITY_REVISION_KEY);
    const revision = Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
    this.securityRevisionCache = revision;
    return revision;
  }

  private async bumpSecurityRevision(): Promise<number> {
    const next = await this.ctx.storage.transaction(async (txn) => {
      const current = await txn.get<number>(SECURITY_REVISION_KEY);
      const value = (Number.isSafeInteger(current) && Number(current) >= 0 ? Number(current) : 0) + 1;
      await txn.put(SECURITY_REVISION_KEY, value);
      return value;
    });
    this.securityRevisionCache = next;
    return next;
  }

  private async securityRevision(): Promise<Response> {
    return json({ ok: true, revision: await this.readSecurityRevision() });
  }

  private async bootstrap(body: any): Promise<Response> {
    const existing = await this.ctx.storage.get<UserRecord>(key.user("owner"));
    if (existing) {
      let migratedOwner = false;
      if (existing.admin !== true) {
        existing.admin = true;
        await this.ctx.storage.put(key.user(existing.id), existing);
        migratedOwner = true;
      }
      const requestedAgentId = normalizeAgentId(String(body?.agentId || "default"));
      const existingAgent = await this.ctx.storage.get<AgentRecord>(key.agent(requestedAgentId));
      if (existingAgent && !existingAgent.ownerUserId) {
        existingAgent.ownerUserId = existing.id;
        await this.ctx.storage.put(key.agent(existingAgent.id), existingAgent);
        migratedOwner = true;
      }
      return json({ ok: true, alreadyBootstrapped: true, migratedOwner });
    }

    if (!body?.userTokenHash || !body?.agentTokenHash) {
      return json({ error: "bootstrap_tokens_required" }, 400);
    }

    const now = new Date().toISOString();
    const user: UserRecord = {
      id: "owner",
      name: body.userName || "Owner",
      tokenHash: body.userTokenHash,
      enabled: true,
      admin: true,
      createdAt: now,
    };
    const agent: AgentRecord = {
      id: normalizeAgentId(body.agentId || "default"),
      name: body.agentName || "Default PC",
      tokenHash: body.agentTokenHash,
      ownerUserId: user.id,
      enabled: true,
      createdAt: now,
    };
    const grant: GrantRecord = {
      userId: user.id,
      agentId: agent.id,
      scopes: ["*"],
      createdAt: now,
    };

    await this.ctx.storage.put({
      [key.user(user.id)]: user,
      [key.userToken(String(body.userTokenHash))]: user.id,
      [key.agent(agent.id)]: agent,
      [key.agentToken(agent.tokenHash)]: agent.id,
      [key.grant(user.id, agent.id)]: grant,
    });
    return json({ ok: true, user: { id: user.id, name: user.name }, agent: { id: agent.id, name: agent.name } });
  }

  private async lookupGroupUser(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    if (!/^[a-zA-Z0-9._:-]{2,160}$/.test(userId)) return json({ error: "invalid_user" }, 400);
    const user = await this.ctx.storage.get<UserRecord>(key.user(userId));
    if (!user || !user.enabled || user.deletedAt) return json({ error: "user_unavailable" }, 404);
    return json({ ok: true, user: { id: user.id, name: user.name } });
  }

  private async createUser(body: any): Promise<Response> {
    if (!body?.id || !body?.name || !body?.tokenHash) return json({ error: "invalid_user" }, 400);
    const id = String(body.id);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return json({ error: "invalid_user_id" }, 400);
    if (await this.ctx.storage.get(key.user(id))) return json({ error: "user_exists" }, 409);

    const user: UserRecord = {
      id,
      name: String(body.name).slice(0, 120),
      tokenHash: String(body.tokenHash),
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    await this.ctx.storage.put({
      [key.user(id)]: user,
      [key.userToken(String(body.tokenHash))]: id,
    });
    return json({ ok: true, user: { id: user.id, name: user.name, enabled: user.enabled } }, 201);
  }

  private async createAgent(body: any): Promise<Response> {
    if (!body?.id || !body?.name || !body?.tokenHash) return json({ error: "invalid_agent" }, 400);
    let id: string;
    try { id = normalizeAgentId(String(body.id)); }
    catch { return json({ error: "invalid_agent_id" }, 400); }
    if (await this.ctx.storage.get(key.agent(id))) return json({ error: "agent_exists" }, 409);
    const ownerUserId = body?.ownerUserId ? String(body.ownerUserId) : undefined;
    if (ownerUserId && !(await this.ctx.storage.get<UserRecord>(key.user(ownerUserId)))) {
      return json({ error: "owner_not_found" }, 404);
    }

    const agent: AgentRecord = {
      id,
      name: String(body.name).slice(0, 120),
      tokenHash: String(body.tokenHash),
      ownerUserId,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    await this.ctx.storage.put({
      [key.agent(id)]: agent,
      [key.agentToken(agent.tokenHash)]: id,
    });
    return json({
      ok: true,
      agent: {
        id: agent.id,
        name: agent.name,
        ownerUserId: agent.ownerUserId ?? null,
        enabled: agent.enabled,
        retiredAt: agent.retiredAt ?? null,
      },
    }, 201);
  }

  private async upsertGrant(body: any): Promise<Response> {
    if (!body?.userId || !body?.agentId || !Array.isArray(body?.scopes)) {
      return json({ error: "invalid_grant" }, 400);
    }
    const [user, agent] = await Promise.all([
      this.ctx.storage.get<UserRecord>(key.user(String(body.userId))),
      this.ctx.storage.get<AgentRecord>(key.agent(String(body.agentId))),
    ]);
    if (!user || !agent) return json({ error: "principal_not_found" }, 404);

    const allowed = new Set(["*", "read", "write", "terminal", "process", "desktop_read", "desktop_control", "admin"]);
    const scopes = [...new Set<string>(body.scopes.map(String))].filter((scope) => allowed.has(scope));
    if (scopes.length === 0) return json({ error: "scopes_required" }, 400);

    const grant: GrantRecord = {
      userId: user.id,
      agentId: agent.id,
      scopes,
      createdAt: new Date().toISOString(),
    };
    await this.ctx.storage.put(key.grant(user.id, agent.id), grant);
    return json({ ok: true, grant });
  }

  private async deleteGrant(body: any): Promise<Response> {
    if (!body?.userId || !body?.agentId) return json({ error: "invalid_grant" }, 400);
    await this.ctx.storage.delete(key.grant(String(body.userId), String(body.agentId)));
    return json({ ok: true });
  }

  private async setUserEnabled(body: any): Promise<Response> {
    const id = String(body?.userId ?? "");
    const user = await this.ctx.storage.get<UserRecord>(key.user(id));
    if (!user) return json({ error: "user_not_found" }, 404);
    user.enabled = Boolean(body.enabled);
    await this.ctx.storage.put(key.user(id), user);
    return json({ ok: true, user: { id: user.id, name: user.name, enabled: user.enabled } });
  }

  private async softDeleteUser(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const user = await this.ctx.storage.get<UserRecord>(key.user(userId));
    if (!user) return json({ error: "user_not_found" }, 404);
    if (!user.deletedAt) user.deletedAt = new Date().toISOString();
    user.enabled = false;
    await this.ctx.storage.put(key.user(user.id), user);
    const revoked = await this.revokeAllUserAccess(user);
    return json({ ok: true, user: publicUser(user), revoked });
  }

  private async restoreUser(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const user = await this.ctx.storage.get<UserRecord>(key.user(userId));
    if (!user) return json({ error: "user_not_found" }, 404);
    user.enabled = true;
    delete user.deletedAt;
    const writes: Record<string, unknown> = { [key.user(user.id)]: user };
    if (user.tokenHash) writes[key.userToken(user.tokenHash)] = user.id;
    await this.ctx.storage.put(writes);
    return json({ ok: true, user: publicUser(user) });
  }

  private async setUserLogin(body: any): Promise<Response> {
    const id = String(body?.userId ?? "");
    const password = String(body?.password ?? "");
    if (!id || password.length < 8 || password.length > 128) {
      return json({ error: "invalid_credentials" }, 400);
    }

    let login: string;
    try { login = normalizeLogin(String(body?.login ?? "")); }
    catch { return json({ error: "invalid_login" }, 400); }

    const user = await this.ctx.storage.get<UserRecord>(key.user(id));
    if (!user) return json({ error: "user_not_found" }, 404);

    const existingUserId = await this.ctx.storage.get<string>(key.userLogin(login));
    if (existingUserId && existingUserId !== user.id) {
      return json({ error: "login_exists" }, 409);
    }

    const previousLogin = user.login;
    const salt = randomSalt();
    user.login = login;
    user.passwordSalt = salt;
    user.passwordHash = await derivePasswordHash(password, salt, PASSWORD_ITERATIONS);
    user.passwordIterations = PASSWORD_ITERATIONS;

    if (previousLogin && previousLogin !== login) {
      const previousOwner = await this.ctx.storage.get<string>(key.userLogin(previousLogin));
      if (previousOwner === user.id) await this.ctx.storage.delete(key.userLogin(previousLogin));
    }

    await this.ctx.storage.put({
      [key.user(user.id)]: user,
      [key.userLogin(login)]: user.id,
    });
    await this.ctx.storage.delete(key.loginAttempt(login));
    return json({ ok: true, user: publicUser(user) });
  }
  private async setAgentEnabled(body: any): Promise<Response> {
    const id = String(body?.agentId ?? "");
    const agent = await this.ctx.storage.get<AgentRecord>(key.agent(id));
    if (!agent) return json({ error: "agent_not_found" }, 404);
    const enabled = Boolean(body.enabled);
    if (enabled && agent.retiredAt) {
      return json({
        error: "reauthorization_required",
        agent: { id: agent.id, name: agent.name, retiredAt: agent.retiredAt },
      }, 409);
    }
    agent.enabled = enabled;
    await this.ctx.storage.put(key.agent(id), agent);
    return json({
      ok: true,
      agent: {
        id: agent.id,
        name: agent.name,
        ownerUserId: agent.ownerUserId ?? null,
        enabled: agent.enabled,
        retiredAt: agent.retiredAt ?? null,
      },
    });
  }

  private async renameAgent(body: any): Promise<Response> {
    const id = String(body?.agentId ?? "");
    const name = String(body?.name ?? "").trim();
    if (!id || !name || name.length > 120) return json({ error: "invalid_agent_name" }, 400);
    const agent = await this.ctx.storage.get<AgentRecord>(key.agent(id));
    if (!agent) return json({ error: "agent_not_found" }, 404);
    const expectedOwnerUserId = body?.expectedOwnerUserId ? String(body.expectedOwnerUserId) : "";
    if (expectedOwnerUserId && agent.ownerUserId !== expectedOwnerUserId) {
      return json({ error: "owner_mismatch" }, 409);
    }
    agent.name = name;
    await this.ctx.storage.put(key.agent(id), agent);
    return json({
      ok: true,
      agent: {
        id: agent.id,
        name: agent.name,
        ownerUserId: agent.ownerUserId ?? null,
        enabled: agent.enabled,
        retiredAt: agent.retiredAt ?? null,
      },
    });
  }

  private async retireAgent(body: any): Promise<Response> {
    const id = String(body?.agentId ?? "");
    if (!id) return json({ error: "agent_id_required" }, 400);
    const agent = await this.ctx.storage.get<AgentRecord>(key.agent(id));
    if (!agent) return json({ error: "agent_not_found" }, 404);
    const expectedOwnerUserId = body?.expectedOwnerUserId ? String(body.expectedOwnerUserId) : "";
    if (expectedOwnerUserId && agent.ownerUserId !== expectedOwnerUserId) {
      return json({ error: "owner_mismatch" }, 409);
    }

    await this.ctx.storage.delete(key.agentToken(agent.tokenHash));
    agent.tokenHash = await hashToken(newToken("retired"));
    agent.enabled = false;
    agent.retiredAt = agent.retiredAt ?? new Date().toISOString();
    await this.ctx.storage.put(key.agent(id), agent);
    return json({
      ok: true,
      agent: {
        id: agent.id,
        name: agent.name,
        ownerUserId: agent.ownerUserId ?? null,
        enabled: false,
        retiredAt: agent.retiredAt,
        reauthorizationRequired: true,
      },
    });
  }
  private async rotateUser(body: any): Promise<Response> {
    const id = String(body?.userId ?? "");
    const tokenHash = String(body?.tokenHash ?? "");
    if (!id || !tokenHash) return json({ error: "invalid_rotation" }, 400);
    const user = await this.ctx.storage.get<UserRecord>(key.user(id));
    if (!user) return json({ error: "user_not_found" }, 404);
    if (user.tokenHash) await this.ctx.storage.delete(key.userToken(user.tokenHash));
    user.tokenHash = tokenHash;
    await this.ctx.storage.put({
      [key.user(id)]: user,
      [key.userToken(tokenHash)]: id,
    });
    return json({ ok: true, user: { id: user.id, name: user.name, enabled: user.enabled } });
  }

  private async rotateAgent(body: any): Promise<Response> {
    const id = String(body?.agentId ?? "");
    const tokenHash = String(body?.tokenHash ?? "");
    if (!id || !tokenHash) return json({ error: "invalid_rotation" }, 400);
    const agent = await this.ctx.storage.get<AgentRecord>(key.agent(id));
    if (!agent) return json({ error: "agent_not_found" }, 404);
    await this.ctx.storage.delete(key.agentToken(agent.tokenHash));
    agent.tokenHash = tokenHash;
    agent.enabled = true;
    delete agent.retiredAt;
    await this.ctx.storage.put({
      [key.agent(id)]: agent,
      [key.agentToken(tokenHash)]: id,
    });
    return json({ ok: true, agent: { id: agent.id, name: agent.name, enabled: agent.enabled } });
  }

  private async consumeRateLimit(
    storageKey: string,
    limit: number,
    windowMs: number,
  ): Promise<boolean> {
    const now = Date.now();
    const current = await this.ctx.storage.get<LoginAttemptRecord>(storageKey);
    const record: LoginAttemptRecord = !current ||
      now - Date.parse(current.windowStartedAt) > windowMs
      ? { count: 1, windowStartedAt: new Date(now).toISOString() }
      : { ...current, count: current.count + 1 };

    if (record.count > limit) return false;
    await this.ctx.storage.put(storageKey, record);
    return true;
  }

  // Schedule housekeeping only for auth operations that can create expiring
  // records; normal MCP calls and authorization reads never touch the alarm.
  private serializeCleanup<T>(work: () => Promise<T>): Promise<T> {
    const result = this.cleanupTail.then(work);
    this.cleanupTail = result.catch(() => {});
    return result;
  }

  private ensureCleanupAlarm() {
    return this.serializeCleanup(async () => {
      const now = Date.now();
      const next = now + CLEANUP_FOLLOWUP_MS;
      if (this.cleanupAlarmAt !== null && this.cleanupAlarmAt <= next && this.cleanupAlarmAt > now &&
          (!this.cleanupCursorPending || (this.cleanupRescanAt !== null && this.cleanupRescanAt <= next))) return;
      const outcome = await this.ctx.storage.transaction(async txn => {
        const cursor = await txn.get<CleanupCursor>(CLEANUP_CURSOR_KEY);
        // A new record might sort BEFORE a persisted scan cursor. Remember a
        // follow-up even if the continuation alarm is already much earlier.
        const rescanAt = cursor ? Math.min(cursor.rescanAt ?? next, next) : null;
        if (cursor && cursor.rescanAt !== rescanAt) await txn.put(CLEANUP_CURSOR_KEY, {...cursor, rescanAt});
        const existing = await txn.getAlarm();
        const alarmAt = existing === null || existing > next ? next : existing;
        if (existing !== alarmAt) await txn.setAlarm(alarmAt);
        return {alarmAt, pending:!!cursor, rescanAt};
      });
      this.cleanupAlarmAt = outcome.alarmAt;
      this.cleanupCursorPending = outcome.pending;
      this.cleanupRescanAt = outcome.rescanAt;
    });
  }

  async alarm(): Promise<void> {
    await this.cleanupExpiredAuthArtifacts();
  }

  private cleanupExpiredAuthArtifacts(limitValue: unknown = 250) {
    return this.serializeCleanup(() => this.runAuthCleanup(limitValue));
  }

  private async runAuthCleanup(limitValue: unknown) {
    const maxDeletes = Math.min(1000, Math.max(1, Math.floor(Number(limitValue) || 250)));
    const now = Date.now();
    const sources = [
      { prefix: "device:", device: true, rateMs: 0 },
      ...["us:", "admin-session:", "oauth-consent:", "oauth-code:", "oauth-access:",
        "oauth-refresh:", "oauth-refresh-replay:", "google-oauth-state:"].map(prefix => ({prefix, device:false, rateMs:0})),
      { prefix:"login-attempt:", device:false, rateMs:LOGIN_WINDOW_MS },
      { prefix:"device-start-rate:", device:false, rateMs:DEVICE_START_WINDOW_MS },
      { prefix:"device-approve-rate:", device:false, rateMs:DEVICE_APPROVE_WINDOW_MS },
      { prefix:"oauth-register-rate:", device:false, rateMs:OAUTH_REGISTER_WINDOW_MS },
    ];
    const cursorKey = CLEANUP_CURSOR_KEY;
    const outcome = await this.ctx.storage.transaction(async txn => {
      // Continue after the last inspected key, including live rows. This
      // prevents the first page of active sessions starving later expired ones.
      const cursor = await txn.get<CleanupCursor>(cursorKey);
      let index = cursor?.index ?? 0;
      let after = cursor?.after;
      let nextExpiry = cursor?.nextExpiry ?? null;
      // A pre-upgrade cursor did not track writes behind it; do one conservative rescan.
      const rescanAt = cursor && cursor.rescanAt === undefined ? now + CLEANUP_FOLLOWUP_MS : cursor?.rescanAt ?? null;
      let scanned = 0, deletedRecords = 0;
      const keys: string[] = [];
      const maxScan = 512;
      while (index < sources.length && scanned < maxScan && deletedRecords < maxDeletes) {
        const source = sources[index];
        const limit = Math.min(128, maxScan - scanned);
        const records = await txn.list<any>({prefix:source.prefix, limit, ...(after ? {startAfter:after} : {})});
        let processed = 0;
        for (const [storageKey, record] of records) {
          if (deletedRecords >= maxDeletes) break;
          scanned++; processed++; after = storageKey;
          const windowEnd = source.rateMs ? Date.parse(String(record?.windowStartedAt)) + source.rateMs : NaN;
          const blocked = source.rateMs && record?.blockedUntil ? Date.parse(String(record.blockedUntil)) : NaN;
          const expiry = source.rateMs
            ? (Number.isFinite(blocked) ? Math.max(windowEnd, blocked) : windowEnd)
            : Date.parse(String(record?.expiresAt ?? ""));
          if (!Number.isFinite(expiry)) continue; // never remove non-expiring/unknown records
          if (expiry > now) {
            nextExpiry = nextExpiry === null ? expiry : Math.min(nextExpiry, expiry);
            continue;
          }
          keys.push(storageKey);
          if (source.device && record.userCode) {
            const alias = key.deviceUserCode(String(record.userCode));
            if (await txn.get(alias) === storageKey.slice(source.prefix.length)) keys.push(alias);
          }
          deletedRecords++;
        }
        if (processed === records.size && records.size < limit) { index++; after = undefined; }
      }
      const unique = [...new Set(keys)];
      for (let i = 0; i < unique.length; i += 128) await txn.delete(unique.slice(i, i + 128));
      const incomplete = index < sources.length;
      const deadline = nextExpiry === null ? rescanAt : rescanAt === null ? nextExpiry : Math.min(nextExpiry, rescanAt);
      const next = incomplete ? now + 60_000 : deadline === null ? null : Math.max(now + 60 * 60 * 1000, deadline);
      if (incomplete) await txn.put(cursorKey, {index, after, nextExpiry, rescanAt});
      else await txn.delete(cursorKey);
      if (next === null) await txn.deleteAlarm();
      else await txn.setAlarm(next);
      const status = {ranAt:new Date(now).toISOString(), scanned, deletedRecords, deletedKeys:unique.length, maxDeletes, bounded:true, incomplete};
      await txn.put("ops:cleanup:last", status);
      return {status, next, rescanAt};
    });
    this.cleanupAlarmAt = outcome.next;
    this.cleanupCursorPending = outcome.status.incomplete;
    this.cleanupRescanAt = outcome.status.incomplete ? outcome.rescanAt : null;
    return outcome.status;
  }

  private async startDevice(body: any): Promise<Response> {
    const deviceCodeHash = String(body?.deviceCodeHash ?? "");
    const userCode = String(body?.userCode ?? "").trim().toUpperCase();
    const agentName = String(body?.agentName ?? "").trim().slice(0, 120);
    const expiresAt = String(body?.expiresAt ?? "");
    const sourceHash = String(body?.sourceHash ?? "unknown").slice(0, 128);
    if (!deviceCodeHash || !userCode || !agentName || !expiresAt || isExpired(expiresAt)) {
      return json({ error: "invalid_device_request" }, 400);
    }

    let agentId: string;
    try { agentId = normalizeAgentId(String(body?.agentId ?? "")); }
    catch { return json({ error: "invalid_agent_id" }, 400); }

    if (!(await this.consumeRateLimit(
      key.deviceStartRate(sourceHash),
      DEVICE_START_MAX,
      DEVICE_START_WINDOW_MS,
    ))) {
      return json({ error: "rate_limited" }, 429);
    }
    if (await this.ctx.storage.get(key.deviceUserCode(userCode))) {
      return json({ error: "user_code_collision" }, 409);
    }

    const record: DeviceAuthRecord = {
      deviceCodeHash,
      userCode,
      agentId,
      agentName,
      status: "pending",
      createdAt: new Date().toISOString(),
      expiresAt,
    };

    await this.ctx.storage.put({
      [key.device(deviceCodeHash)]: record,
      [key.deviceUserCode(userCode)]: deviceCodeHash,
    });
    return json({ ok: true });
  }

  private async loginBlocked(login: string): Promise<boolean> {
    const attempt = await this.ctx.storage.get<LoginAttemptRecord>(key.loginAttempt(login));
    if (!attempt) return false;
    if (attempt.blockedUntil && Date.parse(attempt.blockedUntil) > Date.now()) return true;
    if (Date.now() - Date.parse(attempt.windowStartedAt) > LOGIN_WINDOW_MS) {
      await this.ctx.storage.delete(key.loginAttempt(login));
      return false;
    }
    return false;
  }

  private async recordLoginFailure(login: string): Promise<void> {
    const current = await this.ctx.storage.get<LoginAttemptRecord>(key.loginAttempt(login));
    const now = Date.now();
    const record: LoginAttemptRecord = !current || now - Date.parse(current.windowStartedAt) > LOGIN_WINDOW_MS
      ? { count: 1, windowStartedAt: new Date(now).toISOString() }
      : { ...current, count: current.count + 1 };
    if (record.count >= LOGIN_MAX_FAILURES) {
      record.blockedUntil = new Date(now + LOGIN_WINDOW_MS).toISOString();
    }
    await this.ctx.storage.put(key.loginAttempt(login), record);
  }

  private async pendingDevice(userCode: string): Promise<DeviceAuthRecord | Response> {
    const deviceCodeHash = await this.ctx.storage.get<string>(key.deviceUserCode(userCode));
    if (!deviceCodeHash) return json({ error: "device_code_not_found" }, 404);
    const device = await this.ctx.storage.get<DeviceAuthRecord>(key.device(deviceCodeHash));
    if (!device || isExpired(device.expiresAt)) {
      await this.ctx.storage.delete([key.device(deviceCodeHash), key.deviceUserCode(userCode)]);
      return json({ error: "device_code_expired" }, 410);
    }
    if (device.status !== "pending") return json({ error: "device_code_already_used" }, 409);
    return device;
  }

  private async lookupDevice(body: any): Promise<Response> {
    const sourceHash = String(body?.sourceHash ?? "unknown").slice(0, 128);
    if (!(await this.consumeRateLimit(key.deviceApproveRate(sourceHash), DEVICE_APPROVE_MAX, DEVICE_APPROVE_WINDOW_MS))) {
      return json({ error: "rate_limited" }, 429);
    }
    const device = await this.pendingDevice(String(body?.userCode ?? "").trim().toUpperCase());
    return device instanceof Response ? device : json({ ok: true });
  }

  private async approveDevice(body: any): Promise<Response> {
    const userCode = String(body?.userCode ?? "").trim().toUpperCase();
    const sourceHash = String(body?.sourceHash ?? "unknown").slice(0, 128);
    if (!(await this.consumeRateLimit(key.deviceApproveRate(sourceHash), DEVICE_APPROVE_MAX, DEVICE_APPROVE_WINDOW_MS))) {
      return json({ error: "rate_limited" }, 429);
    }
    const device = await this.pendingDevice(userCode);
    if (device instanceof Response) return device;
    // This internal endpoint is called only after Google validates the identity.
    const user = await this.ctx.storage.get<UserRecord>(key.user(String(body?.userId ?? "")));
    if (!user?.enabled || user.deletedAt || !user.googleSub) return json({ error: "account_unavailable" }, 403);
    device.status = "approved";
    device.userId = user.id;
    await this.ctx.storage.put(key.device(device.deviceCodeHash), device);
    return json({ ok: true, user: publicUser(user), agent: { id: device.agentId, name: device.agentName } });
  }

  private async exchangeDevice(body: any): Promise<Response> {
    const deviceCodeHash = String(body?.deviceCodeHash ?? "");
    if (!deviceCodeHash) return json({ error: "device_code_required" }, 400);

    // Pending device polls must stay cheap. Re-read all authority inside the
    // transaction after the asynchronous token hashing has finished.
    const deviceKey = key.device(deviceCodeHash);
    const initial = await this.ctx.storage.get<DeviceAuthRecord>(deviceKey);
    if (!initial) return json({ error: "invalid_device_code" }, 400);
    if (isExpired(initial.expiresAt)) {
      await this.ctx.storage.delete([deviceKey, key.deviceUserCode(initial.userCode)]);
      return json({ error: "expired_token" }, 400);
    }
    if (initial.status === "pending") return json({ error: "authorization_pending" }, 428);
    if (initial.status === "consumed" || !initial.userId) return json({ error: "invalid_grant" }, 400);

    const agentToken = newToken("agt");
    const userToken = newToken("usr");
    const [agentTokenHash, userTokenHash] = await Promise.all([hashToken(agentToken), hashToken(userToken)]);
    const result = await this.ctx.storage.transaction(async txn => {
      const device = await txn.get<DeviceAuthRecord>(deviceKey);
      if (!device) return { response: json({ error: "invalid_device_code" }, 400) };
      if (isExpired(device.expiresAt)) {
        await txn.delete([deviceKey, key.deviceUserCode(device.userCode)]);
        return { response: json({ error: "expired_token" }, 400) };
      }
      if (device.status === "pending") return { response: json({ error: "authorization_pending" }, 428) };
      if (device.status === "consumed" || !device.userId) return { response: json({ error: "invalid_grant" }, 400) };

      const user = await txn.get<UserRecord>(key.user(device.userId));
      if (!user?.enabled || user.deletedAt || !user.googleSub) return { response: json({ error: "account_unavailable" }, 403) };
      let agentId = device.agentId;
      let agent = await txn.get<AgentRecord>(key.agent(agentId));
      if (agent && agent.ownerUserId !== user.id) {
        agentId = `${agentId.slice(0, 54)}-${crypto.randomUUID().slice(0, 8)}`;
        agent = await txn.get<AgentRecord>(key.agent(agentId));
        if (agent) return { response: json({ error: "agent_id_collision" }, 409) };
      }
      let grant = await txn.get<GrantRecord>(key.grant(user.id, agentId));
      const now = new Date().toISOString();
      if (agent) {
        await txn.delete(key.agentToken(agent.tokenHash));
        agent.tokenHash = agentTokenHash;
        agent.enabled = true;
        delete agent.retiredAt;
      } else {
        agent = { id: agentId, name: device.agentName, tokenHash: agentTokenHash,
          ownerUserId: user.id, enabled: true, createdAt: now };
      }
      await txn.put({
        [key.agent(agent.id)]: agent,
        [key.agentToken(agent.tokenHash)]: agent.id,
      });
      if (!grant || grant.agentId !== agent.id) {
        grant = { userId: user.id, agentId: agent.id, scopes: ["*"], createdAt: now };
        await txn.put(key.grant(user.id, agent.id), grant);
      }
      const session: UserSessionRecord = {
        userId: user.id, tokenHash: userTokenHash, createdAt: now,
        expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
      };
      await txn.put(key.userSession(userTokenHash), session);
      await txn.delete([deviceKey, key.deviceUserCode(device.userCode)]);
      const current = await txn.get<number>(SECURITY_REVISION_KEY);
      const revision = (Number.isSafeInteger(current) && Number(current) >= 0 ? Number(current) : 0) + 1;
      await txn.put(SECURITY_REVISION_KEY, revision);
      return { revision, response: json({
        ok: true, user: publicUser(user), userToken, userTokenExpiresAt: session.expiresAt,
        agent: { id: agent.id, name: agent.name }, agentToken,
      }) };
    });
    if (result.revision !== undefined) {
      this.stateCache = undefined;
      this.securityRevisionCache = Math.max(this.securityRevisionCache ?? 0, result.revision);
    }
    return result.response;
  }

  private async registerOAuthClient(body: any): Promise<Response> {
    const clientId = String(body?.clientId ?? "");
    const clientName = String(body?.clientName ?? "ChatGPT MCP").slice(0, 120);
    const redirectUris = Array.isArray(body?.redirectUris)
      ? body.redirectUris.map(String)
      : [];
    const sourceHash = String(body?.sourceHash ?? "unknown").slice(0, 128);

    if (!clientId || redirectUris.length === 0 || redirectUris.length > 20) {
      return json({ error: "invalid_client_metadata" }, 400);
    }
    if (!(await this.consumeRateLimit(
      key.oauthRegisterRate(sourceHash),
      OAUTH_REGISTER_MAX,
      OAUTH_REGISTER_WINDOW_MS,
    ))) {
      return json({ error: "rate_limited" }, 429);
    }
    if (await this.ctx.storage.get(key.oauthClient(clientId))) {
      return json({ error: "client_exists" }, 409);
    }

    const client: OAuthClientRecord = {
      clientId,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod: "none",
      createdAt: new Date().toISOString(),
    };
    await this.ctx.storage.put(key.oauthClient(clientId), client);
    return json({ ok: true, client }, 201);
  }

  private async getOAuthClient(body: any): Promise<Response> {
    const clientId = String(body?.clientId ?? "");
    if (!clientId) return json({ error: "invalid_client" }, 400);

    const client = await this.ctx.storage.get<OAuthClientRecord>(
      key.oauthClient(clientId),
    );
    if (!client) return json({ error: "invalid_client" }, 404);
    return json({ ok: true, client });
  }

  private async oauthClientAuthorized(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const clientId = String(body?.clientId ?? "");
    const resource = String(body?.resource ?? "");
    const requestedScope = Array.isArray(body?.scope) ? body.scope.map(String) : [];
    if (!userId || !clientId || !resource) return json({ error: "invalid_request" }, 400);

    const client = await this.ctx.storage.get<OAuthClientRecord>(key.oauthClient(clientId));
    if (!client) return json({ error: "invalid_client" }, 404);

    const consentKey = await oauthConsentKey(userId, client, resource);
    const consent = await this.ctx.storage.get<OAuthConsentRecord>(consentKey);
    if (consent && !isExpired(consent.expiresAt) && requestedScope.every((scope: string) => consent.scope.includes(scope))) {
      return json({ ok: true, authorized: true, remembered: true });
    }
    if (consent && isExpired(consent.expiresAt)) await this.ctx.storage.delete(consentKey);

    await this.migrateOAuthAuthorizationIndex();
    const index = await this.ctx.storage.get<Record<string, string>>(this.oauthAuthorizationKey(userId, clientId, resource));
    const tokenKeys = [...new Set(Object.values(index || {}))];
    const records = tokenKeys.length
      ? await this.ctx.storage.get<OAuthTokenRecord>(tokenKeys)
      : new Map<string, OAuthTokenRecord>();
    for (const tokenKey of tokenKeys) {
      const record = records.get(tokenKey);
      if (record && record.userId === userId && record.clientId === clientId && record.resource === resource &&
          !isExpired(record.expiresAt) && requestedScope.every((scope: string) => record.scope.includes(scope))) {
        return json({ ok: true, authorized: true });
      }
    }
    return json({ ok: true, authorized: false });
  }

  private oauthAuthorizationKey(userId: string, clientId: string, resource: string) {
    return "oauth-authorized:" + JSON.stringify([userId, clientId, resource]);
  }

  private async indexOAuthToken(tokenKey: string, record: OAuthTokenRecord) {
    const indexKey = this.oauthAuthorizationKey(record.userId, record.clientId, record.resource);
    await this.ctx.storage.transaction(async txn => {
      const index = await txn.get<Record<string, string>>(indexKey) || {};
      const scopeKey = JSON.stringify([
        tokenKey.startsWith("oauth-refresh:") ? "refresh" : "access",
        [...record.scope].sort(),
      ]);
      const previous = index[scopeKey] ? await txn.get<OAuthTokenRecord>(index[scopeKey]) : undefined;
      if (!previous || Date.parse(record.expiresAt) >= Date.parse(previous.expiresAt)) {
        index[scopeKey] = tokenKey;
      }
      await txn.put(indexKey, index);
    });
  }

  private oauthIndexMigration?: Promise<void>;
  private async migrateOAuthAuthorizationIndex() {
    if (!this.oauthIndexMigration) this.oauthIndexMigration = (async () => {
      if (await this.ctx.storage.get<boolean>("oauth-authorized:migrated:v1")) return;
      for (const prefix of ["oauth-refresh:", "oauth-access:"]) {
        let startAfter: string | undefined;
        for (;;) {
          const records = await this.ctx.storage.list<OAuthTokenRecord>({
            prefix, limit: 500, ...(startAfter ? { startAfter } : {}),
          });
          for (const [tokenKey, record] of records) {
            if (!isExpired(record.expiresAt)) await this.indexOAuthToken(tokenKey, record);
          }
          if (records.size < 500) break;
          startAfter = [...records.keys()].at(-1)!;
        }
      }
      await this.ctx.storage.put("oauth-authorized:migrated:v1", true);
    })().catch(error => {
      this.oauthIndexMigration = undefined;
      throw error;
    });
    await this.oauthIndexMigration;
  }

  private async oauthPassword(body: any): Promise<Response> {
    let login: string;
    try { login = normalizeLogin(String(body?.login ?? "")); }
    catch { return json({ error: "invalid_credentials" }, 401); }

    const password = String(body?.password ?? "");
    if (password.length < 8 || password.length > 128) {
      return json({ error: "invalid_credentials" }, 401);
    }
    if (await this.loginBlocked(login)) {
      return json({ error: "too_many_attempts" }, 429);
    }

    const userId = await this.ctx.storage.get<string>(key.userLogin(login));
    const user = userId
      ? await this.ctx.storage.get<UserRecord>(key.user(userId))
      : undefined;
    if (!user?.enabled || !user.passwordSalt || !user.passwordHash) {
      await this.recordLoginFailure(login);
      return json({ error: "invalid_credentials" }, 401);
    }

    const derived = await derivePasswordHash(
      password,
      user.passwordSalt,
      user.passwordIterations ?? PASSWORD_ITERATIONS,
    );
    if (!secureEqual(derived, user.passwordHash)) {
      await this.recordLoginFailure(login);
      return json({ error: "invalid_credentials" }, 401);
    }

    await this.ctx.storage.delete(key.loginAttempt(login));
    return json({ ok: true, user: publicUser(user) });
  }

  private async upsertGoogleUser(body: any): Promise<Response> {
    const googleSub = String(body?.googleSub ?? "").trim();
    const name = String(body?.name ?? "").trim().slice(0, 120);
    let email: string;
    try { email = normalizeEmail(String(body?.email ?? "")); }
    catch { return json({ error: "invalid_google_identity" }, 400); }
    if (!googleSub || googleSub.length > 255) {
      return json({ error: "invalid_google_identity" }, 400);
    }

    const bySubId = await this.ctx.storage.get<string>(key.userGoogleSub(googleSub));
    if (bySubId) {
      const existing = await this.ctx.storage.get<UserRecord>(key.user(bySubId));
      if (!existing?.enabled || existing.deletedAt) return json({ error: "account_unavailable" }, 403);
      if (existing.email && existing.email !== email) return json({ error: "google_identity_conflict" }, 409);
      existing.email = email;
      existing.login = email;
      if (name) existing.name = name;
      await this.ctx.storage.put({
        [key.user(existing.id)]: existing,
        [key.userEmail(email)]: existing.id,
        [key.userLogin(email)]: existing.id,
      });
      return json({ ok: true, user: publicUser(existing), created: false });
    }

    const [emailIndexUserId, loginIndexUserId] = await Promise.all([
      this.ctx.storage.get<string>(key.userEmail(email)),
      this.ctx.storage.get<string>(key.userLogin(email)),
    ]);
    const emailUserId = emailIndexUserId ?? loginIndexUserId;
    if (emailUserId) {
      const existing = await this.ctx.storage.get<UserRecord>(key.user(emailUserId));
      if (!existing) return json({ error: "google_identity_conflict" }, 409);
      if (existing.id === "owner" || existing.admin === true) {
        return json({ error: "privileged_account_link_forbidden" }, 409);
      }
      if (!existing.enabled || existing.deletedAt) return json({ error: "account_unavailable" }, 403);
      if (existing.googleSub && existing.googleSub !== googleSub) {
        return json({ error: "google_identity_conflict" }, 409);
      }
      const oldLogin = existing.login;
      existing.googleSub = googleSub;
      existing.email = email;
      existing.login = email;
      if (name) existing.name = name;
      delete existing.passwordSalt;
      delete existing.passwordHash;
      delete existing.passwordIterations;
      if (oldLogin && oldLogin !== email) await this.ctx.storage.delete(key.userLogin(oldLogin));
      await this.ctx.storage.put({
        [key.user(existing.id)]: existing,
        [key.userGoogleSub(googleSub)]: existing.id,
        [key.userEmail(email)]: existing.id,
        [key.userLogin(email)]: existing.id,
      });
      return json({ ok: true, user: publicUser(existing), created: false, linked: true });
    }

    const user: UserRecord = {
      id: `user-google-${crypto.randomUUID().slice(0, 12)}`,
      name: name || email.split("@")[0] || email,
      login: email,
      email,
      googleSub,
      admin: false,
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    await this.ctx.storage.put({
      [key.user(user.id)]: user,
      [key.userGoogleSub(googleSub)]: user.id,
      [key.userEmail(email)]: user.id,
      [key.userLogin(email)]: user.id,
    });
    return json({ ok: true, user: publicUser(user), created: true }, 201);
  }

  private async createOAuthCode(body: any): Promise<Response> {
    const codeHash = String(body?.codeHash ?? "");
    const clientId = String(body?.clientId ?? "");
    const userId = String(body?.userId ?? "");
    const redirectUri = String(body?.redirectUri ?? "");
    const codeChallenge = String(body?.codeChallenge ?? "");
    const resource = String(body?.resource ?? "");
    const scope = Array.isArray(body?.scope) ? body.scope.map(String) : [];
    const expiresAt = String(body?.expiresAt ?? "");

    if (!codeHash || !clientId || !userId || !redirectUri ||
        !codeChallenge || !resource || scope.length === 0 ||
        !expiresAt || isExpired(expiresAt)) {
      return json({ error: "invalid_request" }, 400);
    }

    const [client, user] = await Promise.all([
      this.ctx.storage.get<OAuthClientRecord>(key.oauthClient(clientId)),
      this.ctx.storage.get<UserRecord>(key.user(userId)),
    ]);
    if (!client || !client.redirectUris.includes(redirectUri)) {
      return json({ error: "invalid_client" }, 400);
    }
    if (!user?.enabled) return json({ error: "access_denied" }, 403);

    const record: OAuthCodeRecord = {
      codeHash,
      clientId,
      userId,
      redirectUri,
      codeChallenge,
      scope,
      resource,
      expiresAt,
    };
    const now = new Date();
    const consent: OAuthConsentRecord = {
      userId,
      clientFingerprint: oauthClientFingerprint(client),
      resource,
      scope,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + OAUTH_CONSENT_TTL_MS).toISOString(),
    };
    const consentStorageKey = await oauthConsentKey(userId, client, resource);
    await this.ctx.storage.put({
      [key.oauthCode(codeHash)]: record,
      [consentStorageKey]: consent,
    });
    return json({ ok: true });
  }

  private async createGoogleOAuthState(body: any): Promise<Response> {
    const state = String(body?.state ?? "");
    const nonce = String(body?.nonce ?? "");
    const verifier = String(body?.verifier ?? "");
    const continuation = String(body?.continuation ?? "");
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(state) ||
        !/^[A-Za-z0-9_-]{32,128}$/.test(nonce) ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(verifier) ||
        continuation.length > 8192) {
      return json({ error: "invalid_google_oauth_state" }, 400);
    }

    const now = new Date();
    const record: GoogleOAuthStateRecord = {
      nonce,
      verifier,
      ...(continuation ? { continuation } : {}),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + GOOGLE_OAUTH_STATE_TTL_MS).toISOString(),
    };
    await this.ctx.storage.put(key.googleOAuthState(state), record);
    return json({ ok: true, expiresAt: record.expiresAt });
  }

  private async consumeGoogleOAuthState(body: any): Promise<Response> {
    const state = String(body?.state ?? "");
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(state)) {
      return json({ error: "invalid_google_oauth_state" }, 400);
    }

    const storageKey = key.googleOAuthState(state);
    const record = await this.ctx.storage.transaction(async txn => {
      const value = await txn.get<GoogleOAuthStateRecord>(storageKey);
      if (value) await txn.delete(storageKey);
      return value;
    });
    if (!record) return json({ error: "google_oauth_state_not_found" }, 404);
    if (isExpired(record.expiresAt)) {
      return json({ error: "google_oauth_state_expired" }, 410);
    }
    return json({
      ok: true,
      nonce: record.nonce,
      verifier: record.verifier,
      ...(record.continuation ? { continuation: record.continuation } : {}),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    });
  }

  private async createOAuthTokens(
    userId: string, clientId: string, scope: string[], resource: string,
  ) {
    const now = new Date().toISOString();
    const accessToken = newToken("access");
    const access: OAuthTokenRecord = { tokenHash: await hashToken(accessToken), userId, clientId, scope, resource, createdAt: now, expiresAt: new Date(Date.now() + OAUTH_ACCESS_TTL_MS).toISOString() };
    const records: Record<string, OAuthTokenRecord> = { [key.oauthAccess(access.tokenHash)]: access };
    const result: Record<string, string | number> = { access_token: accessToken, token_type: "Bearer", expires_in: Math.floor(OAUTH_ACCESS_TTL_MS / 1000), scope: scope.join(" ") };
    if (scope.includes("offline_access")) {
      const refreshToken = newToken("refresh");
      const refresh: OAuthTokenRecord = { tokenHash: await hashToken(refreshToken), userId, clientId, scope, resource, createdAt: now, expiresAt: new Date(Date.now() + OAUTH_REFRESH_TTL_MS).toISOString() };
      records[key.oauthRefresh(refresh.tokenHash)] = refresh;
      result.refresh_token = refreshToken;
    }
    return { records, result };
  }
  private async exchangeOAuthCode(body: any): Promise<Response> {
    const codeHash = String(body?.codeHash ?? "");
    const clientId = String(body?.clientId ?? "");
    const redirectUri = String(body?.redirectUri ?? "");
    const codeChallenge = String(body?.codeChallenge ?? "");
    const resource = String(body?.resource ?? "");

    const record = codeHash
      ? await this.ctx.storage.get<OAuthCodeRecord>(key.oauthCode(codeHash))
      : undefined;
    if (!record || isExpired(record.expiresAt)) {
      if (record) await this.ctx.storage.delete(key.oauthCode(codeHash));
      return json({ error: "invalid_grant" }, 400);
    }

    if (record.clientId !== clientId ||
        record.redirectUri !== redirectUri ||
        record.codeChallenge !== codeChallenge ||
        record.resource !== resource) {
      return json({ error: "invalid_grant" }, 400);
    }

    const user = await this.ctx.storage.get<UserRecord>(key.user(record.userId));
    if (!user?.enabled) return json({ error: "invalid_grant" }, 400);

    await this.ctx.storage.delete(key.oauthCode(codeHash));
    const tokens = await this.createOAuthTokens(
      record.userId, record.clientId, record.scope, record.resource,
    );
    await this.ctx.storage.put(tokens.records);
    for (const [tokenKey, record] of Object.entries(tokens.records)) await this.indexOAuthToken(tokenKey, record);
    return json(tokens.result);
  }

  private async exchangeOAuthRefresh(body: any): Promise<Response> {
    const refreshTokenHash = String(body?.refreshTokenHash ?? "");
    const clientId = String(body?.clientId ?? "");
    const resource = String(body?.resource ?? "");
    const replayKey = key.oauthRefreshReplay(refreshTokenHash);
    const replay = refreshTokenHash ? await this.ctx.storage.get<OAuthRefreshReplayRecord>(replayKey) : undefined;
    if (replay) {
      if (isExpired(replay.expiresAt)) await this.ctx.storage.delete(replayKey);
      else if (replay.clientId === clientId && replay.resource === resource) {
        const user = await this.ctx.storage.get<UserRecord>(key.user(replay.userId));
        return user?.enabled
          ? json(replay.response)
          : json({ error: "invalid_grant", reason: "user_disabled" }, 400);
      } else {
        return json({ error: "invalid_grant", reason: "refresh_replay_mismatch" }, 400);
      }
    }
    const record = refreshTokenHash ? await this.ctx.storage.get<OAuthTokenRecord>(key.oauthRefresh(refreshTokenHash)) : undefined;
    if (!record) {
      return json({ error: "invalid_grant", reason: "refresh_token_not_found" }, 400);
    }
    if (isExpired(record.expiresAt)) {
      await this.ctx.storage.delete(key.oauthRefresh(refreshTokenHash));
      return json({ error: "invalid_grant", reason: "refresh_token_expired" }, 400);
    }
    if (record.clientId !== clientId) {
      return json({ error: "invalid_grant", reason: "refresh_client_mismatch" }, 400);
    }
    if (record.resource !== resource) {
      return json({ error: "invalid_grant", reason: "refresh_resource_mismatch" }, 400);
    }
    const user = await this.ctx.storage.get<UserRecord>(key.user(record.userId));
    if (!user?.enabled) {
      return json({ error: "invalid_grant", reason: "user_disabled" }, 400);
    }

    // Keep the refresh token stable. Connector clients can retry or refresh concurrently,
    // so rotating it here can strand a client on an older token and force re-authorization.
    const now = new Date();
    const accessToken = newToken("access");
    const access: OAuthTokenRecord = {
      tokenHash: await hashToken(accessToken),
      userId: record.userId,
      clientId: record.clientId,
      scope: record.scope,
      resource: record.resource,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + OAUTH_ACCESS_TTL_MS).toISOString(),
    };
    const refreshedRecord: OAuthTokenRecord = {
      ...record,
      expiresAt: new Date(now.getTime() + OAUTH_REFRESH_TTL_MS).toISOString(),
    };
    await this.ctx.storage.put({
      [key.oauthAccess(access.tokenHash)]: access,
      [key.oauthRefresh(refreshTokenHash)]: refreshedRecord,
    });
    await this.indexOAuthToken(key.oauthAccess(access.tokenHash), access);
    await this.indexOAuthToken(key.oauthRefresh(refreshTokenHash), refreshedRecord);
    return json({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(OAUTH_ACCESS_TTL_MS / 1000),
      scope: record.scope.join(" "),
    });
  }
  private async issueAdminSession(user: UserRecord, ttlMs = ADMIN_SESSION_TTL_MS): Promise<Response> {
    if (!user.enabled || user.deletedAt) return json({ error: "access_denied" }, 403);
    const token = newToken("adm");
    const csrfToken = newToken("csrf");
    const tokenHash = await hashToken(token);
    const csrfHash = await hashToken(csrfToken);
    const now = new Date();
    const record: AdminSessionRecord = {
      userId: user.id,
      csrfHash,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    };
    await this.ctx.storage.put(key.adminSession(tokenHash), record);
    return json({ ok: true, user: publicUser(user), token, csrfToken, expiresAt: record.expiresAt });
  }

  private async createAdminSession(body: any): Promise<Response> {
    const passwordResponse = await this.oauthPassword(body);
    const passwordData = await passwordResponse.json<any>();
    if (!passwordResponse.ok) return json(passwordData, passwordResponse.status);
    const user = await this.ctx.storage.get<UserRecord>(key.user(String(passwordData.user?.id || "")));
    if (!user?.enabled) return json({ error: "access_denied" }, 403);
    return this.issueAdminSession(user);
  }

  private async createAdminSessionForUser(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const user = userId ? await this.ctx.storage.get<UserRecord>(key.user(userId)) : undefined;
    if (!user?.enabled || user.deletedAt || !user.googleSub) return json({ error: "access_denied" }, 403);
    return this.issueAdminSession(user, REMEMBERED_ADMIN_SESSION_TTL_MS);
  }

  private async authAdminSession(body: any): Promise<Response> {
    const tokenHash = String(body?.tokenHash ?? "");
    if (!tokenHash) return json({ error: "unauthorized" }, 401);
    const record = await this.ctx.storage.get<AdminSessionRecord>(key.adminSession(tokenHash));
    if (!record || isExpired(record.expiresAt)) {
      if (record) await this.ctx.storage.delete(key.adminSession(tokenHash));
      return json({ error: "unauthorized" }, 401);
    }
    const user = await this.ctx.storage.get<UserRecord>(key.user(record.userId));
    if (!user?.enabled) {
      await this.ctx.storage.delete(key.adminSession(tokenHash));
      return json({ error: "unauthorized" }, 401);
    }
    if (body?.csrfHash && !secureEqual(String(body.csrfHash), record.csrfHash)) {
      return json({ error: "csrf_invalid" }, 403);
    }
    return json({ ok: true, user: publicUser(user), expiresAt: record.expiresAt });
  }

  private async refreshAdminSessionCsrf(body: any): Promise<Response> {
    const tokenHash = String(body?.tokenHash ?? "");
    if (!tokenHash) return json({ error: "unauthorized" }, 401);
    const record = await this.ctx.storage.get<AdminSessionRecord>(key.adminSession(tokenHash));
    if (!record || isExpired(record.expiresAt)) {
      if (record) await this.ctx.storage.delete(key.adminSession(tokenHash));
      return json({ error: "unauthorized" }, 401);
    }
    const user = await this.ctx.storage.get<UserRecord>(key.user(record.userId));
    if (!user?.enabled || user.deletedAt) {
      await this.ctx.storage.delete(key.adminSession(tokenHash));
      return json({ error: "unauthorized" }, 401);
    }
    const csrfToken = newToken("csrf");
    record.csrfHash = await hashToken(csrfToken);
    await this.ctx.storage.put(key.adminSession(tokenHash), record);
    return json({ ok: true, user: publicUser(user), csrfToken, expiresAt: record.expiresAt });
  }

  private async revokeAdminSession(body: any): Promise<Response> {
    const tokenHash = String(body?.tokenHash ?? "");
    if (!tokenHash) return json({ error: "unauthorized" }, 401);
    await this.ctx.storage.delete(key.adminSession(tokenHash));
    return json({ ok: true });
  }

  private async revokeAdminUserSessions(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    if (!userId) return json({ error: "user_id_required" }, 400);
    const sessions = await this.ctx.storage.list<AdminSessionRecord>({ prefix: "admin-session:" });
    const keys = [...sessions.entries()].filter(([, record]) => record.userId === userId).map(([entryKey]) => entryKey);
    if (keys.length) await this.ctx.storage.delete(keys);
    return json({ ok: true, revoked: keys.length });
  }

  private async setUserAdmin(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const user = await this.ctx.storage.get<UserRecord>(key.user(userId));
    if (!user) return json({ error: "user_not_found" }, 404);
    user.admin = body?.admin === true;
    await this.ctx.storage.put(key.user(userId), user);
    if (!user.admin) await this.revokeAdminUserSessions({ userId });
    return json({ ok: true, user: publicUser(user) });
  }

  private async listSessions(body: any): Promise<Response> {
    const userId = body?.userId ? String(body.userId) : "";
    const sessions = await this.ctx.storage.list<UserSessionRecord>({ prefix: "us:" });
    const result = [...sessions.values()]
      .filter((session) => !userId || session.userId === userId)
      .map((session) => ({
        userId: session.userId,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        expired: isExpired(session.expiresAt),
      }));
    return json({ ok: true, sessions: result });
  }

  private async revokeAllUserAccess(user: UserRecord) {
    const [sessions, adminSessions, accessTokens, refreshTokens] = await Promise.all([
      this.ctx.storage.list<UserSessionRecord>({ prefix: "us:" }),
      this.ctx.storage.list<AdminSessionRecord>({ prefix: "admin-session:" }),
      this.ctx.storage.list<OAuthTokenRecord>({ prefix: "oauth-access:" }),
      this.ctx.storage.list<OAuthTokenRecord>({ prefix: "oauth-refresh:" }),
    ]);
    const keys = [
      ...[...sessions.entries()].filter(([, record]) => record.userId === user.id).map(([entryKey]) => entryKey),
      ...[...adminSessions.entries()].filter(([, record]) => record.userId === user.id).map(([entryKey]) => entryKey),
      ...[...accessTokens.entries()].filter(([, record]) => record.userId === user.id).map(([entryKey]) => entryKey),
      ...[...refreshTokens.entries()].filter(([, record]) => record.userId === user.id).map(([entryKey]) => entryKey),
    ];
    if (user.tokenHash) keys.push(key.userToken(user.tokenHash));
    await this.deleteAuthKeys(keys);
    return keys.length;
  }

  private async revokeUserSessions(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    if (!userId) return json({ error: "user_id_required" }, 400);
    const sessions = await this.ctx.storage.list<UserSessionRecord>({ prefix: "us:" });
    const keys = [...sessions.entries()]
      .filter(([, session]) => session.userId === userId)
      .map(([sessionKey]) => sessionKey);
    await this.deleteAuthKeys(keys);
    return json({ ok: true, revoked: keys.length });
  }

  private async deleteAuthKeys(keys: string[]) {
    const unique = [...new Set(keys)];
    for (let offset = 0; offset < unique.length; offset += 128) {
      await this.ctx.storage.delete(unique.slice(offset, offset + 128));
    }
  }

  private async revokeSession(body: any): Promise<Response> {
    const tokenHash = String(body?.tokenHash ?? "");
    if (!tokenHash) return json({ error: "token_required" }, 400);
    await this.ctx.storage.delete(key.userSession(tokenHash));
    return json({ ok: true });
  }

  private async logoutAgent(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const agentId = String(body?.agentId ?? "");
    const tokenHash = String(body?.tokenHash ?? "");
    if (!userId || !agentId || !tokenHash) return json({ error: "invalid_logout" }, 400);

    const grant = await this.ctx.storage.get<GrantRecord>(key.grant(userId, agentId));
    const agent = await this.ctx.storage.get<AgentRecord>(key.agent(agentId));
    if (!grant || !agent || agent.ownerUserId !== userId) {
      return json({ error: "permission_denied" }, 403);
    }

    await this.ctx.storage.delete(key.userSession(tokenHash));
    await this.ctx.storage.delete(key.agentToken(agent.tokenHash));
    agent.tokenHash = await hashToken(newToken("revoked"));
    agent.enabled = false;
    agent.retiredAt = new Date().toISOString();
    await this.ctx.storage.put(key.agent(agent.id), agent);
    return json({ ok: true });
  }

  private async authUser(body: any): Promise<Response> {
    const tokenHash = String(body?.tokenHash ?? "");
    const resource = String(body?.resource ?? "");
    if (!tokenHash) {
      return json({ error: "unauthorized", reason: "token_missing" }, 401);
    }

    let expiredSession = false;
    let userId = await this.ctx.storage.get<string>(key.userToken(tokenHash));
    if (!userId) {
      const session = await this.ctx.storage.get<UserSessionRecord>(
        key.userSession(tokenHash),
      );
      if (session && !isExpired(session.expiresAt)) {
        userId = session.userId;
      } else if (session) {
        expiredSession = true;
        await this.ctx.storage.delete(key.userSession(tokenHash)).catch(() => {});
      }
    }

    if (!userId) {
      const access = await this.ctx.storage.get<OAuthTokenRecord>(
        key.oauthAccess(tokenHash),
      );
      if (!access) {
        return json({
          error: "unauthorized",
          reason: resource
            ? "oauth_access_not_found"
            : (expiredSession ? "session_expired" : "token_not_found"),
        }, 401);
      }
      if (isExpired(access.expiresAt)) {
        await this.ctx.storage.delete(key.oauthAccess(tokenHash)).catch(() => {});
        return json({ error: "unauthorized", reason: "oauth_access_expired" }, 401);
      }
      if (!resource) {
        return json({ error: "unauthorized", reason: "oauth_resource_required" }, 401);
      }
      if (access.resource !== resource) {
        return json({ error: "unauthorized", reason: "oauth_resource_mismatch" }, 401);
      }
      if (!access.scope.includes("mcp")) {
        return json({ error: "unauthorized", reason: "oauth_scope_missing" }, 401);
      }
      userId = access.userId;
    }

    const user = await this.ctx.storage.get<UserRecord>(key.user(userId));
    if (!user?.enabled) {
      return json({ error: "unauthorized", reason: "user_disabled" }, 401);
    }
    return json({ ok: true, user: publicUser(user), securityRevision: await this.readSecurityRevision() });
  }

  private async authAgent(body: any): Promise<Response> {
    const tokenHash = String(body?.tokenHash ?? "");
    const requestedId = String(body?.agentId ?? "");
    const agentId = await this.ctx.storage.get<string>(key.agentToken(tokenHash));
    if (!agentId || agentId !== requestedId) return json({ error: "unauthorized" }, 401);
    const agent = await this.ctx.storage.get<AgentRecord>(key.agent(agentId));
    if (!agent?.enabled) return json({ error: "unauthorized" }, 401);
    // Agent authentication must remain read-only so an existing credential can
    // reconnect even when the Durable Objects rows_written budget is exhausted.
    return json({ ok: true, agent: { id: agent.id, name: agent.name, ownerUserId: agent.ownerUserId ?? null } });
  }

  private async agentAccess(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const agentId = String(body?.agentId ?? "");
    if (!userId || !agentId) return json({ error: "agent_identity_required" }, 400);

    const [grant, agent] = await Promise.all([
      this.ctx.storage.get<GrantRecord>(key.grant(userId, agentId)),
      this.ctx.storage.get<AgentRecord>(key.agent(agentId)),
    ]);
    if (!grant || !agent) return json({ error: "permission_denied" }, 403);

    return json({
      ok: true,
      agent: {
        id: agent.id,
        name: agent.name,
        ownerUserId: agent.ownerUserId ?? null,
        enabled: agent.enabled,
        retiredAt: agent.retiredAt ?? null,
        lastSeenAt: agent.lastSeenAt ?? null,
      },
      scopes: grant.scopes,
      authorized: agent.enabled && !agent.retiredAt,
      reauthorizationRequired: Boolean(agent.retiredAt),
    });
  }

  private async listAgents(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const grants = await this.ctx.storage.list<GrantRecord>({ prefix: `grant:${userId}:` });
    const grantRows = [...grants.values()];
    const agentKeys = [...new Set(grantRows.map((grant) => key.agent(grant.agentId)))];
    const agents = agentKeys.length
      ? await this.ctx.storage.get<AgentRecord>(agentKeys)
      : new Map<string, AgentRecord>();
    const result = [];
    for (const grant of grantRows) {
      const agent = agents.get(key.agent(grant.agentId));
      if (!agent?.enabled) continue;
      result.push({
        id: agent.id,
        name: agent.name,
        scopes: grant.scopes,
        lastSeenAt: agent.lastSeenAt ?? null,
      });
    }
    return json({ ok: true, agents: result });
  }

  private async resolveAgent(body: any): Promise<Response> {
    const userId = String(body?.userId ?? "");
    const requestedId = body?.agentId ? String(body.agentId) : null;
    const scope = String(body?.scope ?? "read");

    if (requestedId) {
      const [grant, agent] = await Promise.all([
        this.ctx.storage.get<GrantRecord>(key.grant(userId, requestedId)),
        this.ctx.storage.get<AgentRecord>(key.agent(requestedId)),
      ]);
      if (!grant || !hasScope(grant, scope) || !agent?.enabled) {
        return json({ error: "permission_denied" }, 403);
      }
      return json({
        ok: true,
        agent: { id: agent.id, name: agent.name, lastSeenAt: agent.lastSeenAt ?? null },
        scopes: grant.scopes,
        securityRevision: await this.readSecurityRevision(),
      });
    }

    const grants = await this.ctx.storage.list<GrantRecord>({ prefix: `grant:${userId}:` });
    const scopedGrants = [...grants.values()].filter((grant) => hasScope(grant, scope));
    const agentKeys = [...new Set(scopedGrants.map((grant) => key.agent(grant.agentId)))];
    const agents = agentKeys.length
      ? await this.ctx.storage.get<AgentRecord>(agentKeys)
      : new Map<string, AgentRecord>();
    const candidates = scopedGrants
      .map((grant) => ({ grant, agent: agents.get(key.agent(grant.agentId)) }))
      .filter((entry): entry is { grant: GrantRecord; agent: AgentRecord } => Boolean(entry.agent?.enabled));

    if (candidates.length === 0) return json({ error: "no_agent" }, 404);
    if (candidates.length > 1) {
      return json({
        error: "agent_required",
        agents: candidates.map(({ agent }) => ({ id: agent.id, name: agent.name })),
      }, 409);
    }

    const { agent, grant } = candidates[0];
    return json({
      ok: true,
      agent: { id: agent.id, name: agent.name, lastSeenAt: agent.lastSeenAt ?? null },
      scopes: grant.scopes,
      securityRevision: await this.readSecurityRevision(),
    });
  }

  private async state(): Promise<Response> {
    const now = Date.now();
    if (this.stateCache && this.stateCache.expiresAt > now) return json(this.stateCache.data);

    const [users, agents, grants] = await Promise.all([
      this.ctx.storage.list<UserRecord>({ prefix: "user:" }),
      this.ctx.storage.list<AgentRecord>({ prefix: "agent:" }),
      this.ctx.storage.list<GrantRecord>({ prefix: "grant:" }),
    ]);
    const data = {
      ok: true,
      users: [...users.values()].map((user) => publicUser(user)),
      agents: [...agents.values()].map(({ tokenHash: _tokenHash, ...agent }) => agent),
      grants: [...grants.values()],
    };
    this.stateCache = { expiresAt: now + STATE_CACHE_TTL_MS, data };
    return json(data);
  }
}
