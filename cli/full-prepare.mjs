import fs from "node:fs/promises";
import path from "node:path";
import {fork} from "node:child_process";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {ModError,portablePath} from "./mod-manifest.mjs";
import {REMOTE_FULL_CAPABILITIES} from "../packages/full-contracts/remote-session.mjs";

export const FULL_PREPARATION_FRAME_BYTES=64*1024;
export const FULL_PREPARATION_TIMEOUT_MS=120000;
const EXIT_TIMEOUT_MS=5000;
const error=code=>new ModError(code);
const check=(value,code="full_invalid_preparation")=>{if(!value)throw error(code);};
const record=value=>value!==null&&typeof value==="object"&&!Array.isArray(value)&&
  [Object.prototype,null].includes(Object.getPrototypeOf(value));
const exact=(value,keys)=>record(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const requestId=value=>typeof value==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const absolute=value=>typeof value==="string"&&value.length<=32767&&!value.includes("\0")&&path.isAbsolute(value);
const version=value=>typeof value==="string"&&value.length<=64&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[A-Za-z0-9.-]+)?$/.test(value);
const code=value=>typeof value==="string"&&/^full_[a-z0-9_]{1,80}$/.test(value);
export function preparationFrameBounded(value){
  try{return Buffer.byteLength(JSON.stringify(value),"utf8")<=FULL_PREPARATION_FRAME_BYTES;}catch{return false;}
}

// Private inherited IPC between two fixed first-party CLI modules. These are
// post-deserialization bounds; no remote caller can select a program or source.
export function validatePreparationRequest(value){
  check(preparationFrameBounded(value)&&exact(value,["kind","version","requestId","target","source"])&&
    value.kind==="full.prepare"&&value.version===1&&requestId(value.requestId));
  const target=value.target;
  check(exact(target,["cacheRoot","requestedVersion","coreVersion","platform","arch","schemaVersion","trustedKeys"])&&
    absolute(target.cacheRoot)&&version(target.requestedVersion)&&typeof target.coreVersion==="string"&&
    target.coreVersion.length>0&&target.coreVersion.length<=64&&
    target.platform===process.platform&&target.arch===process.arch&&
    Number.isSafeInteger(target.schemaVersion)&&target.schemaVersion>=0);
  check(Array.isArray(target.trustedKeys)&&target.trustedKeys.length>=1&&target.trustedKeys.length<=8);
  const names=new Set();
  for(const entry of target.trustedKeys){
    check(Array.isArray(entry)&&entry.length===2&&typeof entry[0]==="string"&&
      /^[A-Za-z0-9_-]{1,64}$/.test(entry[0])&&!names.has(entry[0])&&
      typeof entry[1]==="string"&&entry[1].length<=1024&&entry[1].includes("BEGIN PUBLIC KEY"));
    names.add(entry[0]);
  }
  const source=value.source;
  check(exact(source,["kind"])&&["cache-only","official"].includes(source.kind)||
    exact(source,["kind","directory"])&&source.kind==="directory"&&absolute(source.directory)||
    exact(source,["kind","url"])&&source.kind==="url"&&typeof source.url==="string"&&source.url.length<=8192);
  return value;
}
export function validatePreparationResult(value,expectedRequestId){
  check(preparationFrameBounded(value)&&record(value)&&value.kind==="full.prepare.result"&&
    value.version===1&&value.requestId===expectedRequestId&&typeof value.ok==="boolean","full_preparation_protocol_error");
  if(!value.ok){
    check(exact(value,["kind","version","requestId","ok","error"])&&code(value.error),"full_preparation_protocol_error");
    return value;
  }
  check(exact(value,["kind","version","requestId","ok","artifact"]),"full_preparation_protocol_error");
  const artifact=value.artifact;
  check(exact(artifact,["artifactId","entrypoint","capabilities"])&&
    typeof artifact.artifactId==="string"&&/^[a-f0-9]{64}$/.test(artifact.artifactId)&&
    Array.isArray(artifact.capabilities)&&artifact.capabilities.length<=REMOTE_FULL_CAPABILITIES.length&&
    artifact.capabilities.every(capability=>REMOTE_FULL_CAPABILITIES.includes(capability))&&
    new Set(artifact.capabilities).size===artifact.capabilities.length,"full_preparation_protocol_error");
  try{check(portablePath(artifact.entrypoint).endsWith(".mjs"),"full_preparation_protocol_error");}
  catch{throw error("full_preparation_protocol_error");}
  return value;
}
function childEnvironment(){
  const allowed=new Set(["path","systemroot","windir","home","userprofile","temp","tmp","tmpdir",
    "appdata","localappdata","lang","lc_all","lc_ctype","node_extra_ca_certs","ssl_cert_file","ssl_cert_dir",
    "http_proxy","https_proxy","no_proxy","node_use_env_proxy","node_use_system_ca"]);
  // Forward only explicitly configured OS and transport settings, preserving
  // spelling/case and values. Never add a proxy or disable TLS verification.
  // Relay credentials, NODE_OPTIONS/preloads and parent IPC configuration are absent.
  return Object.fromEntries(Object.entries(process.env).filter(([name])=>allowed.has(name.toLowerCase())));
}
function childExecArgv(){
  // Keep explicit transport/trust flags already accepted by this same Node
  // executable. NODE_OPTIONS is deliberately not parsed or inherited: use the
  // dedicated proxy/CA environment variables or direct flags for this child.
  const flags=new Set(["--use-env-proxy","--use-system-ca","--use-openssl-ca","--use-bundled-ca",
    "--no-use-env-proxy","--no-use-system-ca","--no-use-openssl-ca","--no-use-bundled-ca"]);
  return process.execArgv.filter(value=>flags.has(value.replaceAll("_","-")));
}
function requestFor({settings,cacheRoot,coreVersion,schemaVersion}){
  check(settings&&settings.trustedKeys instanceof Map);
  check(!(settings.sourceDirectory&&settings.sourceUrl)&&!(settings.official&&(settings.sourceDirectory||settings.sourceUrl)));
  const source=settings.official?{kind:"official"}:settings.sourceDirectory?{kind:"directory",directory:settings.sourceDirectory}:
    settings.sourceUrl?{kind:"url",url:settings.sourceUrl}:{kind:"cache-only"};
  return validatePreparationRequest({kind:"full.prepare",version:1,requestId:randomUUID(),
    target:{cacheRoot,requestedVersion:settings.requestedVersion,coreVersion,
      platform:process.platform,arch:process.arch,schemaVersion,trustedKeys:[...settings.trustedKeys]},source});
}

