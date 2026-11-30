import {startRemoteFull} from "./full-session-dispatch.mjs";
import {fullUnavailable} from "./full-bridge.mjs";
import {FullContractError} from "../packages/full-contracts/index.mjs";

// One Core connection/scheduler survives a Full host failure. Only our Full
// host, GUI and native jobs are drained. Unknown effects stay fenced until
// durable OS-guard reconciliation; no operation is automatically replayed.
export async function startSupervisedFull(options){
  let current=null,recovery=null,closed=false,blocked=false,disposal=null;
  const attempts=[];
  let lastState={state:"starting",reason:"initializing"};
  const notify=state=>{lastState=state;try{options.onState?.(state);}catch{}};
  const start=()=>startRemoteFull({...options,onUnavailable:info=>{
    if(!closed&&current?.host.ownerEpoch===info.ownerEpoch&&!recovery){
      blocked=true;
      options.workspaceBroker?.scheduler?.fullAdmission?.setRecoveryBlocked(true);
      notify({state:"recovering",reason:info.reason});
      // Defer until the current failure notification has finished rejecting
      // pending requests; subsequent notifications join this same recovery.
      recovery=Promise.resolve().then(recover).finally(()=>{recovery=null;});
    }
  }});
  async function recover(){
    const old=current;
    await old?.dispose().catch(()=>{});
    // Core-backed edits/Git may outlive the crashed host. Keep their original
    // runtime guards and lifecycle count until they actually settle. A retry
    // must never discard an in-memory writer merely because the host exited.
    if(old?.pending>0){notify({state:"blocked",reason:"full_requests_unresolved"});return;}
    while(!closed){
      const now=Date.now();
      while(attempts.length&&now-attempts[0]>60000)attempts.shift();
      if(attempts.length>=3){notify({state:"blocked",reason:"full_recovery_retry_limit"});return;}
      attempts.push(now);
      try{
        const next=await start();
        if(closed){await next.dispose();return;}
        if(!next.available){await next.dispose();throw new FullContractError("full_unavailable");}
        current=next;blocked=false;notify({state:"available",reason:"guarded-recovery"});return;
      }catch(error){
        notify({state:"recovering",reason:typeof error?.code==="string"&&/^full_[a-z0-9_]+$/.test(error.code)?error.code:"full_recovery_failed"});
        if(attempts.length<3)await new Promise(resolve=>setTimeout(resolve,250*attempts.length));
      }
    }
  }
  current=await start();
  if(!current.available){await current.dispose();throw new FullContractError("full_unavailable");}
  lastState={state:"available",reason:"initial-start"};
  return Object.freeze({
    get host(){return current?.host;},
    get status(){return {...lastState,available:!closed&&!blocked&&!!current?.available,recoveryAttemptsLastMinute:attempts.filter(at=>Date.now()-at<60000).length,requiresRestart:lastState.state==="blocked",effectsFenced:blocked||options.workspaceBroker?.scheduler?.fullAdmission?.recoveryBlocked===true};},
    get pending(){return (current?.pending??0)+(recovery?1:0);},
    get available(){return !closed&&!blocked&&!!current?.available;},
    get capabilities(){return !closed&&!blocked?current?.capabilities??[]:[];},
    get desktopStatus(){return current?.desktopStatus??null;},
    monitorChanged:()=>current?.monitorChanged(),
    dispatch:(payload,metadata)=>closed||blocked?Promise.resolve(fullUnavailable()):current.dispatch(payload,metadata),
    openDesktop:input=>closed||blocked?Promise.reject(new FullContractError("full_unavailable")):current.openDesktop(input),
    blocksLegacyEffects:()=>blocked||!!current?.blocksLegacyEffects(),
    dispose(){
      if(disposal)return disposal;
      closed=true;lastState={state:"closed",reason:"operator-stop"};
      disposal=(async()=>{await recovery;return current?.dispose()??{confirmed:true,code:0};})();
      return disposal;
    }
  });
}
