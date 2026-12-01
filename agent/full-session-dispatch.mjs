import {fullUnavailable,FullContractError} from "../packages/full-contracts/index.mjs";
import {parseAuthorizedFullInvocation,REMOTE_SESSION_OPERATIONS,REMOTE_SESSION_LIFECYCLE_OPERATIONS,REMOTE_WORKSPACE_OPERATIONS,REMOTE_INTELLIGENCE_OPERATIONS,REMOTE_JOB_OPERATIONS,WORKSPACE_BROKER_OPERATIONS,REMOTE_FULL_CAPABILITIES,DIAGNOSTICS_OPERATION,REMOTE_DIAGNOSTICS_OPERATIONS,REMOTE_DESKTOP_OPERATIONS,CODING_PREPARE_OPERATION} from "../packages/full-contracts/remote-session.mjs";
import {prepareCodingTask} from "./full-coding-prepare.mjs";
import path from "node:path";
import {performance} from "node:perf_hooks";

export const FULL_STARTUP_EXIT_CODE=6;
const require=(ok,code)=>{if(!ok)throw new FullContractError(code);};
/** Bootstrap is from the local runner after verified cache resolution, never
 * from a tool. Keep it out of child terminal/process environments. */
export function takeFullBootstrap(env=process.env){
  const raw=env.CHAT_RELAY_FULL_BOOTSTRAP;
  delete env.CHAT_RELAY_FULL_BOOTSTRAP;
  if(raw===undefined)return null;
  require(typeof raw==="string"&&raw.length<=16384,"full_invalid_host_configuration");
  let data;try{data=JSON.parse(raw);}catch{throw new FullContractError("full_invalid_host_configuration");}
  require(data&&typeof data.headless==="boolean"&&typeof data.coreRunnerId==="string"&&typeof data.sessionDirectory==="string"&&path.isAbsolute(data.sessionDirectory)&&data.artifact&&typeof data.artifact.executablePath==="string"&&path.isAbsolute(data.artifact.executablePath)&&Array.isArray(data.artifact.capabilities)&&data.artifact.capabilities.includes("full.sessions")&&data.artifact.capabilities.every(c=>REMOTE_FULL_CAPABILITIES.includes(c)),"full_invalid_host_configuration");
  if(!data.headless){
    const p=data.localPrincipal;
    require(p&&typeof p.accountId==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(p.accountId)&&typeof p.agentId==="string"&&/^[a-z0-9_-]{1,64}$/.test(p.agentId)&&Array.isArray(p.scopes)&&p.scopes.includes("read")&&p.scopes.every(s=>["read","write","terminal"].includes(s)),"full_unauthorized");
  }
  return data;
}
export async function startRemoteFull({bootstrap,agentId,onUnavailable,workspaceBroker,authorizePrincipal,monitorSnapshot,monitorDetails,requestQuit}){
  if(!bootstrap)return null;
  const {startFullHost}=await import("./full-host.mjs");
  // Presentation runs in Core and calls the same authorized dispatcher. The
  // sole SQLite host stays headless; closing a window never closes that host.
  const host=await startFullHost({optIn:true,artifact:bootstrap.artifact,coreRunnerId:bootstrap.coreRunnerId,headless:true,
    configuration:{agentId,sessionDirectory:bootstrap.sessionDirectory},onUnavailable});
  let workspace=null,diagnostics=null,desktop=null,desktopActions=null,pending=0,closed=false,disposal=null;
  const activeRequests=new Set(),taskRequests=new Map();
  const sessionLifecycle=bootstrap.artifact.capabilities.includes("full.sessions.lifecycle")&&REMOTE_SESSION_LIFECYCLE_OPERATIONS.every(op=>host.operations.includes(op));
  function enterTask(parsed){
    const taskSessionId=parsed.input.taskSessionId;
    if(!sessionLifecycle||!taskSessionId)return null;
    const key=JSON.stringify([parsed.principal.accountId,parsed.principal.agentId,taskSessionId]);
    const deleting=parsed.operation==="full.session.delete",prior=taskRequests.get(key);
    require(!prior?.deleting&&(!deleting||!prior?.active),"full_session_busy");
    const state=prior??{active:0,deleting:false};
    state.active++;state.deleting=deleting;taskRequests.set(key,state);
    return ()=>{
      state.active--;
      if(!state.active)taskRequests.delete(key);
    };
  }
  try{
    require(REMOTE_SESSION_OPERATIONS.every(op=>host.operations.includes(op)),"full_capability_unavailable");
    if(workspaceBroker&&bootstrap.artifact.capabilities.includes("full.workspace.readonly")){
      require(WORKSPACE_BROKER_OPERATIONS.every(op=>host.operations.includes(op)),"full_capability_unavailable");
      const {createRemoteWorkspaceBroker}=await import("./full-workspace-broker.mjs");
      workspace=await createRemoteWorkspaceBroker({...workspaceBroker,host,artifact:bootstrap.artifact,recoveryDirectory:bootstrap.sessionDirectory,
        onJobChanged:event=>{try{desktop?.invalidate(event);}catch{/* optional presentation */}}});
    }
    if(bootstrap.artifact.capabilities.includes("full.diagnostics")&&host.operations.includes(DIAGNOSTICS_OPERATION)){
      const {createRemoteDiagnostics}=await import("./full-remote-diagnostics.mjs");
      diagnostics=await createRemoteDiagnostics({host,artifact:bootstrap.artifact,scheduler:workspaceBroker?.scheduler});
    }
    if(workspaceBroker?.desktop){
      const {createRemoteDesktopActions}=await import("./full-desktop-actions.mjs");
      desktopActions=await createRemoteDesktopActions({...workspaceBroker,host,artifact:bootstrap.artifact});
    }
    if(bootstrap.headless===false){
      require(bootstrap.localPrincipal?.agentId===agentId,"full_unauthorized");
      const {createFullDesktopBroker}=await import("./full-desktop-broker.mjs");
      desktop=await createFullDesktopBroker({host,artifact:bootstrap.artifact,sessionDirectory:bootstrap.sessionDirectory,
        principal:bootstrap.localPrincipal,dispatch,authorizePrincipal,readChanges:workspace?.presentationChanges?readChanges:undefined,allowTerminal:workspaceBroker?.terminalEnabled===true,monitorSnapshot,monitorDetails,requestQuit});
    }
  }catch(error){
    try{await desktop?.close();desktopActions?.close();await workspace?.close();diagnostics?.close();}finally{await host.dispose();}
    throw error;
  }
  async function readChanges(invocation,input,signal,redact){
    require(!closed&&host.available&&workspace?.presentationChanges,"full_unavailable");
    require(pending<64,"full_control_queue_full");
    pending++;
    let finish;const settled=new Promise(resolve=>{finish=resolve;});activeRequests.add(settled);
    let leaveTask;
    try{
      const parsed=parseAuthorizedFullInvocation(invocation,agentId);
      require(parsed.operation==="full.session.snapshot","full_unauthorized");
      leaveTask=enterTask(parsed);
      return await workspace.presentationChanges(invocation,parsed,input,signal,redact);
    }finally{pending--;leaveTask?.();activeRequests.delete(settled);finish();}
  }
  async function dispatch(payload,metadata={}){
    if(closed||!host.available)return fullUnavailable();
    if(pending>=64)return {ok:false,error:"full_control_queue_full"};
    pending++;
    let finishRequest;const settled=new Promise(resolve=>{finishRequest=resolve;});activeRequests.add(settled);
    const started=performance.now();
    let parsed,result,leaveTask;
    try{
      parsed=parseAuthorizedFullInvocation(payload,agentId);
      if(REMOTE_SESSION_LIFECYCLE_OPERATIONS.includes(parsed.operation))require(sessionLifecycle,"full_capability_unavailable");
      // Register synchronously before any await. Normal calls remain concurrent;
      // deletion rejects busy tasks and fences new calls for this exact owner.
      leaveTask=enterTask(parsed);
      let response;
      if(parsed.operation===CODING_PREPARE_OPERATION){
        require(workspace?.capabilities.includes(CODING_PREPARE_OPERATION),"full_capability_unavailable");
        require(parsed.input.taskContext.detail===undefined||workspace.capabilities.includes("full.intelligence.task-context.expand"),"full_capability_unavailable");
        // Compose locally: child dispatches retain their own authority, task
        // ownership and resource admission. Never replay a failed write.
        result=await prepareCodingTask(parsed,dispatch);
      }else if(parsed.operation==="full.session.delete"){
        const owner={accountId:parsed.principal.accountId,agentId:parsed.principal.agentId,taskSessionId:parsed.input.taskSessionId};
        const admission=workspaceBroker?.scheduler?.fullAdmission;
        require(!admission||admission.snapshot({owner}).claims.length===0,"full_session_busy");
        workspace?.assertSessionIdle(owner);
        try{
          response=await host.request(parsed.operation,payload,{taskSessionId:owner.taskSessionId,timeoutMs:15000,waitForSettlement:true});
        }catch(error){
          // An unconfirmed timeout cannot reopen this task while deletion may
          // still be running. Stop this host; no cancellation/replay is inferred.
          if(error?.code==="full_settlement_unknown")void host.dispose().catch(()=>{});
          throw error;
        }
        require(response?.acknowledged===true&&response.taskSessionId===owner.taskSessionId,"full_session_deletion_unconfirmed");
        workspace?.forgetSession(owner);diagnostics?.forgetSession(owner);desktop?.forgetSession(owner);
      }else if(REMOTE_DESKTOP_OPERATIONS.includes(parsed.operation)){
        require(desktopActions,"full_capability_unavailable");
        response=await desktopActions.dispatch(payload,parsed);
      }else if(REMOTE_DIAGNOSTICS_OPERATIONS.includes(parsed.operation)){
        require(diagnostics,"full_capability_unavailable");
        response=parsed.operation===DIAGNOSTICS_OPERATION?await diagnostics.snapshot(payload,parsed):
          parsed.operation==="full.diagnostics.mode"?await diagnostics.configure(payload,parsed):await diagnostics.exportSnapshot(payload,parsed);
      }else if(REMOTE_WORKSPACE_OPERATIONS.includes(parsed.operation)||REMOTE_INTELLIGENCE_OPERATIONS.includes(parsed.operation)||REMOTE_JOB_OPERATIONS.includes(parsed.operation)||parsed.operation==="full.verification.assess"){
        require(workspace,"full_capability_unavailable");
        response=await workspace.dispatch(payload,parsed);
      }else response=await host.request(parsed.operation,payload,{taskSessionId:parsed.input.taskSessionId,timeoutMs:15000});
      if(!result)result={ok:true,result:response};
    }catch(error){result={ok:false,error:typeof error?.code==="string"&&/^full_[a-z0-9_]+$/.test(error.code)?error.code:"full_operation_failed"};}
    finally{pending--;}
    if(parsed&&parsed.operation!=="full.session.delete"){
      try{diagnostics?.completed(parsed,result,started,metadata);}catch{/* disposable diagnostics never change an executed result */}
      try{if(result.ok)desktop?.completed(parsed,result);}catch{/* slow GUI never blocks execution */}
    }
    leaveTask?.();activeRequests.delete(settled);finishRequest();
    return result;
  }
  return Object.freeze({
    host,
    get pending(){return pending;},
    get available(){return !closed&&host.available;},
    get desktopStatus(){return desktop?.status??null;},
    get capabilities(){return !closed&&host.available?["full.sessions",...(sessionLifecycle?["full.sessions.lifecycle"]:[]),...(workspace?.capabilities??[]),...(diagnostics?["full.diagnostics"]:[]),...(desktopActions?.capabilities??[])]:[];},
    dispatch,
    monitorChanged(){try{desktop?.invalidate();}catch{/* monitoring never changes execution */}},
    async openDesktop(input){
      require(!closed&&host.available&&desktop,"full_unavailable");
      pending++;
      try{return await desktop.open(input);}finally{pending--;}
    },
    blocksLegacyEffects:()=>!!workspace?.blocksLegacyEffects()||!!desktopActions?.blocksLegacyEffects(),
    dispose(){
      if(disposal)return disposal;
      closed=true;
      disposal=(async()=>{
        let clean=true;
        try{await desktop?.close();}catch{/* GUI shutdown is independent of state ownership */}
        try{diagnostics?.close();}catch{}
        try{clean=desktopActions?.close()!==false&&clean;}catch{clean=false;}
        try{clean=(await workspace?.close())!==false&&clean;}catch{clean=false;}
        let timer;
        const drained=await Promise.race([Promise.allSettled([...activeRequests]).then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),10000);})]).finally(()=>clearTimeout(timer));
        const result=await host.dispose();
        const desktopBlocked=!!desktopActions?.blocksLegacyEffects();
        return clean&&drained&&!desktopBlocked?result:{...result,forced:true,reason:!drained?"full_requests_unresolved":desktopBlocked?"full_desktop_unresolved":"full_jobs_unresolved"};
      })();
      return disposal;
    }
  });
}
