import {fullUnavailable,FullContractError} from "../packages/full-contracts/index.mjs";
import {parseAuthorizedFullInvocation,REMOTE_FULL_OPERATIONS,REMOTE_FULL_CAPABILITIES} from "../packages/full-contracts/remote-session.mjs";
import path from "node:path";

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
export async function startRemoteFull({bootstrap,agentId,onUnavailable}){
  if(!bootstrap)return null;
  const {startFullHost}=await import("./full-host.mjs");
  const host=await startFullHost({optIn:true,artifact:bootstrap.artifact,coreRunnerId:bootstrap.coreRunnerId,headless:true,
    configuration:{agentId,sessionDirectory:bootstrap.sessionDirectory},onUnavailable});
  // A signed manifest by itself is not proof of provider availability.
  if(!REMOTE_FULL_OPERATIONS.every(op=>host.operations.includes(op))){
    await host.dispose();
    throw new FullContractError("full_capability_unavailable");
  }
  return Object.freeze({
    host,
    get available(){return host.available;},
    get capabilities(){return host.available?["full.sessions"]:[];},
    async dispatch(payload){
      if(!host.available)return fullUnavailable();
      try{
        const parsed=parseAuthorizedFullInvocation(payload,agentId);
        const response=await host.request(parsed.operation,payload,{taskSessionId:parsed.input.taskSessionId,timeoutMs:15000});
        return {ok:true,result:response};
      }catch(error){return {ok:false,error:typeof error?.code==="string"&&/^full_[a-z0-9_]+$/.test(error.code)?error.code:"full_operation_failed"};}
    },
    dispose:()=>host.dispose()
  });
}
