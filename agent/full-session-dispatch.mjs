import {fullUnavailable,FullContractError} from "../packages/full-contracts/index.mjs";
import {parseAuthorizedFullInvocation,REMOTE_SESSION_OPERATIONS,REMOTE_WORKSPACE_OPERATIONS,REMOTE_INTELLIGENCE_OPERATIONS,REMOTE_JOB_OPERATIONS,WORKSPACE_BROKER_OPERATIONS,REMOTE_FULL_CAPABILITIES,DIAGNOSTICS_OPERATION} from "../packages/full-contracts/remote-session.mjs";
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
  require(data&&data.headless===true&&typeof data.coreRunnerId==="string"&&typeof data.sessionDirectory==="string"&&path.isAbsolute(data.sessionDirectory)&&data.artifact&&typeof data.artifact.executablePath==="string"&&path.isAbsolute(data.artifact.executablePath)&&Array.isArray(data.artifact.capabilities)&&data.artifact.capabilities.includes("full.sessions")&&data.artifact.capabilities.every(c=>REMOTE_FULL_CAPABILITIES.includes(c)),"full_invalid_host_configuration");
  return data;
}
export async function startRemoteFull({bootstrap,agentId,onUnavailable,workspaceBroker}){
  if(!bootstrap)return null;
  const {startFullHost}=await import("./full-host.mjs");
  const host=await startFullHost({optIn:true,artifact:bootstrap.artifact,coreRunnerId:bootstrap.coreRunnerId,headless:true,
    configuration:{agentId,sessionDirectory:bootstrap.sessionDirectory},onUnavailable});
  // A signed manifest by itself is not proof of provider availability.
  if(!REMOTE_SESSION_OPERATIONS.every(op=>host.operations.includes(op))){
    await host.dispose();
    throw new FullContractError("full_capability_unavailable");
  }
  let workspace=null;
  if(workspaceBroker&&bootstrap.artifact.capabilities.includes("full.workspace.readonly")){
    try{
      require(WORKSPACE_BROKER_OPERATIONS.every(op=>host.operations.includes(op)),"full_capability_unavailable");
      const {createRemoteWorkspaceBroker}=await import("./full-workspace-broker.mjs");
      workspace=await createRemoteWorkspaceBroker({...workspaceBroker,host,artifact:bootstrap.artifact});
    }catch(error){await host.dispose();throw error;}
  }
  let diagnostics=null;
  if(bootstrap.artifact.capabilities.includes("full.diagnostics")&&host.operations.includes(DIAGNOSTICS_OPERATION)){
    try{const {createRemoteDiagnostics}=await import("./full-remote-diagnostics.mjs");diagnostics=await createRemoteDiagnostics({host,artifact:bootstrap.artifact,scheduler:workspaceBroker?.scheduler});}
    catch(error){await host.dispose();throw error;}
  }
  let pending=0;
  return Object.freeze({
    host,
    get pending(){return pending;},
    get available(){return host.available;},
    get capabilities(){return host.available?["full.sessions",...(workspace?.capabilities??[]),...(diagnostics?["full.diagnostics"]:[])]:[];},
    async dispatch(payload){
      if(!host.available)return fullUnavailable();
      if(pending>=64)return {ok:false,error:"full_control_queue_full"};
      pending++;
      const started=performance.now();
      try{
        const parsed=parseAuthorizedFullInvocation(payload,agentId);
        let response;
        if(parsed.operation===DIAGNOSTICS_OPERATION){require(diagnostics,"full_capability_unavailable");response=await diagnostics.snapshot(payload,parsed);}
        else if(REMOTE_WORKSPACE_OPERATIONS.includes(parsed.operation)||REMOTE_INTELLIGENCE_OPERATIONS.includes(parsed.operation)||REMOTE_JOB_OPERATIONS.includes(parsed.operation)||parsed.operation==="full.verification.assess"){
          require(workspace,"full_capability_unavailable");
          response=await workspace.dispatch(payload,parsed);
        }else response=await host.request(parsed.operation,payload,{taskSessionId:parsed.input.taskSessionId,timeoutMs:15000});
        const result={ok:true,result:response};
        try{diagnostics?.completed(parsed,result,started);}catch{/* disposable diagnostics must not change an executed result */}
        return result;
      }catch(error){return {ok:false,error:typeof error?.code==="string"&&/^full_[a-z0-9_]+$/.test(error.code)?error.code:"full_operation_failed"};}finally{pending--;}
    },
    blocksLegacyEffects:()=>!!workspace?.blocksLegacyEffects(),
    async dispose(){
      let clean=true;
      try{clean=(await workspace?.close())!==false;}catch{clean=false;}
      const result=await host.dispose();
      return clean?result:{...result,forced:true,reason:"full_jobs_unresolved"};
    }
  });
}
