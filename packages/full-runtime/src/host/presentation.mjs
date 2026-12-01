import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { FULL_LIMITS, createEventBuffer } from "../../../full-contracts/index.mjs";

const MAX_CLIENTS=4;
const MAX_REQUESTS_PER_SECOND=32;
const validId=v=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v);
function matches(a,b){return typeof a==="string"&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));}
function frame(value){const result=Buffer.from(JSON.stringify(value)+"\n","utf8");if(result.length>FULL_LIMITS.frameBytes)throw new Error("frame_too_large");return result;}

// Private presentation transport. The optional command adapter is a fixed
// first-party allowlist, never an arbitrary operation / shell proxy.
export async function createPresentationEndpoint({ownerEpoch,directory,snapshot,command}){
  if(!validId(ownerEpoch)||typeof snapshot!=="function"||typeof directory!=="string"||!path.isAbsolute(directory))throw new Error("invalid_presentation_configuration");
  await fs.mkdir(directory,{recursive:true,mode:0o700});
  const stat=await fs.lstat(directory);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error("unsafe_presentation_directory");
  const canonical=await fs.realpath(directory);
  if(process.platform!=="win32")await fs.chmod(canonical,0o700);
  const endpoint=process.platform==="win32"?"\\\\.\\pipe\\chat-relay-full-"+randomUUID():path.join(canonical,"full-"+randomUUID()+".sock");
  if(process.platform!=="win32"&&Buffer.byteLength(endpoint)>=100)throw new Error("presentation_socket_path_too_long");
  const token=randomBytes(32).toString("hex");
  const ring=createEventBuffer({producerEpoch:ownerEpoch});
  const peers=new Set();
  let closed=false;
  function write(peer,value,optional=false){
    if(peer.socket.destroyed)return false;
    let data;
    try{data=frame(value);}catch{
      if(optional)return false;
      peer.socket.destroy();return false;
    }
    if(peer.socket.writableLength+data.length>FULL_LIMITS.frameBytes){
      if(!optional)peer.socket.destroy();
      return false;
    }
    peer.socket.write(data);
    return true;
  }
  function flush(peer) {
    if(!peer.subscribed||peer.socket.destroyed)return;
    if(peer.socket.writableNeedDrain){peer.missed=true;return;}
    const result=ring.readAfter(peer.cursor);
    if(!result.events.length&&!result.gap&&!peer.missed)return;
    const events=result.events.slice(-24);
    const sent=write(peer,{kind:"events",ownerEpoch,consumerId:peer.consumerId,cursor:{...result.cursor,consumerId:peer.consumerId},
      gap:result.gap||peer.missed||events.length!==result.events.length,events},true);
    if(sent){peer.cursor=result.cursor;peer.missed=false;}else peer.missed=true;
  }
  const server=net.createServer(socket=>{
    if(closed||peers.size>=MAX_CLIENTS){socket.destroy();return;}
    const peer={socket,authenticated:false,consumerId:null,buffer:Buffer.alloc(0),busy:false,subscribed:false,cursor:null,missed:false,window:Date.now(),requests:0};
    peers.add(peer);
    const authTimeout=setTimeout(()=>{if(!peer.authenticated)socket.destroy();},3000);
    socket.once("close",()=>{clearTimeout(authTimeout);peers.delete(peer);});
    socket.on("error",()=>{});
    socket.on("drain",()=>flush(peer));
    async function handle(message) {
      if(!peer.authenticated) {
        if(message.kind!=="authenticate"||message.ownerEpoch!==ownerEpoch||!matches(message.token,token)||!validId(message.consumerId)){socket.destroy();return;}
        peer.authenticated=true;peer.consumerId=message.consumerId;clearTimeout(authTimeout);
        write(peer,{kind:"authenticated",ownerEpoch,consumerId:peer.consumerId});
        return;
      }
      if(message.ownerEpoch!==ownerEpoch||!["snapshot","subscribe","command"].includes(message.kind)||!validId(message.requestId)){socket.destroy();return;}
      if(message.kind==="snapshot"||message.kind==="command"){
        let timer,onDisconnect;
        const controller=new AbortController();
        try{
          const cursor={...ring.readAfter().cursor,consumerId:peer.consumerId};
          const context={consumerId:peer.consumerId,signal:controller.signal,cursor,input:message.input};
          if(message.kind==="command"&&typeof command!=="function")throw new Error("full_presentation_readonly");
          // Closing a disposable view cancels its reads and releases their IPC
          // lifetime. An accepted Quit command belongs to the agent lifecycle
          // and must still complete after its renderer or socket disappears.
          const readOnly=message.kind==="snapshot"||["job.output","changes.list","changes.diff","activity.detail","activity.diff"].includes(message.action);
          const disconnected=readOnly?new Promise((_,reject)=>{
            onDisconnect=()=>{controller.abort();reject(new Error("full_cancelled_before_start"));};
            socket.once("close",onDisconnect);
            if(socket.destroyed)onDisconnect();
          }):null;
          const value=await Promise.race([Promise.resolve().then(()=>{
            if(controller.signal.aborted)throw new Error("full_cancelled_before_start");
            return message.kind==="snapshot"?snapshot(context):command({...context,action:message.action});
          }),new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error(message.kind==="command"?"full_outcome_unknown":"full_snapshot_timeout"));},message.kind==="command"?25000:10000);}),
            ...(disconnected?[disconnected]:[])]);
          write(peer,{kind:message.kind,ownerEpoch,requestId:message.requestId,ok:true,value});
        }catch(error){
          const code=error?.code??error?.message;
          write(peer,{kind:message.kind,ownerEpoch,requestId:message.requestId,ok:false,error:typeof code==="string"&&/^full_[a-z0-9_]+$/.test(code)?code:"full_presentation_failed"});
        }finally{clearTimeout(timer);if(onDisconnect)socket.removeListener("close",onDisconnect);}
      }else{
        peer.subscribed=true;
        peer.cursor=message.cursor?.consumerId===peer.consumerId?message.cursor:{producerEpoch:"unbound",sequence:0};
        if(!write(peer,{kind:"subscribed",ownerEpoch,requestId:message.requestId}))return;
        flush(peer);
      }
    }
    socket.on("data",chunk=>{
      if(peer.buffer.length+chunk.length>FULL_LIMITS.frameBytes){socket.destroy();return;}
      peer.buffer=Buffer.concat([peer.buffer,chunk]);
      if(peer.busy)return;
      peer.busy=true;
      void (async()=>{
        try{
          while(!socket.destroyed){
            const index=peer.buffer.indexOf(10);
            if(index<0)break;
            const bytes=peer.buffer.subarray(0,index);peer.buffer=peer.buffer.subarray(index+1);
            if(Date.now()-peer.window>=1000){peer.window=Date.now();peer.requests=0;}
            if(++peer.requests>MAX_REQUESTS_PER_SECOND){socket.destroy();break;}
            let message;try{message=JSON.parse(bytes.toString("utf8"));}catch{socket.destroy();break;}
            if(!message||typeof message!=="object"||Array.isArray(message)){socket.destroy();break;}
            await handle(message);
          }
        }catch{socket.destroy();}finally{peer.busy=false;}
      })();
    });
  });
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen({path:endpoint,readableAll:false,writableAll:false},resolve);});
  server.removeAllListeners("error");server.on("error",()=>{});
  if(process.platform!=="win32")await fs.chmod(endpoint,0o600);
  return Object.freeze({
    // Windows named-pipe ACL needs actual target-specific verification. Token
    // authentication and random private bootstrap remain mandatory on every OS.
    bootstrap:{endpoint,token,ownerEpoch,aclStatus:process.platform==="win32"?"unverified-windows-acl":"owner-mode-0600"},
    publish(event){
      if(closed)return;
      try{ring.append(event);for(const peer of peers)flush(peer);}
      catch{for(const peer of peers)peer.missed=true;}
    },
    async close(){if(closed)return;closed=true;for(const peer of peers)peer.socket.destroy();await new Promise(resolve=>server.close(resolve));if(process.platform!=="win32")await fs.rm(endpoint,{force:true});}
  });
}
