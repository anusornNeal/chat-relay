import { FULL_API_VERSION,FULL_LIMITS,validateControlFrame } from "../../../full-contracts/index.mjs";
import { createPresentationEndpoint } from "./presentation.mjs";

const MAX_ACTIVE=64;
const validCapability=v=>typeof v==="string"&&/^full\.[a-z][a-z0-9.-]{0,95}$/.test(v);
function safeError(error){return typeof error?.code==="string"&&/^full_[a-z0-9_]{1,80}$/.test(error.code)?error.code:"full_operation_failed";}
function sizeOkay(value){try{return Buffer.byteLength(JSON.stringify(value),"utf8")<=FULL_LIMITS.frameBytes;}catch{return false;}}

// Runs only as a supervised child. Handler descriptors are trusted first-party
// module wiring, never imported by a path or operation supplied by the caller.
export function runFullRuntime({operations={},initialize=async()=>{},drain=async()=>{},snapshot=async()=>({available:true}),onBoot}={}){
  if(typeof process.send!=="function")throw new Error("Full host requires inherited supervisor IPC");
  let ownerEpoch=null,ready=false,stopping=false,presentation=null;
  const active=new Map(),selected=new Map();
  function send(value){
    if(!process.connected||!sizeOkay(value))return false;
    try{process.send(value,()=>{});return true;}catch{return false;}
  }
  function respond(request,ok,payload,error){
    let response={apiVersion:FULL_API_VERSION,ownerEpoch,kind:"response",requestId:request.requestId,ok,
      ...(ok?{payload}:{error})};
    if(!sizeOkay(response))response={apiVersion:FULL_API_VERSION,ownerEpoch,kind:"response",requestId:request.requestId,ok:false,error:"full_response_too_large"};
    send(response);
  }
  async function stop(){
    if(stopping)return;
    stopping=true;ready=false;
    for(const entry of active.values())entry.controller.abort();
    try{await presentation?.close();await Promise.allSettled([...active.values()].map(entry=>entry.settled));await drain({ownerEpoch});}catch{process.exitCode=1;}
    // The parent bounds this drain and observes actual child exit. No job is
    // declared stopped here merely because cancellation was requested.
    if(process.connected)process.disconnect();
  }
  process.on("disconnect",()=>{void stop();});
  process.on("message",message=>{
    if(!message||typeof message!=="object"||!sizeOkay(message))return;
    if(message.kind==="full.bootstrap"&&ownerEpoch===null){
      ownerEpoch=message.ownerEpoch;
      void (async()=>{
        try{
          if(message.apiVersion!==FULL_API_VERSION||typeof ownerEpoch!=="string"||typeof message.nonce!=="string"||!Array.isArray(message.allowedCapabilities))throw new Error("bad bootstrap");
          const allowed=new Set(message.allowedCapabilities);
          await initialize({ownerEpoch,configuration:message.configuration,coreRunnerId:message.coreRunnerId,allowedCapabilities:[...allowed]});
          if(stopping){await drain({ownerEpoch});return;}
          for(const [operation,descriptor] of Object.entries(operations)){
            if(!validCapability(operation)||!validCapability(descriptor?.capability)||typeof descriptor.handler!=="function")throw new Error("invalid handler");
            if(allowed.has(descriptor.capability)&&(!descriptor.available||descriptor.available()))selected.set(operation,descriptor);
          }
          if(selected.size>FULL_LIMITS.capabilities)throw new Error("operation limit");
          if(!message.headless){
            presentation=await createPresentationEndpoint({ownerEpoch,directory:message.configuration?.presentationDirectory,snapshot});
          }
          if(stopping){await presentation?.close();return;}
          ready=true;
          if(!send({kind:"full.ready",ownerEpoch,nonce:message.nonce,apiVersion:FULL_API_VERSION,
            operations:[...selected].map(([operation,descriptor])=>({operation,capability:descriptor.capability})),
            presentation:presentation?.bootstrap??null}))throw new Error("ready send failed");
          onBoot?.({ownerEpoch,publish:event=>presentation?.publish(event)});
        }catch{process.exitCode=1;await stop();}
      })();
      return;
    }
    if(message.ownerEpoch!==ownerEpoch)return;
    if(message.kind==="full.stop"){void stop();return;}
    if(!ready||stopping)return;
    let request;try{request=validateControlFrame(message);}catch{return;}
    if(request.kind==="cancel"){active.get(request.targetRequestId)?.controller.abort();return;}
    if(request.kind!=="request")return;
    if(active.has(request.requestId))return;
    const descriptor=selected.get(request.operation);
    if(!descriptor){respond(request,false,undefined,"full_capability_unavailable");return;}
    if(active.size>=MAX_ACTIVE){respond(request,false,undefined,"full_control_queue_full");return;}
    const controller=new AbortController();
    let settle;
    const settled=new Promise(resolve=>{settle=resolve;});
    active.set(request.requestId,{controller,settled});
    const timer=setTimeout(()=>controller.abort(),request.timeoutMs);
    void (async()=>{
      try {
        const result=await descriptor.handler(request.payload,{signal:controller.signal,ownerEpoch,taskSessionId:request.taskSessionId,requestId:request.requestId,publish:event=>presentation?.publish(event)});
        // Abort means the caller no longer knows the outcome; do not claim cancellation as exit.
        if(controller.signal.aborted)respond(request,false,undefined,"full_outcome_unknown");
        else respond(request,true,result);
      }catch(error){respond(request,false,undefined,controller.signal.aborted?"full_outcome_unknown":safeError(error));}
      finally{clearTimeout(timer);active.delete(request.requestId);settle();}
    })();
  });
}
