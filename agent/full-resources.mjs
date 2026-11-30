import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { createHash, randomUUID } from "node:crypto";
import { validateSessionIdentity, validateResourceClaim } from "../packages/full-contracts/index.mjs";
import { validNativeRecovery } from "../packages/full-contracts/native-job.mjs";

const priorityValue = Object.freeze({ background: 0, task: 1, interactive: 2 });
const modeValue = Object.freeze({ read: 0, write: 1, exclusive: 2 });
const error = code => Object.assign(new Error(code), { code });
const validId = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const bounded = (value, fallback, min, max) => Number.isSafeInteger(value) ? Math.max(min, Math.min(max, value)) : fallback;
const resourceId = key => "r:" + createHash("sha256").update(key).digest("hex");

export async function canonicalFileResource(target, { checkTarget, platform = process.platform, requireExistingCanonical = false } = {}) {
  // Resolve the nearest existing ancestor to avoid aliases through symlinks.
  // Broker must recheck authorization at effect time (TOCTOU is not eliminated).
  if (typeof target !== "string" || !path.isAbsolute(target) || typeof checkTarget !== "function") throw error("full_invalid_resource_path");
  let current = path.resolve(target), tail = [];
  for (;;) {
    try {
      current = await fs.realpath(current);
      break;
    } catch (cause) {
      if (cause.code !== "ENOENT") throw cause;
      try {
        // A dangling symlink must not be treated as an absent ordinary path.
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) throw error("full_invalid_resource_path");
        throw error("full_invalid_resource_path");
      } catch (statError) { if (statError.code !== "ENOENT") throw statError; }
      const parent = path.dirname(current);
      if (parent === current) throw error("full_invalid_resource_path");
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
  const resolved = path.join(current, ...tail);
  if(requireExistingCanonical&&(tail.length||path.relative(resolved,path.resolve(target))!==""))throw error("full_workspace_changed");
  if (await checkTarget(resolved) !== true) throw error("full_unauthorized");
  let key = resolved.split(path.sep).join("/");
  if (platform === "win32" || platform === "darwin") key = key.toLowerCase();
  return "fs:" + key.replace(/\/$/, "");
}

function normalizeClaims(input) {
  if (!Array.isArray(input) || !input.length || input.length > 16) throw error("full_invalid_claims");
  const merged = new Map();
  for (const claim of input) {
    const key = claim?.key, mode = claim?.mode;
    if (typeof key !== "string" || key.length < 3 || key.length > 2048 ||
        !/^[a-z][a-z0-9-]*:/.test(key) || /[\0\r\n]/.test(key) || key.endsWith("/") ||
        !Object.hasOwn(modeValue, mode)) throw error("full_invalid_claims");
    if (!merged.has(key) || modeValue[merged.get(key)] < modeValue[mode]) merged.set(key, mode);
  }
  return [...merged].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([key,mode]) => ({ key, mode }));
}
const overlap = (a,b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
const conflicts = (a,b) => a.some(x => b.some(y => overlap(x.key,y.key) && (x.mode !== "read" || y.mode !== "read")));

export function sameProcessIdentity(a,b) {
  return a?.state === "present" && b?.state === "present" && a.pid === b.pid &&
    a.birth === b.birth && typeof a.birth === "string" && a.birth.length > 0 &&
    a.scheme === b.scheme && typeof a.scheme === "string";
}

/**
 * Optional admission extension for the existing Core lanes. This owns claims,
 * not a second work executor. No lane permit is consumed until all claims can
 * be granted together; waiting tickets never hold partial reservations.
 * The broker supplies trusted, canonical keys and principal-derived identity.
 */
export class FullResourceAdmission {
  constructor({ now = Date.now, backgroundWorkers = 1, agingMs = 1000,
    samplePressure = () => ({ memoryPressure: os.freemem() < 512 * 1024 * 1024 }),
    sampleMs = 2000, maxTickets = 512, maxClaims = 128, proveStopped, commitRelease } = {}) {
    this.now = now;
    this.backgroundWorkers = bounded(backgroundWorkers, 1, 1, 2);
    this.agingMs = bounded(agingMs, 1000, 100, 60000);
    this.samplePressure = samplePressure;
    this.sampleMs = bounded(sampleMs, 2000, 1000, 60000);
    this.maxTickets = bounded(maxTickets, 512, 1, 512);
    this.maxClaims = bounded(maxClaims, 128, 1, 512);
    this.proveStopped = proveStopped;
    this.commitRelease = commitRelease;
    this.pending = new Set();
    this.active = new Map();
    this.listeners = new Set();
    this.sequence = 0;
    this.pressure = false;
    this.sampler = null;
    this.sampling = false;
    this.wakePending = false;
    this.recoveryBlocked = false;
    this.resourceMetrics = null;
    this.resourceSampleAt = null;
    this.resourceCpuBaseline = null;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed() {
    this.#syncSampler();
    if (this.wakePending) return;
    this.wakePending = true;
    queueMicrotask(() => {
      this.wakePending = false;
      for (const listener of this.listeners) listener();
    });
  }

  setRecoveryBlocked(value) {
    // Trusted restart broker must keep admission blocked until unresolved durable
    // claims are reconstructed/reconciled. A lease timeout is not proof.
    this.recoveryBlocked = value === true;
    this.changed();
  }

  rank(ticket) {
    return Math.min(2, priorityValue[ticket.priority] + Math.floor(Math.max(0, this.now()-ticket.enqueuedAt) / this.agingMs));
  }

  compare(a,b) {
    return this.rank(b)-this.rank(a) || a.enqueuedAt-b.enqueuedAt || a.sequence-b.sequence;
  }

  register({ owner, ownerEpoch, attemptId, claims, priority = "task", ready }) {
    const identity = validateSessionIdentity(owner);
    if (!validId(ownerEpoch) || !validId(attemptId) || !Object.hasOwn(priorityValue,priority) ||
        typeof ready !== "function") throw error("full_invalid_admission");
    if (this.pending.size >= this.maxTickets) throw error("full_resource_queue_full");
    const normalized = normalizeClaims(claims);
    const ticket = { identity, ownerEpoch, attemptId, claims:normalized, priority, ready,
      enqueuedAt:this.now(), sequence:++this.sequence };
    this.pending.add(ticket);
    this.#syncSampler();
    return ticket;
  }

  withdraw(ticket) {
    if (this.pending.delete(ticket)) this.changed();
  }

  #eligible(ticket) {
    if (!ticket.ready() || this.recoveryBlocked || this.active.size >= this.maxClaims) return false;
    if (ticket.priority === "background" && (this.pressure || [...this.active.values()].filter(x=>x.priority==="background").length >= this.backgroundWorkers)) return false;
    return ![...this.active.values()].some(existing => existing.state==="quarantined"
      ? ticket.claims.some(x=>existing.claims.some(y=>overlap(x.key,y.key)))
      : conflicts(ticket.claims,existing.claims));
  }

  tryGrant(ticket) {
    if (!this.pending.has(ticket) || !this.#eligible(ticket)) return null;
    // Total order among eligible conflicting waiters across the existing lanes.
    // Disjoint work can proceed even while a conflicting waiter is blocked.
    for (const other of this.pending) {
      if (other !== ticket && this.compare(other,ticket) < 0 && conflicts(other.claims,ticket.claims) && this.#eligible(other)) return null;
    }
    this.pending.delete(ticket);
    const id = randomUUID();
    const entry = { ...ticket, id, retained:false, state:"reserved", jobId:null, process:null, containment:null, rootExited:false, launchFailed:false };
    delete entry.ready;
    this.active.set(id,entry);
    const get = () => this.active.get(id);
    const assert = () => { const item=get(); if (!item) throw error("full_claim_not_active"); return item; };
    const snapshot = () => this.#describe(assert());
    const lease = Object.freeze({
      id,
      snapshot,
      retain: jobId => {
        const item=assert();
        if (!validId(jobId) || item.retained || item.state !== "reserved") throw error("full_invalid_job_binding");
        item.retained=true;item.jobId=jobId;
        return snapshot();
      },
      recordContainment: descriptor => {
        const item=assert();
        if(!item.retained||item.process||item.containment||!validNativeRecovery(descriptor))throw error("full_invalid_job_containment");
        item.containment=Object.freeze({...descriptor});
      },
      recordProcess: identity => {
        const item=assert();
        if (!item.retained || item.process || identity?.state!=="present" || !Number.isSafeInteger(identity.pid) ||
            identity.pid<=0 || typeof identity.birth!=="string" || !identity.birth || typeof identity.scheme!=="string" || !identity.scheme)
          throw error("full_invalid_process_identity");
        item.process={...identity};return snapshot();
      },
      rootExited: () => { const item=get();if(!item)return null;item.rootExited=true; item.state="quarantined"; return snapshot(); },
      quarantine: () => { const item=get();if(!item)return null;item.state="quarantined"; return snapshot(); },
      spawnFailed: () => {
        const item=get();if(!item)return;
        if (!item.retained || item.process || item.rootExited) throw error("full_unknown_job_outcome");
        // Actual spawn failure with no PID is known absent, but durable claims
        // must still be persisted as released before a new writer may start.
        item.launchFailed=true;item.state="quarantined";
      },
      confirmRequestSettled: proof => {
        const item=get();if(!item)return false;
        // Trusted same-Core I/O receipt plus the sole store's durable ACK.
        // A Full child exit, timeout, or arbitrary caller boolean is not a receipt.
        if(item.retained||item.process||item.state!=="quarantined"||proof?.commitConfirmed!==true||proof.ownerEpoch!==item.ownerEpoch||proof.attemptId!==item.attemptId)throw error("full_reconciliation_required");
        this.#release(id);return true;
      },
      confirmRequestOwnerStopped: proof => {
        const item=get();if(!item)return false;
        // Only the Core supervisor may supply its actual Full child exit.
        // Native/retained claims always require their separate tree proof.
        if(item.retained||item.process||item.state!=="quarantined"||proof?.confirmed!==true||proof.ownerEpoch!==item.ownerEpoch)throw error("full_reconciliation_required");
        this.#release(id);return true;
      },
      finishRequest: failed => {
        const item=get();if(!item)return;
        if(!item.retained && item.state==="reserved") this.#release(id);
        else if(failed) item.state="quarantined";
      },
    });
    this.#syncSampler();
    return lease;
  }

  #describe(entry) {
    return {
      id:entry.id, owner:{...entry.identity}, ownerEpoch:entry.ownerEpoch, attemptId:entry.attemptId,
      priority:entry.priority, state:entry.state, jobId:entry.jobId,
      process:entry.process?{...entry.process}:null, rootExited:entry.rootExited, launchFailed:entry.launchFailed,
      claims:entry.claims.map(({key,mode})=>validateResourceClaim({
        resourceId:resourceId(key), taskSessionId:entry.identity.taskSessionId,
        ownerEpoch:entry.ownerEpoch, attemptId:entry.attemptId, mode, state:entry.state,
      })),
    };
  }

  #release(id) {
    if (this.active.delete(id)) this.changed();
  }

  async reconcile(id) {
    const item=this.active.get(id);
    if(!item) return {released:false,reason:"full_claim_not_active"};
    if (!item.retained || item.state !== "quarantined" || item.reconciling || typeof this.commitRelease!=="function" ||
      (!item.launchFailed&&((!item.process&&!item.containment)||typeof this.proveStopped!=="function")))
      return {released:false,reason:"full_reconciliation_required"};
    // Only an injected trusted containment/identity provider can prove the tree
    // stopped. A client boolean, missing PID, or parent exit alone is insufficient.
    item.reconciling=true;
    try {
    if(!item.launchFailed){
      let proof;
      try { proof=await this.proveStopped({...this.#describe(item),...(item.containment?{containment:item.containment}:{})}); }
      catch { return {released:false,reason:"full_reconciliation_required"}; }
      if (this.active.get(id)!==item || proof?.treeStopped!==true || proof.ownerEpoch!==item.ownerEpoch ||
          proof.attemptId!==item.attemptId || proof.jobId!==item.jobId ||
          (item.process?!sameProcessIdentity(proof.identity,item.process):!item.containment||proof.containment?.protocol!==item.containment.protocol||proof.containment?.token!==item.containment.token)) return {released:false,reason:"full_reconciliation_required"};
    }
    const claims=this.#describe(item).claims.map(claim=>({...claim,state:"released"}));
    try{if(await this.commitRelease({owner:item.identity,claims})!==true)return {released:false,reason:"full_claim_persist_failed"};}
    catch{return {released:false,reason:"full_claim_persist_failed"};}
    if(this.active.get(id)!==item)return {released:false,reason:"full_claim_not_active"};
    this.#release(id);
    return {released:true,claims};
    }finally{item.reconciling=false;}
  }

  #syncSampler() {
    const needed=[...this.pending].some(x=>x.priority==="background") || [...this.active.values()].some(x=>x.priority==="background");
    if (!needed && this.sampler) { clearInterval(this.sampler);this.sampler=null; }
    if (needed && !this.sampler) {
      this.#sample();
      this.sampler=setInterval(()=>this.#sample(),this.sampleMs);
      this.sampler.unref?.();
    }
  }

  // Diagnostics reuse this single sampler on demand. Merely enabling Full or
  // reading queue counts starts no timer and performs no process measurement.
  observeResources() {
    if(this.resourceSampleAt===null||performance.now()-this.resourceSampleAt>=this.sampleMs)this.#sample();
    return this.resourceMetrics?structuredClone(this.resourceMetrics):null;
  }

  #sample() {
    if(this.sampling)return;
    this.sampling=true;
    const sampledAt=performance.now();
    try {
      const memory=process.memoryUsage(),cpu=process.cpuUsage(),prior=this.resourceCpuBaseline;
      const windowMs=prior?sampledAt-prior.at:null;
      const cpuMs=prior?((cpu.user-prior.cpu.user)+(cpu.system-prior.cpu.system))/1000:null;
      this.resourceMetrics={source:"core-process-and-system",observedAt:this.now(),
        memory:{scope:"core-process-only",rssBytes:memory.rss,heapUsedBytes:memory.heapUsed,heapTotalBytes:memory.heapTotal,externalBytes:memory.external},
        systemMemory:{freeBytes:os.freemem(),totalBytes:os.totalmem()},
        cpu:{scope:"core-process-only",denominator:"one-logical-core",windowMs,
          percent:windowMs>0&&cpuMs>=0?cpuMs/windowMs*100:null},
        limitations:["Core metrics exclude the Full host, GUI and job children; they are not a managed process-tree budget.",
          "CPU is an observed interval for the whole Core process, not attribution to this task."]};
      this.resourceCpuBaseline={at:sampledAt,cpu};
    } catch {this.resourceMetrics=null;}
    this.resourceSampleAt=sampledAt;
    // Unknown pressure conservatively pauses background; control remains usable.
    try {
      const result=this.samplePressure();
      if(result && typeof result.then==="function") {
        this.pressure=true;
        Promise.resolve(result).then(value=>{this.pressure=value?.memoryPressure!==false || value?.diskPressure===true;},()=>{this.pressure=true;})
          .finally(()=>{this.sampling=false;this.changed();});
        return;
      }
      this.pressure=result?.memoryPressure!==false || result?.diskPressure===true;
    } catch {this.pressure=true;}
    this.sampling=false;
    // Timer is demand-driven and wakes existing lanes, never polls a task.
    if(this.sampler)this.changed();
  }

  snapshot({owner}={}) {
    const entries=[...this.active.values()];
    // Public agent config/queue metrics must never expose another task's owner
    // or job details. A trusted broker can pass its verified scoped identity.
    const scoped=owner?validateSessionIdentity(owner):null;
    const claims=scoped?entries.filter(x=>x.identity.accountId===scoped.accountId&&x.identity.agentId===scoped.agentId&&x.identity.taskSessionId===scoped.taskSessionId).map(x=>this.#describe(x)):[];
    return {pending:this.pending.size, active:entries.length, quarantined:entries.filter(x=>x.state==="quarantined").length,
      pressure:this.pressure, sampling:Boolean(this.sampler), recoveryBlocked:this.recoveryBlocked, claims,
      ...(this.resourceMetrics?{resourceMetrics:structuredClone(this.resourceMetrics)}:{})};
  }
}

// Disk admission may evict only caller-identified disposable cache entries.
// Durable checkpoint/session files are never passed to the eviction callback.
export async function ensureDisposableSpace({ freeBytes, minBytes, reclaimDisposable }) {
  if (typeof freeBytes!=="function" || typeof reclaimDisposable!=="function" || !Number.isSafeInteger(minBytes) || minBytes<0)
    throw error("full_invalid_disk_budget");
  const before=await freeBytes();
  if(Number.isFinite(before)&&before>=minBytes)return {available:true,reclaimed:false};
  if(!Number.isFinite(before))throw error("full_disk_state_unknown");
  await reclaimDisposable(minBytes-before);
  const after=await freeBytes();
  if(!Number.isFinite(after)||after<minBytes)throw error("full_disk_pressure");
  return {available:true,reclaimed:true};
}
