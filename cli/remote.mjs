import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadConfig, saveConfig } from "./config.mjs";
import { login, needsRelayLogin, requestJson } from "./device-login.mjs";
import { acquireRunnerOwnership, requestFullDesktopOpen, RunnerAlreadyActiveError } from "./runner-ownership.mjs";
import { getAgentVersion } from "../agent/protocol.mjs";
import { AGENT_UPGRADE_EXIT_CODE } from "../agent/lifecycle.mjs";
import { FULL_STARTUP_EXIT_CODE } from "../agent/full-session-dispatch.mjs";
import { attachDesktopAuthorization } from "../agent/full-desktop-auth.mjs";
import { RemoteTui, shouldUseTui } from "./tui.mjs";
import { startRelayHealthMonitor } from "./relay-health.mjs";
import {createBackgroundHandoff,launchFullBackground,shouldLaunchFullBackground} from "./full-background.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let stopping = false;

export function shouldRestartAgent(result, stoppingNow = false) {
  return !stoppingNow
    && result?.code !== 2
    && result?.code !== 3
    && result?.code !== AGENT_UPGRADE_EXIT_CODE
    && result?.code !== FULL_STARTUP_EXIT_CODE;
}

export function protocolCompatibility(agentProtocolVersion, expectedProtocolVersion) {
  if (agentProtocolVersion === null || agentProtocolVersion === undefined || expectedProtocolVersion === null || expectedProtocolVersion === undefined) return "unknown";
  if (!Number.isInteger(Number(agentProtocolVersion)) || !Number.isInteger(Number(expectedProtocolVersion))) return "unknown";
  return Number(agentProtocolVersion) === Number(expectedProtocolVersion) ? "compatible" : "incompatible";
}

function terminateChildTree(child) {
  if (child.killed) return;
  if (process.platform === "win32" && child.pid) {
    const pid = child.pid;
    execFile("taskkill.exe", ["/PID", String(pid), "/T"], { windowsHide: true }, () => {
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
        }
      }, 1000);
    });
    return;
  }
  child.kill("SIGTERM");
}

async function validateConfig(config, { onVerified } = {}) {
  if (!config?.relayUrl || !config?.userToken || !config?.agentToken || !config?.agentId) return false;
  const { response, data } = await requestJson(`${config.relayUrl}/auth/me`, {
    headers: { authorization: `Bearer ${config.userToken}` },
  }).catch(() => ({ response: { ok: false } }));
  if(response.ok)onVerified?.(data);
  return Boolean(response.ok);
}

function printSummary(config) {
  console.log("");
  console.log("Chat Relay Remote");
  console.log("-----------------");
  console.log(`Account:    ${config.user?.name || config.user?.login || "signed in"}`);
  console.log(`Relay:      ${config.relayUrl}`);
  console.log(`Agent:      ${config.agentName} (${config.agentId})`);
  console.log(`Files:      ${config.allowedRoots}`);
  console.log(`Terminal:   ${config.terminalEnabled === false ? "disabled" : "enabled"}`);
  console.log("Desktop:    " + (config.desktopEnabled === true ? "enabled" : "disabled"));
  console.log("");
}

function spawnAgent(config, { tui = null, onConnectionState = null, fullBootstrap = null, authorizeDesktop = null } = {}) {
  const agentPath = path.join(packageRoot, "agent", "local-agent.mjs");
  const cwd = String(config.allowedRoots || process.cwd()).split(";")[0] || process.cwd();
  const useTui = Boolean(tui);
  const environment = { ...process.env };
  delete environment.CHAT_RELAY_FULL_BOOTSTRAP;
  if (fullBootstrap) environment.CHAT_RELAY_FULL_BOOTSTRAP = JSON.stringify(fullBootstrap);
  const child = spawn(process.execPath, [agentPath], {
    cwd,
    env: {
      ...environment,
      RELAY_URL: config.relayUrl,
      AGENT_ID: config.agentId,
      AGENT_NAME: config.agentName,
      AGENT_TOKEN: config.agentToken,
      TERMINAL_ENABLED: config.terminalEnabled === false ? "0" : "1",
      DESKTOP_ENABLED: config.desktopEnabled === true ? "1" : "0",
      ALLOWED_ROOTS: config.allowedRoots,
      CHAT_RELAY_UI: useTui ? "ipc" : "plain",
    },
    stdio: useTui || fullBootstrap ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
    // Full GUI owns the visible window; its Core must not allocate a console.
    windowsHide: fullBootstrap?.headless === false,
  });
  if(fullBootstrap?.headless===false){
    const stopAuthorization=attachDesktopAuthorization(child,{principal:fullBootstrap.localPrincipal,authenticate:authorizeDesktop});
    child.once("exit",stopAuthorization);child.once("error",stopAuthorization);
  }
  if (useTui) child.on("message", (message) => {
    tui.handleMessage(message);
    if (message?.type === "chat-relay-ui" && message.event === "connection") {
      onConnectionState?.(message.state);
    }
  });
  return child;
}

