import type { Env } from "./env";

type ClientEnv = Pick<Env, "REGISTRY" | "USAGE" | "AUDIT" | "DASHBOARD" | "LEARNING">;

export function registryStub(env: ClientEnv) {
  return env.REGISTRY.get(env.REGISTRY.idFromName("global"));
}

export async function registryCall(env: ClientEnv, path: string, body?: unknown) {
  return registryStub(env).fetch(new Request(`https://registry.internal${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
}

export function usageStub(env: ClientEnv) {
  return env.USAGE.get(env.USAGE.idFromName("global"));
}

export function auditStub(env: ClientEnv) {
  return env.AUDIT.get(env.AUDIT.idFromName("global"));
}

export function dashboardStub(env: Pick<ClientEnv, "DASHBOARD">) {
  return env.DASHBOARD.get(env.DASHBOARD.idFromName("global"));
}

export function learningStub(env: ClientEnv, userId: string) {
  return env.LEARNING.get(env.LEARNING.idFromName(userId));
}

export function sharedGroupsStub(env: ClientEnv) {
  return env.LEARNING.get(env.LEARNING.idFromName("shared-learn-groups:v1"));
}

export async function publishDashboard(env: Pick<ClientEnv, "DASHBOARD">, topics: string[], userId?: string) {
  try {
    await dashboardStub(env).fetch(new Request("https://dashboard.internal/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ topics, ...(userId ? { userId } : {}) }),
    }));
  } catch { /* Dashboard updates are advisory. */ }
}