export async function prepareFullArtifact({settings,cacheRoot,coreVersion,schemaVersion,signal}){
  const request=requestFor({settings,cacheRoot,coreVersion,schemaVersion});
  if(signal?.aborted)throw error("full_preparation_cancelled");
  const reply=await new Promise((resolve,reject)=>{
    let child,reply=null,failure=null,settled=false,exitSeen=false,exitTimer=null,stopTimer=null,stopRequested=false;
    let deadline;
    const alive=()=>child&&child.exitCode===null&&child.signalCode===null;
    function finish(cause,result){
      if(settled)return;settled=true;
      clearTimeout(deadline);clearTimeout(exitTimer);clearTimeout(stopTimer);
      signal?.removeEventListener("abort",abort);
      if(cause)reject(cause);else resolve(result);
    }
    function fail(reason){
      if(settled)return;
      failure??=error(reason);
      clearTimeout(deadline);clearTimeout(exitTimer);
      if(!child||exitSeen){finish(failure);return;}
      // Arm before kill: a synchronous kill error may re-enter fail(). A child
      // whose OS exit preceded this failure still needs its aggregate close.
      if(!stopTimer)stopTimer=setTimeout(()=>{
        // Only now abandon the pending channel and ask the trusted helper to
        // exit on disconnect. This is not stop proof and cannot activate Full.
        try{if(child.connected)child.disconnect();}catch{}
        child.unref();
        finish(error("full_preparation_exit_unconfirmed"));
      },EXIT_TIMEOUT_MS);
      if(stopRequested)return;
      stopRequested=true;
      // Keep IPC open after the owned-process kill so its EOF contributes to
      // Node's aggregate close event. Explicit parent disconnect before EOF
      // can suppress that close accounting. Never reopen a numeric PID.
      if(alive())try{child.kill("SIGKILL");}catch{}
    }
    const abort=()=>fail("full_preparation_cancelled");
    try{
      child=fork(new URL("./full-prepare-child.mjs",import.meta.url),[],{
        execArgv:childExecArgv(),env:childEnvironment(),cwd:path.dirname(fileURLToPath(import.meta.url)),
        stdio:["ignore","ignore","ignore","ipc"],serialization:"json",windowsHide:true});
      child.on("message",message=>{
        if(settled||failure)return;
        try{
          if(reply)throw error("full_preparation_protocol_error");
          reply=validatePreparationResult(message,request.requestId);
          // A success frame is not success until the actual child exits zero.
          exitTimer=setTimeout(()=>fail("full_preparation_exit_timeout"),EXIT_TIMEOUT_MS);
        }catch{fail("full_preparation_protocol_error");}
      });
      child.once("error",()=>fail("full_preparation_spawn_failed"));
      child.once("disconnect",()=>{
        if(!reply&&!exitSeen&&!failure)fail("full_preparation_disconnected");
      });
      child.once("close",(status,signalName)=>{
        exitSeen=true;
        if(failure){finish(failure);return;}
        if(status!==0||signalName||!reply){finish(error("full_preparation_failed"));return;}
        finish(null,reply);
      });
      signal?.addEventListener("abort",abort,{once:true});
      deadline=setTimeout(()=>fail("full_preparation_timeout"),FULL_PREPARATION_TIMEOUT_MS);
      if(signal?.aborted){abort();return;}
      child.send(request,cause=>{if(cause)fail("full_preparation_disconnected");});
    }catch{
      if(child)fail("full_preparation_spawn_failed");
      else finish(error("full_preparation_spawn_failed"));
    }
  });
  if(!reply.ok)throw error(reply.error);
  // The child already reverified the complete cache tree. Construct the
  // executable under that canonical cache rather than accept a free-form path.
  let canonical;
  try{canonical=await fs.realpath(cacheRoot);}catch{throw error("full_unsafe_cache");}
  if(signal?.aborted)throw error("full_preparation_cancelled");
  return {artifactId:reply.artifact.artifactId,
    executablePath:path.join(canonical,reply.artifact.artifactId,...reply.artifact.entrypoint.split("/")),
    capabilities:[...reply.artifact.capabilities]};
}
