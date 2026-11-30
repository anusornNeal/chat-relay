import {createHash,randomUUID} from "node:crypto";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {JOB_BROKER_OPERATION} from "../packages/full-contracts/remote-session.mjs";
import {createNativeJobProvider,verificationEnvironment} from "./full-native-job.mjs";
import {validateCommand} from "./terminal-manager.mjs";

export const AGENT_EFFECT_KEY="effects:agent";
const fail=code=>new FullContractError(code);
const check=(v,code)=>{if(!v)throw fail(code);};
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const publicJob=job=>{const {requestFingerprint,verification,...result}=job;return {...result,...(verification?{verification:{checkId:verification.check.checkId,revision:verification.revision,observationState:verification.observationState}}:{})};};
const unknown=error=>["full_outcome_unknown","full_settlement_unknown","full_unavailable","full_control_queue_full"].includes(error?.code);
const sameOwner=(a,b)=>a.accountId===b.accountId&&a.agentId===b.agentId&&a.taskSessionId===b.taskSessionId;
const waitBounded=async(promise,ms)=>{
  let timer;
  try{return await Promise.race([promise,new Promise(resolve=>{timer=setTimeout(()=>resolve(false),ms);})]);}
  finally{clearTimeout(timer);}
};

/** Core owns native process handles and the existing admission lane. The host
 * atomically journals the job + claims before launch and outcome + release
 * only after a trusted tree-empty observation. Never replay an unknown launch. */
