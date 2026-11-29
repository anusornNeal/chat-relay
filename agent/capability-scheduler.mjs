import { FullResourceAdmission } from "./full-resources.mjs";

const DEFAULT_QUEUE_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_QUEUED = 64;

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

function queueError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export class BoundedLane {
  constructor(options = {}) {
    this.name = String(options.name || "lane");
    this.concurrency = boundedInteger(options.concurrency, 1, 1, 64);
    this.maxQueued = boundedInteger(options.maxQueued, DEFAULT_MAX_QUEUED, 1, 512);
    this.queueTimeoutMs = boundedInteger(options.queueTimeoutMs, DEFAULT_QUEUE_TIMEOUT_MS, 100, 120_000);
    this.active = 0;
    this.queue = [];
    this.fullAdmission = options.fullAdmission ?? null;
  }

  run(work) {
    if (typeof work !== "function") return Promise.reject(queueError("invalid_work"));
    return new Promise((resolve, reject) => {
      const job = { work, resolve, reject, timer: null, enqueuedAt: Date.now() };
      if (this.active < this.concurrency && (!this.fullAdmission || !this.queue.length)) {
        this.#start(job);
        return;
      }
      if (this.queue.length >= this.maxQueued) {
        reject(queueError("queue_full"));
        return;
      }
      job.timer = setTimeout(() => {
        const index = this.queue.indexOf(job);
        if (index < 0) return;
        this.queue.splice(index, 1);
        reject(queueError("queue_timeout"));
      }, this.queueTimeoutMs);
      this.queue.push(job);
      if(this.fullAdmission)this.#drain();
    });
  }

  runAdmitted(work, options) {
    if(!this.fullAdmission)return Promise.reject(queueError("full_unavailable"));
    if(typeof work!=="function")return Promise.reject(queueError("invalid_work"));
    if(options?.dependenciesReady!==true)return Promise.reject(queueError("full_dependency_not_ready"));
    if(options.signal?.aborted)return Promise.reject(queueError("full_cancelled_before_start"));
    return new Promise((resolve,reject)=>{
      if(this.queue.length>=this.maxQueued)return reject(queueError("queue_full"));
      const job={work,resolve,reject,timer:null,enqueuedAt:this.fullAdmission.now(),signal:options.signal};
      try{
        job.ticket=this.fullAdmission.register({...options,ready:()=>this.active<this.concurrency});
      }catch(error){reject(error);return;}
      const cancel=code=>{
        const index=this.queue.indexOf(job);
        if(index<0)return;
        this.queue.splice(index,1);
        this.fullAdmission.withdraw(job.ticket);
        this.#clearWait(job);
        reject(queueError(code));
        this.#drain();
      };
      job.abort=()=>cancel("full_cancelled_before_start");
      job.timer=setTimeout(()=>cancel("queue_timeout"),
        boundedInteger(options.queueTimeoutMs,this.queueTimeoutMs,100,this.queueTimeoutMs));
      job.signal?.addEventListener("abort",job.abort,{once:true});
      this.queue.push(job);
      this.#drain();
    });
  }

  wake(){if(this.fullAdmission)this.#drain();}

  #clearWait(job){
    if(job.timer)clearTimeout(job.timer);
    if(job.abort)job.signal?.removeEventListener("abort",job.abort);
  }

  snapshot() {
    return {
      concurrency: this.concurrency,
      active: this.active,
      queued: this.queue.length,
      maxQueued: this.maxQueued,
      queueTimeoutMs: this.queueTimeoutMs,
    };
  }

  #start(job) {
    if (job.timer) clearTimeout(job.timer);
    if (job.abort) job.signal?.removeEventListener("abort",job.abort);
    this.active += 1;
    const queueWaitMs = Math.max(0, Date.now() - job.enqueuedAt);
    const metadata = {
      lane: this.name,
      queueWaitMs,
      queueDepthAtStart: this.queue.length,
      activeAtStart: this.active,
    };
    if(job.lease){
      Promise.resolve()
        .then(()=>{if(job.signal?.aborted)throw queueError("full_cancelled_before_start");return job.work(metadata,job.lease);})
        .then(value=>{job.lease.finishRequest(false);job.resolve(value);},
          error=>{job.lease.finishRequest(true);job.reject(error);})
        .finally(()=>{this.active-=1;this.#drain();this.fullAdmission.changed();});
      return;
    }
    Promise.resolve()
      .then(() => job.work(metadata))
      .then(job.resolve, job.reject)
      .finally(() => {
        this.active -= 1;
        this.#drain();
        this.fullAdmission?.changed();
      });
  }

  #drain() {
    if(!this.fullAdmission){
      while(this.active<this.concurrency&&this.queue.length>0)this.#start(this.queue.shift());
      return;
    }
    const rank=job=>job.ticket?this.fullAdmission.rank(job.ticket):2;
    while(this.active<this.concurrency&&this.queue.length>0){
      const ordered=[...this.queue].sort((a,b)=>rank(b)-rank(a)||a.enqueuedAt-b.enqueuedAt);
      let next=null;
      for(const job of ordered){
        if(!job.ticket){next=job;break;}
        const lease=this.fullAdmission.tryGrant(job.ticket);
        if(lease){job.lease=lease;next=job;break;}
      }
      if(!next)break;
      this.queue.splice(this.queue.indexOf(next),1);
      this.#start(next);
    }
  }
}

