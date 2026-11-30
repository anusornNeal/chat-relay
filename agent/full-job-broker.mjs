import {createHash,randomUUID} from "node:crypto";
import {performance} from "node:perf_hooks";
import {FullContractError,jobIsSettled} from "../packages/full-contracts/index.mjs";
import {JOB_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION} from "../packages/full-contracts/remote-session.mjs";
import {createNativeJobProvider,verificationEnvironment} from "./full-native-job.mjs";
import {validateCommand} from "./terminal-manager.mjs";

export const AGENT_EFFECT_KEY="effects:agent";
// Survives a Full-host restart inside the same Core. This is not a second
// scheduler: it retains only the exact leases already granted by Core.
const retainedLeases=new WeakMap();
const fail=code=>new FullContractError(code);
const check=(v,code)=>{if(!v)throw fail(code);};
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const publicJob=job=>{const {requestFingerprint,verification,recovery,...result}=job;return {...result,...(verification?{verification:{checkId:verification.check.checkId,revision:verification.revision,observationState:verification.observationState}}:{})};};
const unknown=error=>["full_outcome_unknown","full_settlement_unknown","full_unavailable"].includes(error?.code);
const sameOwner=(a,b)=>a.accountId===b.accountId&&a.agentId===b.agentId&&a.taskSessionId===b.taskSessionId;
const waitBounded=async(promise,ms)=>{
  let timer;
  try{return await Promise.race([promise,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);}
  finally{clearTimeout(timer);}
};

/** Core owns native process handles and the existing admission lane. The host
 * atomically journals the job + claims before launch and outcome + release
 * only after a trusted tree-empty observation. Never replay an unknown launch. */
export async function createRemoteJobBroker({host,artifact,scheduler,terminalEnabled,workspaceFor,verifyWorkspace,canonicalKey,legacyBusy=()=>false,recoveryDirectory,onJobChanged}){
  if(!terminalEnabled||!host.operations.includes(JOB_BROKER_OPERATION))return null;
  const native=await createNativeJobProvider({artifact,recoveryDirectory:artifact.capabilities.includes("full.jobs.recovery")?recoveryDirectory:undefined});
  if(!native)return null;
  const admission=scheduler.fullAdmission,active=new Map(),attempts=new Map(),starts=new Map(),retained=new Map();
  const waitEnabled=artifact.capabilities.includes("full.jobs.wait");
  const held=retainedLeases.get(scheduler)??new Map();retainedLeases.set(scheduler,held);
  let closing=false,stuck=false;
  const changed=entry=>{try{onJobChanged?.({accountId:entry.owner.accountId,taskSessionId:entry.owner.taskSessionId,jobId:entry.jobId});}catch{}};
  const scope=(principal,taskSessionId)=>({accountId:principal.accountId,agentId:principal.agentId,taskSessionId});
  const rpc=(invocation,kind,jobId,fields={})=>host.request(JOB_BROKER_OPERATION,{invocation,kind,jobId,...fields},{taskSessionId:invocation.input.taskSessionId,timeoutMs:invocation.input.verificationCheckId?16000:8000,waitForSettlement:true});
  function prune(){
    for(const [id,value] of retained)if(Date.now()>=value.until)retained.delete(id);
    while(retained.size>16)retained.delete(retained.keys().next().value);
  }
  function released(entry){
    active.delete(entry.jobId);attempts.delete(entry.attemptId);held.delete(entry.attemptId);
    if(entry.recovery)native.discard?.(entry.recovery).catch(()=>{});
    if(entry.native)retained.set(entry.jobId,{owner:entry.owner,attemptId:entry.attemptId,ownerEpoch:entry.ownerEpoch,job:entry.job,native:entry.native,until:Date.now()+15*60*1000});
    prune();
  }
  const matches=(entry,job,owner)=>entry&&sameOwner(entry.owner,owner)&&entry.attemptId===job.attemptId&&entry.ownerEpoch===job.ownerEpoch;
  function outputFor(job,owner,afterSeq=0){
    prune();const output=active.get(job.jobId)??retained.get(job.jobId);
    return {job:publicJob(job),...(output?.native&&matches(output,job,owner)?{outputAvailable:true,...output.native.read(afterSeq)}:{outputAvailable:false,chunks:[],nextSeq:0})};
  }
  async function waitForCompletion(entry,ms){
    if(!entry.done||entry.doneObserved||closing||ms===0)return;
    // One native/durable completion subscription per job. Timed-out requests
    // remove their waiter, so repeated bounded reads cannot retain closures
    // for the lifetime of a long-running process.
    if(!entry.waiters){
      entry.waiters=new Set();
      entry.done.then(()=>{
        entry.doneObserved=true;
        for(const resolve of entry.waiters)resolve();
        entry.waiters.clear();
      });
    }
    let timer,notify;
    try{
      await new Promise(resolve=>{
        notify=resolve;entry.waiters.add(notify);
        timer=setTimeout(resolve,ms);
      });
    }finally{clearTimeout(timer);entry.waiters.delete(notify);}
  }
  async function waitAndRead(job,owner,waitMs,afterSeq=0){
    const entry=active.get(job.jobId);
    if(matches(entry,job,owner)){
      await waitForCompletion(entry,waitMs);
      // A lookup can be newer than the local entry after a lost finish ACK.
      // Never replace a newer durable observation with older local state.
      if(entry.job.lastSequence>=job.lastSequence)job=entry.job;
    }
    const completed=retained.get(job.jobId);
    if(matches(completed,job,owner)&&completed.job.lastSequence>=job.lastSequence)job=completed.job;
    const liveOwner=!!matches(active.get(job.jobId),job,owner);
    const heldClaim=matches(held.get(job.attemptId),job,owner);
    return {...outputFor(job,owner,afterSeq),settled:jobIsSettled(job)&&!liveOwner&&!heldClaim,liveOwner};
  }
  function sequence(entry,state,fields={}){
    return {jobId:entry.jobId,attemptId:entry.attemptId,ownerEpoch:host.ownerEpoch,sequence:entry.job.lastSequence+1,state,...fields};
  }
  function serial(entry,work){
    const result=entry.tail.then(work);entry.tail=result.catch(()=>{});return result;
  }
  async function refresh(entry){
    const job=await rpc(entry.invocation,"lookup",entry.jobId);
    check(job&&job.attemptId===entry.attemptId&&job.ownerEpoch===host.ownerEpoch,"full_job_owner_mismatch");
    entry.job=job;return job;
  }
  async function update(entry,state,invocation=entry.invocation){
    const result=await rpc(invocation,"event",entry.jobId,{event:sequence(entry,state)});
    check(result.acknowledged&&result.applied,"full_job_event_unsaved");
    entry.job=result.job;changed(entry);return result.job;
  }
  admission.proveStopped=async observation=>{
    const entry=held.get(observation.attemptId);
    if(!entry||entry.jobId!==observation.jobId||!sameOwner(entry.owner,observation.owner)||!entry.proof?.treeStopped)return null;
    return {...entry.proof,jobId:entry.jobId,attemptId:entry.attemptId,ownerEpoch:entry.ownerEpoch};
  };
  admission.commitRelease=async({owner,claims})=>{
    const entry=held.get(claims[0]?.attemptId);
    if(!entry||!sameOwner(entry.owner,owner)||!entry.proof?.treeStopped||claims.some(c=>c.attemptId!==entry.attemptId||c.ownerEpoch!==entry.ownerEpoch))return false;
    if(entry.durablyRecovered===true)return true;
    if(entry.ownerEpoch!==host.ownerEpoch)return false;
    // Read the authoritative sequence after a lost event ACK. This is not a
    // replay of the command, only observation of the durable journal.
    await refresh(entry);
    const reason=entry.proof.reason;
    const event=reason==="exited"?sequence(entry,"exited",{exitCode:entry.proof.exitCode}):
      reason==="outcome-unknown"?sequence(entry,"outcome-unknown",{stopConfirmed:true}):sequence(entry,"cancelled",{stopConfirmed:true,stopReason:reason});
    // Containment is already proved; an unavailable/revoked workspace
    // observation cannot turn a stopped process into an unresolved one.
    let verifiedRoot=null;
    if(entry.job.verification&&!entry.knownAbsent&&reason!=="outcome-unknown"){
      try{
        const parsed={input:entry.invocation.input,principal:entry.invocation.principal,operation:entry.invocation.operation};
        const binding=await workspaceFor(entry.invocation,parsed);
        const root=await verifyWorkspace(binding);
        if(root===entry.root)verifiedRoot=root;
      }catch{}
    }
    const result=await rpc(entry.invocation,"finish",entry.jobId,{event,verifiedRoot,environment:verificationEnvironment(artifact.artifactId)});
    if(!result.acknowledged||!result.released)return false;
    entry.job=result.job;changed(entry);return true;
  };
  async function markUnknown(entry){
    entry.lease.quarantine();entry.recoveryRequired=true;
    try{
      await refresh(entry);
      if(!["exited","cancelled","outcome-unknown"].includes(entry.job.state)){
        const result=await rpc(entry.invocation,"finish",entry.jobId,{event:sequence(entry,"outcome-unknown")});
        entry.job=result.job;changed(entry);
      }
    }catch{}
    return false;
  }
  async function settle(entry,proof){
    entry.proof=proof;
    if(!proof.treeStopped)return markUnknown(entry);
    if(!entry.knownAbsent)entry.lease.rootExited();
    const result=await admission.reconcile(entry.lease.id);
    if(!result.released)return false;
    released(entry);return true;
  }
  function observe(entry){
    const ready=entry.native.ready.then(identity=>{
      entry.lease.recordProcess(identity);
      return serial(entry,async()=>{
        if(entry.job.state==="accepted")await update(entry,"running");
      });
    }).catch(error=>{entry.native.cancel();throw error;});
    ready.catch(()=>{});
    entry.done=(async()=>{
      const result=await entry.native.completion;
      await ready.catch(()=>{});
      return serial(entry,()=>settle(entry,result));
    })().catch(()=>{entry.lease.quarantine();return false;});
    return ready;
  }

  async function refreshRecoveryGate(){
    const health=await host.request(RESOURCE_HEALTH_OPERATION,{},{timeoutMs:1000});
    check(Number.isSafeInteger(health?.unresolved)&&health.unresolved>=0,"full_recovery_state_unknown");
    admission.setRecoveryBlocked(health.unresolved>0||[...held.values()].some(e=>e.ownerEpoch!==host.ownerEpoch||e.recoveryRequired));
  }
  async function releaseRecovered(entry,proof,job){
    entry.proof={...proof,identity:entry.lease.snapshot().process,containment:entry.recovery};
    entry.job=job??entry.job;entry.durablyRecovered=true;entry.recoveryRequired=false;
    entry.lease.quarantine();
    const result=await admission.reconcile(entry.lease.id);
    if(result.released){entry.releaseLocal();changed(entry);}
    return result.released;
  }
  async function recoverRecord(record){
    if(!native.recover||!record.recovery)return {released:false};
    const entry=held.get(record.attemptId);
    if(entry)check(entry.jobId===record.jobId&&entry.ownerEpoch===record.ownerEpoch&&sameOwner(entry.owner,record),"full_job_owner_mismatch");
    const work=async()=>{
      const proof=await native.recover(record.recovery);
      if(!proof.treeStopped)return {released:false};
      const saved=await host.request(JOB_BROKER_OPERATION,{kind:"recover",taskSessionId:record.taskSessionId,jobId:record.jobId,attemptId:record.attemptId,previousOwnerEpoch:record.ownerEpoch,proof},{taskSessionId:record.taskSessionId,timeoutMs:8000});
      check(saved.acknowledged&&saved.released,"full_job_event_unsaved");
      if(entry){
        const released=await releaseRecovered(entry,proof,saved.job);
        return {released,job:saved.job};
      }
      await native.discard?.(record.recovery);
      changed({owner:record,jobId:record.jobId});return {released:true,job:saved.job};
    };
    return entry?serial(entry,work):work();
  }
  async function recoverStartup(){
    if(!native.recover)return;
    // Stop scheduling work after five seconds. A last already-started native
    // observation/store commit may take up to 5s+8s, then one 1s health read.
    // Remaining work stays fenced and uses explicit per-job reconciliation.
    const deadline=performance.now()+5000;
    admission.setRecoveryBlocked(true);
    let after="",pages=0;
    do{
      if(performance.now()>=deadline)break;
      const page=await host.request(JOB_BROKER_OPERATION,{kind:"recovery-list",after},{timeoutMs:8000});
      check(Array.isArray(page?.items)&&page.items.length<=32,"full_recovery_state_unknown");
      for(const record of page.items){if(performance.now()>=deadline)break;await recoverRecord(record);}
      after=page.next;
    }while(after&&++pages<8);
    for(const entry of [...held.values()]){
      if(performance.now()>=deadline)break;
      if(entry.ownerEpoch===host.ownerEpoch)continue;
      // A lost reservation/finalization ACK may correspond to no durable job
      // or an already committed terminal job. Observe it; never replay launch.
      const job=await host.request(JOB_BROKER_OPERATION,{invocation:entry.invocation,kind:"lookup",jobId:entry.jobId},{taskSessionId:entry.owner.taskSessionId,timeoutMs:8000});
      if(job&&(!jobIsSettled(job)||job.attemptId!==entry.attemptId||job.ownerEpoch!==entry.ownerEpoch))continue;
      if(!job&&!entry.knownAbsent)continue;
      if(performance.now()>=deadline)break;
      await serial(entry,async()=>{
        const proof=await native.recover(entry.recovery);
        if(proof.treeStopped)await releaseRecovered(entry,proof,job);
      });
    }
    await refreshRecoveryGate();
  }

  async function start(invocation,parsed,jobId,requestFingerprint){
    const {principal,input}=parsed;
    validateCommand(input.command);
    const old=await rpc(invocation,"lookup",jobId);
    if(old){check(old.requestFingerprint===requestFingerprint,"full_idempotency_conflict");return {disposition:"retry",job:old};}
    check(!closing&&!admission.recoveryBlocked,"full_recovery_blocked");
    const binding=await workspaceFor(invocation,parsed);
    check(["git","artifact"].includes(binding?.workspaceKind)&&binding.state==="ready","full_workspace_not_ready");
    check(!input.verificationCheckId||binding.workspaceKind==="git","full_verification_code_workspace_required");
    // Arbitrary terminal grants are not a filesystem sandbox. Serialize them
    // against all Full workspace effects, including disjoint owned directories.
    const claims=[{key:AGENT_EFFECT_KEY,mode:"exclusive"},{key:"workspace:"+binding.workspaceId,mode:"write"},
      ...(binding.workspaceKind==="git"?[{key:"git:"+await canonicalKey(binding.primaryRootRef),mode:"exclusive"}]:[]),
      {key:await canonicalKey(binding.rootRef),mode:"write"}];
    const owner=scope(principal,input.taskSessionId),attemptId=randomUUID();
    return scheduler.runFull("terminal.start",async(_meta,lease)=>{
      check(!closing&&!legacyBusy(),"full_legacy_effect_active");
      const current=await workspaceFor(invocation,parsed);
      check(current?.workspaceId===binding.workspaceId&&current.rootRef===binding.rootRef,"full_workspace_conflict");
      const root=await verifyWorkspace(current);
      check(!closing&&!legacyBusy(),"full_legacy_effect_active");
      const recovery=native.prepare?await native.prepare():undefined;
      let saved;
      try{
        saved=await rpc(invocation,"reserve",jobId,{workspaceId:binding.workspaceId,attemptId,requestFingerprint,claims:lease.snapshot().claims,...(recovery?{recovery}:{}),...(input.verificationCheckId?{verifiedRoot:root,environment:verificationEnvironment(artifact.artifactId)}:{})});
      }catch(error){
        // A transport loss can hide a committed reservation. No process is
        // launched; do not give away the possibly durable claim.
        if(unknown(error)){
          lease.retain(jobId);if(recovery)lease.recordContainment(recovery);lease.spawnFailed();stuck=true;
          const entry={owner,attemptId,ownerEpoch:host.ownerEpoch,jobId,invocation,lease,root,recovery,job:null,native:null,proof:null,tail:Promise.resolve(),knownAbsent:true,recoveryRequired:true};
          entry.releaseLocal=()=>{held.delete(attemptId);stuck=false;if(recovery)native.discard?.(recovery).catch(()=>{});};held.set(attemptId,entry);
        }else if(recovery)await native.discard?.(recovery);
        throw error;
      }
      check(saved.acknowledged===true,"full_job_intent_unsaved");
      if(saved.disposition==="retry"){if(recovery)await native.discard?.(recovery);return {disposition:"retry",job:saved.job};}
      lease.retain(jobId);
      if(recovery)lease.recordContainment(recovery);
      const entry={owner,attemptId,ownerEpoch:host.ownerEpoch,jobId,invocation,lease,root,recovery,job:saved.job,native:null,proof:null,tail:Promise.resolve(),done:null,knownAbsent:false};
      entry.releaseLocal=()=>released(entry);held.set(attemptId,entry);changed(entry);
      active.set(jobId,entry);attempts.set(attemptId,entry);
      try{
        if(closing)throw fail("full_cancelled_before_start");
        entry.native=await native.launch(input.command,root,input.timeoutMs,recovery);
      }catch(error){
        // A synchronous pre-launch failure means no child handle was created.
        entry.knownAbsent=true;lease.spawnFailed();
        entry.done=serial(entry,()=>settle(entry,{treeStopped:true,reason:"cancelled"})).catch(()=>false);
        await entry.done;throw error;
      }
      await observe(entry);
      return {disposition:"accepted",job:entry.job,containment:native.containment,scope:"bound-cwd-not-sandbox"};
    },{owner,ownerEpoch:host.ownerEpoch,attemptId,claims,priority:"task",dependenciesReady:true});
  }
  async function dispatch(invocation,parsed){
    const {principal,input,operation}=parsed;
    const owner=scope(principal,input.taskSessionId);
    check(input.waitMs===undefined||waitEnabled,"full_capability_unavailable");
    if(operation==="full.job.start"){
      const jobId="job-"+hash([owner.accountId,owner.agentId,owner.taskSessionId,input.idempotencyKey]).slice(0,48);
      const fingerprint=hash([input.command,input.timeoutMs,...(input.verificationCheckId?[input.verificationCheckId]:[])]);
      const existing=starts.get(jobId);
      let result;
      if(existing){
        check(existing.fingerprint===fingerprint,"full_idempotency_conflict");
        result=await existing.promise;
      }else{
        const promise=Promise.resolve().then(()=>start(invocation,parsed,jobId,fingerprint));
        starts.set(jobId,{owner,fingerprint,promise});
        try{result=await promise;}finally{starts.delete(jobId);}
      }
      // Share acceptance only. Each idempotent caller chooses its own bounded
      // observation without delaying a concurrent caller that did not opt in.
      return input.waitMs===undefined?{...result,job:publicJob(result.job)}:{...result,...await waitAndRead(result.job,owner,input.waitMs)};
    }
    const job=await rpc(invocation,"lookup",input.jobId);
    check(job,"full_unauthorized");
    const entry=active.get(input.jobId);
    if(operation==="full.job.status")return {job:publicJob(job),liveOwner:!!entry&&sameOwner(entry.owner,owner)};
    if(operation==="full.job.read"){
      return input.waitMs===undefined?outputFor(job,owner,input.afterSeq??0):waitAndRead(job,owner,input.waitMs,input.afterSeq??0);
    }
    if(operation==="full.job.reconcile"){
      if(!entry&&job.requestFingerprint&&jobIsSettled(job))return {released:true,job:publicJob(job)};
      if(native.recover&&job.recovery&&(!entry||!entry.proof?.treeStopped)){
        const result=await recoverRecord({...owner,jobId:job.jobId,attemptId:job.attemptId,ownerEpoch:job.ownerEpoch,recovery:job.recovery});
        if(result.released){await refreshRecoveryGate();return {released:true,job:publicJob(result.job)};}
      }
      if(!entry){check(job.requestFingerprint&&jobIsSettled(job),"full_job_reconciliation_required");return {released:true,job:publicJob(job)};}
      check(sameOwner(entry.owner,owner)&&entry.proof?.treeStopped,"full_job_reconciliation_required");
      return serial(entry,async()=>{
        if(!active.has(entry.jobId))return {released:true,job:publicJob(entry.job)};
        const result=await admission.reconcile(entry.lease.id);
        if(result.released)released(entry);
        return {released:result.released,job:publicJob(entry.job),reason:result.reason};
      });
    }
    check(operation==="full.job.cancel","full_capability_unavailable");
    if(jobIsSettled(job))return {job:publicJob(job),requested:false};
    check(entry?.native&&sameOwner(entry.owner,owner),"full_job_reconciliation_required");
    return serial(entry,async()=>{
      if(jobIsSettled(entry.job))return {job:publicJob(entry.job),requested:false};
      try{if(entry.job.state!=="cancel-requested"&&entry.job.state!=="outcome-unknown")await update(entry,"cancel-requested",invocation);}
      finally{entry.native.cancel();}
      return {job:publicJob(entry.job),requested:true,stopConfirmed:false};
    });
  }
  async function close(){
    closing=true;
    for(const entry of active.values())entry.native?.cancel();
    const pending=()=>Promise.allSettled([...starts.values()].map(s=>s.promise).concat([...active.values()].map(e=>e.done).filter(Boolean))).then(()=>true);
    await waitBounded(pending(),6000);
    for(const entry of active.values())if(entry.native&&!entry.native.settled)entry.native.force();
    await waitBounded(pending(),3000);
    return active.size===0&&!stuck&&starts.size===0;
  }
  function assertSessionIdle(owner){
    check(![...active.values(),...held.values(),...starts.values()].some(entry=>sameOwner(entry.owner,owner)),"full_session_busy");
  }
  function forgetSession(owner){
    // Called only after durable logical deletion. Never cancel a process or
    // release a lease here; admission and durable guards must already be idle.
    for(const [jobId,entry] of retained)if(sameOwner(entry.owner,owner))retained.delete(jobId);
  }
  await recoverStartup();
  return Object.freeze({dispatch,close,assertSessionIdle,forgetSession,waitEnabled,recoveryEnabled:!!native.recover,blocksLegacyEffects:()=>stuck||starts.size>0||active.size>0||held.size>0});
}
