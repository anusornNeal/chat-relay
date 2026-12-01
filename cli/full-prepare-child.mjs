import {resolveFullMod} from "./mod-loader.mjs";
import {localRelease} from "./full-release-files.mjs";
import {fetchFullRelease,releaseSourceUrl} from "./full-release-source.mjs";
import {fetchOfficialFullRelease} from "./full-release-official.mjs";
import {REMOTE_FULL_CAPABILITIES} from "../packages/full-contracts/remote-session.mjs";
import {validatePreparationRequest,validatePreparationResult} from "./full-prepare.mjs";

if(typeof process.send!=="function")throw Error("Full preparation requires inherited CLI IPC");
let started=false,stopping=false;
const bootDeadline=setTimeout(()=>process.exit(1),10000);
// Parent exit/disconnect must not leave an installer running on its own.
// A partially written stage is never a complete cache entry; existing loader
// recovery handles it. This child never launches another OS process.
process.once("disconnect",()=>{if(!stopping)process.exit(1);});
if(!process.connected)process.exit(1);
process.on("message",message=>{
  if(started){process.exit(1);return;}
  started=true;clearTimeout(bootDeadline);
  void (async()=>{
    let request;
    try{request=validatePreparationRequest(message);}catch{process.exit(1);return;}
    const {target,source}=request;
    let response;
    try{
      if(source.kind==="url")releaseSourceUrl(source.url);
      const result=await resolveFullMod({full:true,...target,trustedKeys:new Map(target.trustedKeys),
        supportedCapabilities:[...REMOTE_FULL_CAPABILITIES],
        ...(source.kind==="directory"?{provider:({signal})=>localRelease(source.directory,signal)}:
          source.kind==="url"?{provider:({signal})=>fetchFullRelease(source.url,signal)}:
          source.kind==="official"?{provider:({signal})=>fetchOfficialFullRelease(target,signal)}:{})});
      response={kind:"full.prepare.result",version:1,requestId:request.requestId,ok:result.ok,
        ...(result.ok?{artifact:{artifactId:result.artifact.artifactId,entrypoint:result.artifact.entrypoint,
          capabilities:[...result.artifact.capabilities]}}:{error:result.reason??"full_unavailable"})};
      validatePreparationResult(response,request.requestId);
    }catch(error){
      response={kind:"full.prepare.result",version:1,requestId:request.requestId,ok:false,
        error:typeof error?.code==="string"&&/^full_[a-z0-9_]{1,80}$/.test(error.code)?error.code:"full_preparation_failed"};
    }
    try{
      await new Promise((resolve,reject)=>process.send(response,cause=>cause?reject(cause):resolve()));
      stopping=true;
      process.disconnect();
      // All resolver file/network operations have settled; the only payload
      // is the flushed bounded IPC receipt. Exit releases all archive buffers.
      process.exit(0);
    }catch{process.exit(1);}
  })();
});
