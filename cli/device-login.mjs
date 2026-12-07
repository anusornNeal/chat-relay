import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import os from "node:os";
import {
  defaultAllowedRoot,
  loadConfig,
  loadIdentity,
  saveConfig,
  saveIdentity,
} from "./config.mjs";

// Hosted mode default. Self-hosted deployments must select their own URL with --relay.
const DEFAULT_RELAY_URL = "https://chat-relay.anusorn-hank.workers.dev";

export function needsRelayLogin(config, requestedRelayUrl) {
  if (!requestedRelayUrl) return false;
  return String(config?.relayUrl || "").replace(/\/+$/, "") !== String(requestedRelayUrl).replace(/\/+$/, "");
}

function sanitizeAgentId(value) {
  const normalized = value.toLowerCase().trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 54) || "machine";
  return normalized;
}

function createAgentId(hostname) {
  return `${sanitizeAgentId(hostname)}-${randomBytes(4).toString("hex")}`;
}

async function requestJson(url, options = {}, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; }
    catch { data = { raw: text }; }
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

export function validateVerificationUrl(value, relayUrl) {
  if (typeof value !== "string" || /[\u0000-\u0020\u007f]/.test(value)) throw new Error("Invalid device verification URL");
  const url = new URL(value);
  const relay = new URL(relayUrl);
  if (!["https:", "http:"].includes(url.protocol) || url.origin !== relay.origin || url.username || url.password) {
    throw new Error("Untrusted device verification URL");
  }
  return url.href;
}

export function browserLaunchSpec(url, platform = process.platform) {
  // Never pass URLs through a command interpreter. Query strings may contain
  // shell metacharacters, including ordinary '&' parameter separators.
  if (platform === "win32") return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] };
  return { file: platform === "darwin" ? "open" : "xdg-open", args: [url] };
}

function openBrowser(url) {
  if (process.env.CHAT_RELAY_NO_BROWSER === "1") return false;
  try {
    const { file, args } = browserLaunchSpec(url);
    const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: true, shell: false });
    child.on("error", () => console.warn("Unable to open browser. Open the verified URL manually."));
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function login(options = {}) {
  const existing = loadConfig() || {};
  const relayUrl = String(options.relayUrl || process.env.RELAY_URL || existing.relayUrl || DEFAULT_RELAY_URL).replace(/\/$/, "");
  const hostname = os.hostname();
  const identity = loadIdentity() || {};
  const requestedAgentId = options.agentId ||
    existing.agentId ||
    identity.agentId ||
    createAgentId(hostname);
  const agentName = options.agentName || existing.agentName || hostname;
  const allowedRoots = options.allowedRoot || existing.allowedRoots || defaultAllowedRoot();
  const desktopEnabled = options.desktopEnabled ?? existing.desktopEnabled ?? false;

  saveIdentity({
    agentId: requestedAgentId,
    createdAt: identity.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const { response, data } = await requestJson(`${relayUrl}/auth/device/start`, {
    method: "POST",
    body: JSON.stringify({ agentId: requestedAgentId, agentName }),
  });
  if (!response.ok) {
    throw new Error(`Unable to start device login: ${data.error || response.status}`);
  }

  const verificationUrl = validateVerificationUrl(data.verificationUriComplete, relayUrl);
  console.log("");
  console.log("Chat Relay sign in");
  console.log("------------------");
  console.log(`Code: ${data.userCode}`);
  console.log(`Open: ${verificationUrl}`);
  console.log("");

  const opened = options.noOpen ? false : openBrowser(verificationUrl);
  console.log(opened ? "Browser opened. Waiting for authorization..." : "Open the URL above to continue.");

  const deadline = Date.now() + Number(data.expiresIn || 600) * 1000;
  const intervalMs = Math.max(Number(data.interval || 2), 1) * 1000;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    const tokenResult = await requestJson(`${relayUrl}/auth/device/token`, {
      method: "POST",
      body: JSON.stringify({ deviceCode: data.deviceCode }),
    });

    if (tokenResult.response.status === 428 && tokenResult.data.error === "authorization_pending") {
      continue;
    }
    if (!tokenResult.response.ok) {
      throw new Error(`Device login failed: ${tokenResult.data.error || tokenResult.response.status}`);
    }

    const result = tokenResult.data;

    if (existing.userToken && existing.relayUrl) {
      const revoke = await requestJson(`${String(existing.relayUrl).replace(/\/$/, "")}/auth/session/revoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${existing.userToken}` },
      }).catch(() => null);
      if (revoke && !revoke.response.ok && revoke.response.status !== 401) {
        console.warn("Warning: previous Chat Relay session could not be revoked.");
      }
    }

    saveIdentity({
      agentId: result.agent.id,
      createdAt: identity.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const config = {
      relayUrl,
      user: result.user,
      userToken: result.userToken,
      userTokenExpiresAt: result.userTokenExpiresAt,
      agentId: result.agent.id,
      agentName: result.agent.name,
      agentToken: result.agentToken,
      allowedRoots,
      terminalEnabled: true,
      desktopEnabled: Boolean(desktopEnabled),
      loggedInAt: new Date().toISOString(),
    };
    const file = saveConfig(config);

    console.log(`Signed in as ${result.user.name}.`);
    console.log(`Registered ${result.agent.name} (${result.agent.id}).`);
    console.log(`Saved credentials to ${file}`);
    return config;
  }

  throw new Error("Device login expired. Run the login command again.");
}

export { DEFAULT_RELAY_URL, requestJson };