export class CapabilityScheduler {
  constructor(options = {}) {
    const maxQueued = boundedInteger(options.maxQueued, DEFAULT_MAX_QUEUED, 1, 512);
    const queueTimeoutMs = boundedInteger(options.queueTimeoutMs, DEFAULT_QUEUE_TIMEOUT_MS, 100, 120_000);
    this.fullAdmission = options.full === true ? new FullResourceAdmission(options.fullResourceOptions) : null;
    const lane = (name, concurrency) => new BoundedLane({ name, concurrency, maxQueued, queueTimeoutMs, fullAdmission:this.fullAdmission });

    this.lanes = new Map([
      ["agent", lane("agent", options.agentConcurrency ?? 4)],
      ["filesystem", lane("filesystem", options.fileConcurrency ?? 8)],
      ["process", lane("process", options.processConcurrency ?? 4)],
      ["terminalExec", lane("terminalExec", options.terminalExecConcurrency ?? 4)],
      ["terminalControl", lane("terminalControl", options.terminalControlConcurrency ?? 8)],
      ["terminalWait", new BoundedLane({
        name: "terminalWait",
        concurrency: options.terminalWaitConcurrency ?? 2,
        maxQueued: 2,
        queueTimeoutMs: 1000,
        fullAdmission:this.fullAdmission,
      })],
      ["desktopRead", lane("desktopRead", options.desktopReadConcurrency ?? 2)],
    ]);
    if(this.fullAdmission)this.fullAdmission.subscribe(()=>{for(const lane of this.lanes.values())lane.wake();});
  }

  run(action, work) {
    const lane = this.#laneFor(action);
    return lane ? lane.run(work) : Promise.resolve().then(work);
  }

  // Trusted Core broker only. Dependencies must already be ready; this method
  // never waits for child work while occupying a parent lane or reservation.
  runFull(action,work,options){
    if(!this.fullAdmission)return Promise.reject(queueError("full_unavailable"));
    const lane=this.#laneFor(action)??this.lanes.get("agent");
    return lane.runAdmitted(work,options);
  }

  snapshot() {
    const lanes=Object.fromEntries([...this.lanes.entries()].map(([name,lane])=>[name,lane.snapshot()]));
    if(this.fullAdmission)lanes.fullResources=this.fullAdmission.snapshot();
    return lanes;
  }

  #laneFor(action) {
    const value = String(action || "unknown");
    if (value.startsWith("fs.")) return this.lanes.get("filesystem");
    if (value.startsWith("process.")) return this.lanes.get("process");
    if (value === "terminal.exec" || value === "terminal.exec.compact") return this.lanes.get("terminalExec");
    if (value === "terminal.read.wait") return this.lanes.get("terminalWait");
    if (value.startsWith("terminal.")) return this.lanes.get("terminalControl");
    if (["desktop.screenshot", "desktop.clipboard.read", "desktop.window.list"].includes(value)) {
      return this.lanes.get("desktopRead");
    }
    if (value.startsWith("desktop.")) return null;
    return this.lanes.get("agent");
  }
}

export { boundedInteger };