function openDesktopOnChild(child, accountId) {
  const failure = code => Object.assign(new Error(code), { code });
  if (!child?.connected) return Promise.reject(failure("full_unavailable"));
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      child.removeListener("message", onMessage);
      child.removeListener("exit", onExit);
      child.removeListener("disconnect", onExit);
      child.removeListener("error", onExit);
      if (error) reject(error); else resolve(result);
    };
    const onExit = () => finish(failure("full_unavailable"));
    const onMessage = message => {
      if (message?.type !== "chat-relay-full-desktop" || message.kind !== "result" || message.requestId !== requestId) return;
      if (message.ok === true && typeof message.alreadyOpen === "boolean")
        finish(null, { alreadyOpen: message.alreadyOpen });
      else finish(failure(typeof message.error === "string" && /^full_[a-z0-9_]+$/.test(message.error)
        ? message.error : "full_desktop_reopen_unavailable"));
    };
    const timer = setTimeout(() => finish(failure("full_desktop_reopen_timeout")), 10000);
    child.on("message", onMessage);
    child.once("exit", onExit); child.once("disconnect", onExit); child.once("error", onExit);
    try {
      child.send({ type: "chat-relay-full-desktop", kind: "open", requestId, accountId },
        error => { if (error) onExit(); });
    } catch { onExit(); }
  });
}

