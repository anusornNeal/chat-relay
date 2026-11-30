import {randomUUID} from "node:crypto";
import {FullContractError} from "../packages/full-contracts/index.mjs";

const valid=p=>p&&typeof p.accountId==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(p.accountId)&&typeof p.agentId==="string"&&/^[a-z0-9_-]{1,64}$/.test(p.agentId)&&Array.isArray(p.scopes)&&p.scopes.length<=3&&p.scopes.every(s=>["read","write","terminal"].includes(s));
const denied=()=>new FullContractError("full_desktop_authorization_unavailable");
// Private inherited process IPC only. The GUI and Core never receive the
// user's server credential. Fresh user-initiated GUI actions check current
// grants; ordinary remote tool requests keep the existing authorization path.
export function attachDesktopAuthorization(child,{principal,authenticate}){
  if(!valid(principal)||typeof authenticate!=="function")throw denied();
  let pending=0,closed=false;
  const send=value=>{if(!closed&&child.connected)try{child.send(value,()=>{});}catch{}};
  const listener=async message=>{
    if(message?.type!=="chat-relay-full-authorize"||typeof message.requestId!=="string"||!/^[a-f0-9-]{36}$/.test(message.requestId))return;
    const requestId=message.requestId;
    if(closed||pending>=2){send({type:"chat-relay-full-authorized",requestId,ok:false});return;}
    pending++;
    try{
      const fresh=await authenticate();
      if(!valid(fresh)||fresh.accountId!==principal.accountId||fresh.agentId!==principal.agentId)throw denied();
      const scopes=fresh.scopes.filter(scope=>principal.scopes.includes(scope));
      if(!scopes.includes("read"))throw denied();
      send({type:"chat-relay-full-authorized",requestId,ok:true,principal:{accountId:principal.accountId,agentId:principal.agentId,scopes}});
    }catch{send({type:"chat-relay-full-authorized",requestId,ok:false});}
    finally{pending--;}
  };
  child.on("message",listener);
  return ()=>{closed=true;child.removeListener("message",listener);};
}
export function createParentAuthorizationClient(channel=process){
  const pending=new Map();let closed=false;
  const listener=message=>{
    if(message?.type!=="chat-relay-full-authorized")return;
    const entry=pending.get(message.requestId);if(!entry)return;
    pending.delete(message.requestId);clearTimeout(entry.timer);
    if(message.ok===true&&valid(message.principal))entry.resolve(message.principal);else entry.reject(denied());
  };
  function close(){
    if(closed)return;closed=true;
    channel.removeListener("message",listener);channel.removeListener("disconnect",close);
    for(const entry of pending.values()){clearTimeout(entry.timer);entry.reject(denied());}pending.clear();
  }
  channel.on("message",listener);channel.once("disconnect",close);
  return {close,authorize:()=>{
    if(closed||!channel.connected||typeof channel.send!=="function"||pending.size>=2)return Promise.reject(denied());
    return new Promise((resolve,reject)=>{
      const requestId=randomUUID(),timer=setTimeout(()=>{pending.delete(requestId);reject(denied());},8000);
      const fail=()=>{const e=pending.get(requestId);if(e){pending.delete(requestId);clearTimeout(e.timer);e.reject(denied());}};
      pending.set(requestId,{timer,resolve,reject});
      try{channel.send({type:"chat-relay-full-authorize",requestId},error=>{if(error)fail();});}catch{fail();}
    });
  }};
}
