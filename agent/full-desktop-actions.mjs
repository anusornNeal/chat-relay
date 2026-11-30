import {createHash,randomUUID} from "node:crypto";
import {FullContractError} from "../packages/full-contracts/index.mjs";
import {DESKTOP_BROKER_OPERATION,RESOURCE_HEALTH_OPERATION} from "../packages/full-contracts/remote-session.mjs";
import {AGENT_EFFECT_KEY} from "./full-job-broker.mjs";
const check=(ok,code)=>{if(!ok)throw new FullContractError(code);};
const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const unresolved=error=>["full_outcome_unknown","full_settlement_unknown","full_unavailable"].includes(error?.code);
const sameCoreReceipts=new WeakMap();
const timing=result=>Object.fromEntries(Object.entries(result?.timing??{}).filter(([key,value])=>
  ["queueWaitMs","inputMs","explicitWaitMs","settleMs","workerMs","managerMs","totalMs","requestedActions","executedActions"].includes(key)&&Number.isFinite(value)&&value>=0));

/** Uses the existing Core DesktopManager and scheduler. Desktop input can
 * affect arbitrary applications/files, so it holds the same agent-wide
 * exclusive effect claim as arbitrary shell jobs. Delivery is not app success.
 * No screenshot, clipboard value, action text, window title or result is persisted. */
