import path from "node:path";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { FULL_API_VERSION, FULL_LIMITS, validateControlFrame, FullContractError } from "../packages/full-contracts/index.mjs";

const hosts=new Map();
const MAX_PENDING=64;
const validId=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
const capability=v=>typeof v==="string"&&/^full\.[a-z][a-z0-9.-]{0,95}$/.test(v);
const err=(code,message=code)=>new FullContractError(code,message);
function requireHost(ok,code){if(!ok)throw err(code);}
function childEnvironment() {
  const allowed=new Set(["path","systemroot","windir","home","userprofile","temp","tmp","tmpdir","appdata","localappdata","lang","lc_all"]);
  return Object.fromEntries(Object.entries(process.env).filter(([name])=>allowed.has(name.toLowerCase())));
}
function bounded(promise,ms,code) {
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(err(code)),ms);})]).finally(()=>clearTimeout(timer));
}
function notify(callback,info){try{callback?.(info);}catch{}}
function sizeOkay(value){try{return Buffer.byteLength(JSON.stringify(value),"utf8")<=FULL_LIMITS.frameBytes;}catch{return false;}}

// The caller is the existing, authenticated Core runner, not an MCP tool or GUI.
// Resolver output is trusted input only after REL-45 verification. This does not
// create a cloud connection, and a second supervisor never starts another child
// for the same live runner. Cross-Core process ownership remains runner-ownership.
export async function startFullHost({optIn=false,artifact,coreRunnerId,headless=true,
  configuration={},startupTimeoutMs=10000,onUnavailable}={}) {
  if(!optIn)return {mode:"lite",available:false};
  requireHost(validId(coreRunnerId)&&artifact&&/^[a-f0-9]{64}$/.test(artifact.artifactId)&&
    typeof artifact.executablePath==="string"&&path.isAbsolute(artifact.executablePath)&&
    Array.isArray(artifact.capabilities)&&artifact.capabilities.length<=FULL_LIMITS.capabilities&&artifact.capabilities.every(capability),"full_invalid_verified_artifact");
  requireHost(Number.isInteger(startupTimeoutMs)&&startupTimeoutMs>=100&&startupTimeoutMs<=30000&&sizeOkay(configuration),"full_invalid_host_configuration");
  const existing=hosts.get(coreRunnerId);
  if(existing) {
    requireHost(existing.artifactId===artifact.artifactId&&existing.headless===headless&&!existing.stopping&&!existing.failed,"full_owner_conflict");
    return existing.ready;
  }
  const ownerEpoch=randomUUID(),nonce=randomBytes(32).toString("hex");
  let resolveReady,rejectReady,resolveExit;
  const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
  // Attach a rejection handler immediately; startup can fail before callers await.
  ready.catch(()=>{});
  const exited=new Promise(resolve=>{resolveExit=resolve;});
  const state={artifactId:artifact.artifactId,headless,ready,stopping:false,available:false,exited:false,failed:false};
  hosts.set(coreRunnerId,state);
  let child,operations=new Map(),presentation=null,exitResult=null;
  const pending=new Map();
  function unavailable(reason) {
    const wasAvailable=state.available;
    state.available=false;state.failed=true;
    rejectReady(err(reason));
    const unresolved=[...pending.entries()].map(([requestId,value])=>({requestId,operation:value.operation,taskSessionId:value.taskSessionId}));
    for(const [requestId,value] of pending){pending.delete(requestId);value.finish(err(value.waitForSettlement&&!state.exited?"full_settlement_unknown":"full_outcome_unknown"));}
    if(wasAvailable||unresolved.length||state.exited)notify(onUnavailable,{ownerEpoch,reason,unresolved,confirmedChildExit:state.exited});
  }
  function finishExit(code,signal) {
    if(state.exited)return;
    state.exited=true;exitResult={code,signal,confirmed:true,ownerEpoch};
    unavailable("full_host_exited");
    if(hosts.get(coreRunnerId)===state)hosts.delete(coreRunnerId);
    resolveExit(exitResult);
  }
  function send(message,callback=()=>{}){
    if(!child?.connected){callback(err("full_unavailable"));return;}
    try{child.send(message,callback);}catch(error){callback(error);}
  }
  async function dispose({timeoutMs=5000}={}) {
    requireHost(Number.isInteger(timeoutMs)&&timeoutMs>=100&&timeoutMs<=30000,"full_invalid_timeout");
    if(state.exited)return exitResult;
    if(!state.stopping){state.stopping=true;state.available=false;send({kind:"full.stop",ownerEpoch});}
    try{return await bounded(exited,timeoutMs,"full_stop_timeout");}
    catch {
      // Only our own child. Never infer that arbitrary native descendants stopped.
      try{child.kill();}catch{}
      try{return {...await bounded(exited,Math.min(timeoutMs,3000),"full_exit_unconfirmed"),forced:true};}
      catch{unavailable("full_exit_unconfirmed");return {confirmed:false,ownerEpoch,reason:"full_exit_unconfirmed"};}
    }
  }
  function request(operation,payload={},options={}) {
    if(!state.available||state.stopping)return Promise.reject(err("full_unavailable"));
    if(!operations.has(operation))return Promise.reject(err("full_capability_unavailable"));
    if(pending.size>=MAX_PENDING)return Promise.reject(err("full_control_queue_full"));
    const requestId=randomUUID(),timeoutMs=options.timeoutMs??FULL_LIMITS.controlTimeoutMs;
    const frame={apiVersion:FULL_API_VERSION,ownerEpoch,kind:"request",requestId,operation,timeoutMs,payload,
      ...(options.taskSessionId!==undefined?{taskSessionId:options.taskSessionId}:{})};
    try{validateControlFrame(frame);}catch(error){return Promise.reject(error);}
    if(options.signal?.aborted)return Promise.reject(err("full_cancelled_before_send"));
    return new Promise((resolve,reject)=>{
      let timer,cancelling=false;
      function cleanup(){clearTimeout(timer);options.signal?.removeEventListener("abort",cancel);pending.delete(requestId);}
      function finish(error,result){cleanup();if(error)reject(error);else resolve(result);}
      function cancel(){
        // Cancellation is a request; not authoritative process completion.
        if(cancelling)return;
        cancelling=true;
        send({apiVersion:FULL_API_VERSION,ownerEpoch,kind:"cancel",requestId:randomUUID(),targetRequestId:requestId});
        if(options.waitForSettlement===true){clearTimeout(timer);timer=setTimeout(()=>finish(err("full_settlement_unknown")),5000);}
        else finish(err("full_outcome_unknown"));
      }
      pending.set(requestId,{finish,operation,taskSessionId:options.taskSessionId,waitForSettlement:options.waitForSettlement===true});
      timer=setTimeout(cancel,timeoutMs);
      options.signal?.addEventListener("abort",cancel,{once:true});
      send(frame,error=>{if(error&&pending.has(requestId))finish(err(options.waitForSettlement===true?"full_settlement_unknown":"full_outcome_unknown"));});
    });
  }
  const api=Object.freeze({mode:"full",ownerEpoch,coreRunnerId,artifactId:artifact.artifactId,headless,
    get available(){return state.available&&!state.stopping;},
    get processId(){return state.exited?null:child?.pid??null;},
    get operations(){return [...operations.keys()];},
    // Credential is private bootstrap material. Do not log, serialize to MCP or
    // pass on the command line; REL-51/60 deliver it to the native shell privately.
    getPresentationBootstrap(){return presentation?{...presentation}:null;},
    request,dispose,exited});
  try {
    child=fork(artifact.executablePath,[],{execArgv:[],env:childEnvironment(),stdio:["ignore","ignore","ignore","ipc"],serialization:"json",windowsHide:true});
    child.once("error",()=>{unavailable("full_spawn_failed");if(!child.pid)finishExit(null,null);});
    child.once("exit",finishExit);
    child.once("disconnect",()=>unavailable("full_ipc_disconnected"));
    child.on("message",message=>{
      if(!message||typeof message!=="object"||message.ownerEpoch!==ownerEpoch||!sizeOkay(message))return;
      if(message.kind==="full.ready"&&!state.available&&!state.stopping){
        try {
          requireHost(message.nonce===nonce&&message.apiVersion===FULL_API_VERSION&&Array.isArray(message.operations)&&message.operations.length<=FULL_LIMITS.capabilities,"full_handshake_failed");
          const selected=new Map();
          for(const op of message.operations){
            requireHost(capability(op?.operation)&&capability(op?.capability)&&artifact.capabilities.includes(op.capability)&&!selected.has(op.operation),"full_handshake_failed");
            selected.set(op.operation,op.capability);
          }
          operations=selected;
          presentation=message.presentation??null;
          if(headless)requireHost(presentation===null,"full_unexpected_gui_endpoint");
          state.available=true;resolveReady(api);
        }catch(error){rejectReady(error);}
        return;
      }
      if(message.kind!=="response")return;
      try{validateControlFrame(message);}catch{return;}
      const entry=pending.get(message.requestId);
      if(!entry)return; // stale, cancelled or duplicate response
      entry.finish(message.ok?null:err(message.error),message.payload);
    });
    const bootstrap={kind:"full.bootstrap",apiVersion:FULL_API_VERSION,ownerEpoch,nonce,coreRunnerId,headless,
      allowedCapabilities:artifact.capabilities,configuration};
    requireHost(sizeOkay(bootstrap),"full_invalid_host_configuration");
    send(bootstrap,error=>{if(error)rejectReady(err("full_bootstrap_failed"));});
    return await bounded(ready,startupTimeoutMs,"full_startup_timeout");
  }catch(error){
    if(child)await dispose({timeoutMs:2000});
    else {hosts.delete(coreRunnerId);resolveExit({confirmed:true,ownerEpoch});}
    throw error;
  }
}
