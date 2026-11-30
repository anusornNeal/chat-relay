import test from "node:test";
import assert from "node:assert/strict";
import {EventEmitter} from "node:events";
import {randomUUID} from "node:crypto";
import {attachDesktopAuthorization,createParentAuthorizationClient} from "../../agent/full-desktop-auth.mjs";

const initial={accountId:"owner",agentId:"agent",scopes:["read","write"]};
function pair(){
  const parent=new EventEmitter(),core=new EventEmitter();
  parent.connected=core.connected=true;
  parent.send=(message,callback)=>queueMicrotask(()=>{if(core.connected)core.emit("message",structuredClone(message));callback?.();});
  core.send=(message,callback)=>queueMicrotask(()=>{if(parent.connected)parent.emit("message",structuredClone(message));callback?.();});
  return {parent,core};
}
test("private IPC authorization applies current reduced grants without gaining new boot-time privileges",async t=>{
  const {parent,core}=pair();
  let fresh={...initial,scopes:["read","write","terminal"]};
  const stop=attachDesktopAuthorization(parent,{principal:initial,authenticate:async()=>fresh});
  const client=createParentAuthorizationClient(core);
  t.after(()=>{client.close();stop();});
  assert.deepEqual((await client.authorize()).scopes,["read","write"]);
  fresh={...initial,scopes:["read"]};
  assert.deepEqual((await client.authorize()).scopes,["read"]);
  fresh={...initial,scopes:[]};
  await assert.rejects(client.authorize(),/authorization_unavailable/);
});
test("mismatched identity, offline lookup and unexpected grant types all fail closed",async t=>{
  const {parent,core}=pair();
  let fresh;
  const stop=attachDesktopAuthorization(parent,{principal:initial,authenticate:async()=>{
    if(fresh instanceof Error)throw fresh;return fresh;
  }});
  const client=createParentAuthorizationClient(core);
  t.after(()=>{client.close();stop();});
  for(const value of [{...initial,accountId:"other"},{...initial,agentId:"other"},{...initial,scopes:["*"]},new Error("offline")]){
    fresh=value;
    await assert.rejects(client.authorize(),/authorization_unavailable/);
  }
  fresh=initial;
  assert.equal((await client.authorize()).accountId,"owner");
});
test("client bounds pending authorization and rejects disconnect without accepting late or unsolicited replies",async()=>{
  const channel=new EventEmitter(),sent=[];
  channel.connected=true;channel.send=(message,callback)=>{sent.push(message);callback?.();};
  const client=createParentAuthorizationClient(channel);
  const first=client.authorize(),second=client.authorize(),results=Promise.allSettled([first,second]);
  await assert.rejects(client.authorize(),/authorization_unavailable/);
  assert.equal(sent.length,2);
  channel.emit("message",{type:"chat-relay-full-authorized",requestId:randomUUID(),ok:true,principal:initial});
  channel.connected=false;channel.emit("disconnect");
  assert.ok((await results).every(result=>result.status==="rejected"));
  channel.emit("message",{type:"chat-relay-full-authorized",requestId:sent[0].requestId,ok:true,principal:initial});
  await assert.rejects(client.authorize(),/authorization_unavailable/);
  assert.equal(channel.listenerCount("message"),0);
  client.close();
});
test("parent bounds concurrent lookups and closing it suppresses late grant responses",async()=>{
  const child=new EventEmitter(),sent=[],resolvers=[];
  child.connected=true;child.send=message=>sent.push(message);
  const stop=attachDesktopAuthorization(child,{principal:initial,authenticate:()=>new Promise(resolve=>resolvers.push(resolve))});
  const requests=Array.from({length:3},()=>({type:"chat-relay-full-authorize",requestId:randomUUID()}));
  requests.forEach(message=>child.emit("message",message));
  assert.equal(resolvers.length,2);
  assert.deepEqual(sent,[{type:"chat-relay-full-authorized",requestId:requests[2].requestId,ok:false}]);
  stop();resolvers.forEach(resolve=>resolve(initial));
  await Promise.resolve();await Promise.resolve();
  assert.equal(sent.length,1);assert.equal(child.listenerCount("message"),0);
});
test("private IPC send failures settle rather than leaving a permanently pending authorization",async()=>{
  const channel=new EventEmitter();channel.connected=true;
  channel.send=(_,callback)=>callback(new Error("closed pipe"));
  const client=createParentAuthorizationClient(channel);
  await assert.rejects(client.authorize(),/authorization_unavailable/);
  channel.send=()=>{throw new Error("disconnected");};
  await assert.rejects(client.authorize(),/authorization_unavailable/);
  client.close();
});