export async function remote(options = {}, {loadReleaseSettings} = {}) {
  const background=createBackgroundHandoff();
  let fullSettings=null, prepareFullLaunch=null, localFullPrincipal=null;
  if (options.full === true) {
    try {
      const full=await import("./full-launch.mjs");
      fullSettings=await (loadReleaseSettings??full.readFullReleaseSettings)({headless:options.headless===true});
      if(!full.supportedFullNode())throw Object.assign(new Error("Unsupported Node.js"),{code:"full_node_unsupported"});
      prepareFullLaunch=full.prepareFullLaunch;
      localFullPrincipal=full.localFullPrincipal;
    } catch(error) {
      console.error("Full runtime unavailable: "+(error?.code||"full_release_unconfigured")+". No Core fallback was started.");
      return 1;
    }
  }
  if (options.headless === true && options.full !== true) {
    console.error("--headless requires --full.");
    return 1;
  }
  stopping = false;
  let config = loadConfig(), authentication=null;
  const authenticated=data=>{authentication=data;};
  if (needsRelayLogin(config, options.relayUrl) || !(await validateConfig(config,{onVerified:authenticated}))) {
    if(background){console.error("Background Full requires a valid saved login.");return 1;}
    console.log("No valid Chat Relay login found. Starting sign in...");
    config = await login(options);
  }

  let fullPrincipal;
  if(fullSettings?.headless===false){
    try{
      if(!authentication&&!await validateConfig(config,{onVerified:authenticated}))throw new Error("authorization unavailable");
      fullPrincipal=localFullPrincipal(config,authentication);
    }catch{console.error("Full desktop unavailable: signed-in account and read grant for this agent are required.");return 1;}
  }
  let ownership, activeDesktopChild = null;
  const desktopMode = fullSettings?.headless === false;
  if(background&&!process.connected)return 1;
  if(shouldLaunchFullBackground(options))return launchFullBackground({entrypoint:path.join(packageRoot,"bin","chat-relay.js"),args:options.launchArgs});
  try {
    ownership = await acquireRunnerOwnership({
      relayUrl: config.relayUrl, agentId: config.agentId,
      ...(desktopMode ? {
        desktopIdentity: { accountId: fullPrincipal.accountId, version: fullSettings.requestedVersion },
        onOpenFullDesktop: () => {
          if (stopping || !activeDesktopChild?.connected)
            throw Object.assign(new Error("Full desktop is starting or stopping"), { code: "full_unavailable" });
          return openDesktopOnChild(activeDesktopChild, fullPrincipal.accountId);
        },
      } : {}),
    });
  } catch (error) {
    if (!(error instanceof RunnerAlreadyActiveError)) throw error;
    if (desktopMode) {
      if ((options.allowedRoot && options.allowedRoot !== config.allowedRoots) ||
          (options.desktopEnabled !== undefined && Boolean(options.desktopEnabled) !== Boolean(config.desktopEnabled))) {
        console.error("Full desktop reopen cannot reconfigure an active runner. Drain and stop it before changing roots or desktop settings.");
        return 1;
      }
      const opened = await requestFullDesktopOpen({
        relayUrl: config.relayUrl, agentId: config.agentId,
        accountId: fullPrincipal.accountId, version: fullSettings.requestedVersion,
      });
      if (opened.ok) {
        console.log(opened.alreadyOpen
          ? "Full desktop is already open. The existing Core runner remains connected."
          : "Full desktop reopened on the existing Core runner.");
        return background && !(await background.announce()) ? 1 : 0;
      }
      console.error("Full desktop reopen unavailable: " + opened.error + ". The existing runner was not changed.");
    }
    console.error(error.message);
    return 1;
  }
  let tui = null;
  let stopRelayHealthMonitor = null;
  let supervisorCode = 0;
  try {
    if (options.allowedRoot && options.allowedRoot !== config.allowedRoots) {
      config = { ...config, allowedRoots: options.allowedRoot };
      saveConfig(config);
    }
    if (options.desktopEnabled !== undefined && Boolean(options.desktopEnabled) !== Boolean(config.desktopEnabled)) {
      config = { ...config, desktopEnabled: Boolean(options.desktopEnabled) };
      saveConfig(config);
    }

    const useTui = options.full !== true && shouldUseTui(options);
    tui = useTui ? new RemoteTui({ config, version: getAgentVersion() }) : null;
    if (tui) {
      tui.start();
      stopRelayHealthMonitor = startRelayHealthMonitor(config.relayUrl, {
        userToken: config.userToken,
        agentId: config.agentId,
        onStatus: (health) => tui?.setRelayHealth(health),
      });
    }
    else if(!desktopMode) printSummary(config);

    while (!stopping) {
      if(background&&!background.acknowledged&&!process.connected){supervisorCode=1;break;}
      let fullBootstrap=null;
      if(fullSettings){
        try{fullBootstrap=await prepareFullLaunch({settings:fullSettings,config,principal:fullPrincipal});}
        catch(error){console.error("Full runtime unavailable: "+(error?.code||"full_startup_failed")+". No Core fallback was started.");supervisorCode=1;break;}
      }
      if(background&&!background.acknowledged&&!process.connected){supervisorCode=1;break;}
      const child = spawnAgent(config, {
        tui, fullBootstrap,
        authorizeDesktop:async()=>{
          const {response,data}=await requestJson(config.relayUrl+"/auth/me",{headers:{authorization:"Bearer "+config.userToken}},7500);
          if(!response.ok)throw new Error("authorization unavailable");
          return localFullPrincipal(config,data);
        },
        onConnectionState: (state) => {
          if (state === "connected") stopRelayHealthMonitor?.checkNow?.();
        },
      });

      activeDesktopChild = desktopMode ? child : null;
      let forceStopTimer;
      const stop = () => {
        if(stopping)return;
        stopping = true;
        if(fullBootstrap&&child.connected){
          // Give the supervised Full host a chance to commit and release its
          // store before Windows tree termination. Timeout is not proof of recovery.
          forceStopTimer=setTimeout(()=>terminateChildTree(child),20000);
          try{child.send({type:"chat-relay-runner",command:"shutdown"},error=>{if(error){clearTimeout(forceStopTimer);terminateChildTree(child);}});}
          catch{clearTimeout(forceStopTimer);terminateChildTree(child);}
        }else terminateChildTree(child);
      };
      const backgroundReady=message=>{
        if(message?.type==="chat-relay-runner"&&message.event==="full-gui-ready"&&background&&!background.acknowledged){
          void background.announce().then(ok=>{if(!ok)stop();});
        }
      };
      if(background&&!background.acknowledged)child.on("message",backgroundReady);
      const parentDisconnected=()=>{if(!background?.acknowledged)stop();};
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      // A managed Full runner may have its own supervisor IPC. A normal
      // parent disconnect requests the same bounded graceful shutdown.
      if(fullBootstrap&&typeof process.send==="function"&&!background?.acknowledged){
        process.once("disconnect",parentDisconnected);
        if(!process.connected)parentDisconnected();
      }

      const result = await new Promise((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
        child.once("error", () => resolve({code:fullBootstrap?FULL_STARTUP_EXIT_CODE:1,signal:null}));
      });
      clearTimeout(forceStopTimer);
      if (activeDesktopChild === child) activeDesktopChild = null;

      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      process.removeListener("disconnect", parentDisconnected);
      child.removeListener("message",backgroundReady);
      if (stopping) {
        if(fullBootstrap && result.code !== 0)supervisorCode=1;
        break;
      }

      if (fullBootstrap && result.code === 0) { stopping=true; break; }
      if (result.code === FULL_STARTUP_EXIT_CODE) {
        stopping=true;
        supervisorCode=1;
        console.error("Full agent failed or its shutdown could not be confirmed. No automatic Lite fallback or datastore recovery.");
        break;
      }
      if (result.code === 2) {
        stopping = true;
        console.error("Agent authorization is no longer valid. Run chat-relay login --force, then chat-relay remote.");
        break;
      }
      if (result.code === 3) {
        stopping = true;
        console.error("Agent protocol is incompatible with the relay. Update Chat Relay, then run chat-relay remote again.");
        break;
      }

      if (result.code === 4) {
        console.log("Agent restart requested. Restarting local agent...");
        continue;
      }
      if (result.code === AGENT_UPGRADE_EXIT_CODE) {
        console.log("Agent upgrade requested. Handing off to the latest package...");
        supervisorCode = AGENT_UPGRADE_EXIT_CODE;
        stopping = true;
        break;
      }

      if (shouldRestartAgent(result, stopping)) {
        console.error(
          `Agent stopped (code=${result.code ?? "null"}, signal=${result.signal ?? "none"}). Restarting in 2s...`,
        );
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  } finally {
    activeDesktopChild = null;
    try { stopRelayHealthMonitor?.(); } catch {}
    try { tui?.stop?.(); } catch {}
    await ownership.release();
  }
  return supervisorCode;
}

export { validateConfig };