export async function createRemoteJobBroker({host,artifact,scheduler,terminalEnabled,workspaceFor,verifyWorkspace,canonicalKey,legacyBusy=()=>false}){
  if(!terminalEnabled||!host.operations.includes(JOB_BROKER_OPERATION))return null;
  const native=await createNativeJobProvider({artifact});
  if(!native)return null;
  const admission=scheduler.fullAdmission,active=new Map(),attempts=new Map(),starts=new Map(),retained=new Map();
  let closing=false,stuck=false;
  const scope=(principal,taskSessionId)=>({accountId:principal.accountId,agentId:principal.agentId,taskSessionId});
  const rpc=(invocation,kind,jobId,fields={})=>host.request(JOB_BROKER_OPERATION,{invocation,kind,jobId,...fields},{taskSessionId:invocation.input.taskSessionId,timeoutMs:invocation.input.verificationCheckId?16000:8000,waitForSettlement:true});
  function prune(){
    for(const [id,value] of retained)if(Date.now()>=value.until)retained.delete(id);
    while(retained.size>16)retained.delete(retained.keys().next().value);
  }
  function released(entry){
    active.delete(entry.jobId);attempts.delete(entry.attemptId);
    if(entry.native)retained.set(entry.jobId,{owner:entry.owner,native:entry.native,until:Date.now()+15*60*1000});
    prune();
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
    entry.job=result.job;return result.job;
  }
  admission.proveStopped=async observation=>{
    const entry=attempts.get(observation.attemptId);
    if(!entry||entry.jobId!==observation.jobId||!sameOwner(entry.owner,observation.owner)||!entry.proof?.treeStopped)return null;
    return {...entry.proof,jobId:entry.jobId,attemptId:entry.attemptId,ownerEpoch:host.ownerEpoch};
  };
  admission.commitRelease=async({owner,claims})=>{
    const entry=attempts.get(claims[0]?.attemptId);
    if(!entry||!sameOwner(entry.owner,owner)||!entry.proof?.treeStopped)return false;
    // Read the authoritative sequence after a lost event ACK. This is not a
    // replay of the command, only observation of the durable journal.
    await refresh(entry);
    const reason=entry.proof.reason;
    const event=reason==="exited"?sequence(entry,"exited",{exitCode:entry.proof.exitCode}):sequence(entry,"cancelled",{stopConfirmed:true,stopReason:reason});
    // Containment is already proved; an unavailable/revoked workspace
    // observation cannot turn a stopped process into an unresolved one.
    let verifiedRoot=null;
    if(entry.job.verification&&!entry.knownAbsent){
      try{
        const parsed={input:entry.invocation.input,principal:entry.invocation.principal,operation:entry.invocation.operation};
        const binding=await workspaceFor(entry.invocation,parsed);
        const root=await verifyWorkspace(binding);
        if(root===entry.root)verifiedRoot=root;
      }catch{}
    }
    const result=await rpc(entry.invocation,"finish",entry.jobId,{event,verifiedRoot,environment:verificationEnvironment(artifact.artifactId)});
    if(!result.acknowledged||!result.released)return false;
    entry.job=result.job;return true;
  };
  async function markUnknown(entry){
    entry.lease.quarantine();
    try{
      await refresh(entry);
      if(!["exited","cancelled","outcome-unknown"].includes(entry.job.state)){
        const result=await rpc(entry.invocation,"finish",entry.jobId,{event:sequence(entry,"outcome-unknown")});
        entry.job=result.job;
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
  async function start(invocation,parsed,jobId,requestFingerprint){
    const {principal,input}=parsed;
    check(!closing&&!admission.recoveryBlocked,"full_recovery_blocked");
    validateCommand(input.command);
    const old=await rpc(invocation,"lookup",jobId);
    if(old){check(old.requestFingerprint===requestFingerprint,"full_idempotency_conflict");return {disposition:"retry",job:publicJob(old)};}
    const binding=await workspaceFor(invocation,parsed);
    check(binding?.workspaceKind==="git"&&binding.state==="ready","full_workspace_not_ready");
    // Arbitrary terminal grants are not a filesystem sandbox. Serialize them
    // against all Full workspace effects, including disjoint worktrees.
    const claims=[{key:AGENT_EFFECT_KEY,mode:"exclusive"},{key:"workspace:"+binding.workspaceId,mode:"write"},
      {key:"git:"+await canonicalKey(binding.primaryRootRef),mode:"exclusive"},{key:await canonicalKey(binding.rootRef),mode:"write"}];
    const owner=scope(principal,input.taskSessionId),attemptId=randomUUID();
    return scheduler.runFull("terminal.start",async(_meta,lease)=>{
      check(!closing&&!legacyBusy(),"full_legacy_effect_active");
      const current=await workspaceFor(invocation,parsed);
      check(current?.workspaceId===binding.workspaceId&&current.rootRef===binding.rootRef,"full_workspace_conflict");
      const root=await verifyWorkspace(current);
      check(!closing&&!legacyBusy(),"full_legacy_effect_active");
      let saved;
      try{
        saved=await rpc(invocation,"reserve",jobId,{workspaceId:binding.workspaceId,attemptId,requestFingerprint,claims:lease.snapshot().claims,...(input.verificationCheckId?{verifiedRoot:root,environment:verificationEnvironment(artifact.artifactId)}:{})});
      }catch(error){
        // A transport loss can hide a committed reservation. No process is
        // launched; do not give away the possibly durable claim.
        if(unknown(error)){lease.retain(jobId);lease.quarantine();stuck=true;}
        throw error;
      }
      check(saved.acknowledged===true,"full_job_intent_unsaved");
      if(saved.disposition==="retry")return {disposition:"retry",job:publicJob(saved.job)};
      lease.retain(jobId);
      const entry={owner,attemptId,jobId,invocation,lease,root,job:saved.job,native:null,proof:null,tail:Promise.resolve(),done:null,knownAbsent:false};
      active.set(jobId,entry);attempts.set(attemptId,entry);
      try{
        if(closing)throw fail("full_cancelled_before_start");
        entry.native=native.launch(input.command,root,input.timeoutMs);
      }catch(error){
        // A synchronous pre-launch failure means no child handle was created.
        entry.knownAbsent=true;lease.spawnFailed();
        entry.done=serial(entry,()=>settle(entry,{treeStopped:true,reason:"cancelled"})).catch(()=>false);
        await entry.done;throw error;
      }
      await observe(entry);
      return {disposition:"accepted",job:publicJob(entry.job),containment:"windows-job-object",scope:"bound-cwd-not-sandbox"};
    },{owner,ownerEpoch:host.ownerEpoch,attemptId,claims,priority:"task",dependenciesReady:true});
  }
  async function dispatch(invocation,parsed){
    const {principal,input,operation}=parsed;
    const owner=scope(principal,input.taskSessionId);
    if(operation==="full.job.start"){
      const jobId="job-"+hash([owner.accountId,owner.agentId,owner.taskSessionId,input.idempotencyKey]).slice(0,48);
      const fingerprint=hash([input.command,input.timeoutMs,...(input.verificationCheckId?[input.verificationCheckId]:[])]);
      const existing=starts.get(jobId);
      if(existing){check(existing.fingerprint===fingerprint,"full_idempotency_conflict");return existing.promise;}
      const promise=Promise.resolve().then(()=>start(invocation,parsed,jobId,fingerprint));
      starts.set(jobId,{fingerprint,promise});
      try{return await promise;}finally{starts.delete(jobId);}
    }
    const job=await rpc(invocation,"lookup",input.jobId);
    check(job,"full_unauthorized");
    const entry=active.get(input.jobId);
    if(operation==="full.job.status")return {job:publicJob(job),liveOwner:!!entry&&sameOwner(entry.owner,owner)};
    if(operation==="full.job.read"){
      prune();const output=entry??retained.get(input.jobId);
      return {job:publicJob(job),...(output?.native&&sameOwner(output.owner,owner)?{outputAvailable:true,...output.native.read(input.afterSeq??0)}:{outputAvailable:false,chunks:[],nextSeq:0})};
    }
    if(operation==="full.job.reconcile"){
      if(!entry){check(job.requestFingerprint&&["exited","cancelled"].includes(job.state),"full_job_reconciliation_required");return {released:true,job:publicJob(job)};}
      check(sameOwner(entry.owner,owner)&&entry.proof?.treeStopped,"full_job_reconciliation_required");
      return serial(entry,async()=>{
        if(!active.has(entry.jobId))return {released:true,job:publicJob(entry.job)};
        const result=await admission.reconcile(entry.lease.id);
        if(result.released)released(entry);
        return {released:result.released,job:publicJob(entry.job),reason:result.reason};
      });
    }
    check(operation==="full.job.cancel","full_capability_unavailable");
    if(["exited","cancelled"].includes(job.state))return {job:publicJob(job),requested:false};
    check(entry?.native&&sameOwner(entry.owner,owner),"full_job_reconciliation_required");
    return serial(entry,async()=>{
      if(["exited","cancelled"].includes(entry.job.state))return {job:publicJob(entry.job),requested:false};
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
  return Object.freeze({dispatch,close,blocksLegacyEffects:()=>stuck||starts.size>0||active.size>0});
}