export async function createRemoteDesktopActions({host,artifact,scheduler,desktop,legacyBusy=()=>false}){
  const config=desktop?.getConfig?.();
  if(!artifact.capabilities.includes("full.desktop")||!host.operations.includes(DESKTOP_BROKER_OPERATION)||!config?.enabled||!config.supported)return null;
  check(scheduler?.fullAdmission&&typeof desktop.listWindows==="function"&&typeof desktop.step==="function","full_capability_unavailable");
  const held=sameCoreReceipts.get(scheduler)??new Map();sameCoreReceipts.set(scheduler,held);
  const running=new Map();
  let closing=false,starts=0;
  const rpc=(invocation,kind,fields={})=>host.request(DESKTOP_BROKER_OPERATION,{invocation,kind,...fields},
    {taskSessionId:invocation.input.taskSessionId,timeoutMs:8000,waitForSettlement:true});
  const fields=entry=>({attemptId:entry.attemptId,requestFingerprint:entry.fingerprint});
  async function health(){
    const result=await host.request(RESOURCE_HEALTH_OPERATION,undefined,{timeoutMs:1000});
    check(Number.isSafeInteger(result?.unresolved)&&result.unresolved>=0,"full_recovery_state_unknown");
    scheduler.fullAdmission.setRecoveryBlocked(result.unresolved>0||held.size>0);
  }
  function fence(entry){
    entry.lease.quarantine();held.set(entry.attemptId,entry);scheduler.fullAdmission.setRecoveryBlocked(true);
  }
  async function reconcile(entry){
    if(!entry.receiptKnown)return false;
    const prior=await rpc(entry.invocation,"lookup",fields(entry));
    if(prior){
      const saved=await rpc(entry.invocation,"finish",{...fields(entry),previousOwnerEpoch:entry.epoch,state:"released",notIssued:entry.notIssued});
      check(saved?.acknowledged===true&&saved.deliveryState===(entry.notIssued?"not-dispatched":"settled"),"full_desktop_receipt_pending");
    }else check(entry.notIssued===true,"full_desktop_intent_required");
    // Exact same-Core receipt + authoritative durable finish/absence ACK.
    entry.lease.confirmRequestSettled({commitConfirmed:true,ownerEpoch:entry.epoch,attemptId:entry.attemptId});
    held.delete(entry.attemptId);await health();return true;
  }
  for(const entry of [...held.values()]){
    try{await reconcile(entry);}catch{/* missing/unknown receipt stays fenced */}
  }
  if(held.size)scheduler.fullAdmission.setRecoveryBlocked(true);
  async function dispatch(invocation,parsed){
    check(!closing,"full_unavailable");
    const {input,principal,operation}=parsed,taskSessionId=input.taskSessionId;
    const step=operation==="full.desktop.step";
    if(step)starts++; // Fence new legacy mutations before the first await.
    try{
      const binding=await rpc(invocation,"snapshot");
      const owner={accountId:principal.accountId,agentId:principal.agentId,taskSessionId};
      const attemptId=step?"desktop-"+hash([principal.accountId,principal.agentId,taskSessionId,input.idempotencyKey]):randomUUID();
      const fingerprint=hash([binding.workspaceId,input.actions??null,input.settleMs??null]);
      if(step){
        const active=running.get(attemptId);
        if(active){check(active.fingerprint===fingerprint,"full_idempotency_conflict");return {attemptId,deliveryState:"running",replayed:false,applicationOutcome:"not-verified"};}
        let prior=await rpc(invocation,"lookup",{attemptId,requestFingerprint:fingerprint});
        const receipt=held.get(attemptId);
        if(receipt?.receiptKnown){await reconcile(receipt);prior=await rpc(invocation,"lookup",{attemptId,requestFingerprint:fingerprint});}
        if(prior){
          if(["settled","not-dispatched"].includes(prior.deliveryState)&&scheduler.fullAdmission.recoveryBlocked)await health();
          const state=receipt?.notIssued&&!held.has(attemptId)?"not-dispatched":prior.deliveryState;
          return {attemptId,deliveryState:state,replayed:false,resultRetained:false,applicationOutcome:"not-verified"};
        }
        check(!legacyBusy(),"full_legacy_effect_active");
      }
      check(!scheduler.fullAdmission.recoveryBlocked,"full_recovery_state_unknown");
      if(step)check(!["completed","cancelled"].includes(binding.status),"full_session_terminal");
      const claims=[{key:AGENT_EFFECT_KEY,mode:step?"exclusive":"read"},{key:"desktop:agent",mode:step?"exclusive":"read"},{key:"workspace:"+binding.workspaceId,mode:"read"}];
      return await scheduler.runFull("desktop.window.list",async(_meta,lease)=>{
        check(!closing,"full_unavailable");
        const current=await rpc(invocation,"snapshot");
        check(current.workspaceId===binding.workspaceId,"full_workspace_conflict");
        if(!step){
          const result=await desktop.listWindows({limit:input.limit??32});
          check(result?.ok===true&&Array.isArray(result.windows),"full_desktop_unavailable");
          return {workspaceId:binding.workspaceId,windows:result.windows.slice(0,input.limit??32).map(row=>({
            windowId:String(row.windowId).slice(0,128),processId:row.processId,title:String(row.title).slice(0,512),
            x:row.x,y:row.y,width:row.width,height:row.height,isForeground:row.isForeground===true
          })),provenance:"core-desktop-observation"};
        }
        check(!legacyBusy(),"full_legacy_effect_active");
        check(!["completed","cancelled"].includes(current.status),"full_session_terminal");
        const entry={invocation,attemptId,fingerprint,epoch:host.ownerEpoch,lease,receiptKnown:false,notIssued:true};
        running.set(attemptId,entry);
        let reserved=false;
        try{
          let saved;
          try{saved=await rpc(invocation,"reserve",{...fields(entry),claims:lease.snapshot().claims});}
          catch(error){if(unresolved(error)){entry.receiptKnown=true;fence(entry);}throw error;}
          if(saved?.acknowledged!==true||typeof saved.accepted!=="boolean"){entry.receiptKnown=true;fence(entry);throw new FullContractError("full_desktop_intent_unsaved");}
          if(saved.accepted!==true)return {attemptId,deliveryState:"previously-accepted",replayed:false,applicationOutcome:"not-verified"};
          reserved=true;entry.notIssued=false;
          let result;
          try{result=await desktop.step({actions:input.actions,settleMs:input.settleMs,captureAfter:false});}
          catch{fence(entry);throw new FullContractError("full_desktop_outcome_unknown");}
          // Only the actual worker's successful reply proves input delivery.
          // An arbitrary error, timeout or process exit does not prove no effect.
          if(result?.ok!==true){
            fence(entry);
            try{await rpc(invocation,"finish",{...fields(entry),previousOwnerEpoch:entry.epoch,state:"quarantined"});}catch{}
            throw new FullContractError("full_desktop_outcome_unknown");
          }
          entry.receiptKnown=true;
          try{
            const finished=await rpc(invocation,"finish",{...fields(entry),previousOwnerEpoch:entry.epoch,state:"released"});
            check(finished?.acknowledged===true&&finished.deliveryState==="settled","full_desktop_receipt_pending");
          }catch{fence(entry);throw new FullContractError("full_desktop_receipt_pending");}
          return {attemptId,deliveryState:"completed",replayed:false,applicationOutcome:"not-verified",timing:timing(result)};
        }catch(error){
          if(reserved&&!entry.receiptKnown&&!held.has(attemptId))fence(entry);
          throw error;
        }finally{running.delete(attemptId);}
      },{owner,ownerEpoch:host.ownerEpoch,attemptId,claims,priority:"task",dependenciesReady:true,queueTimeoutMs:8000});
    }finally{if(step)starts--;}
  }
  return Object.freeze({dispatch,capabilities:["full.desktop"],blocksLegacyEffects:()=>starts>0||running.size>0||held.size>0,
    close(){closing=true;return held.size===0;}});
}
