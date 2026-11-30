import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import {randomUUID} from "node:crypto";
import {acquireRunnerOwnership,requestFullDesktopOpen,RunnerAlreadyActiveError} from "../../cli/runner-ownership.mjs";

const identity={accountId:"gui-owner",version:"1.0.0-candidate.9.gui"};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
async function bounded(promise,ms=6000){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("control_fixture_deadline")),ms);})]);}
  finally{clearTimeout(timer);}
}
async function fixture(t,{desktop=true,onOpenFullDesktop=async()=>({alreadyOpen:false})}={}){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),"relay-gui-control-"));
  const base={relayUrl:"http://127.0.0.1:49717",agentId:"gui-"+randomUUID().slice(0,8),directory};
  const options={...base,...(desktop?{desktopIdentity:identity,onOpenFullDesktop}:{})};
  const owner=await acquireRunnerOwnership(options),owners=[owner];
  t.after(async()=>{
    for(const handle of owners)await handle.release();
    await fs.rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:100});
  });
  async function metadata(){
    const entries=await fs.readdir(path.join(directory,"runner-locks"),{withFileTypes:true});
    const dirs=entries.filter(entry=>entry.isDirectory()&&!entry.name.includes(".stale-"));
    assert.equal(dirs.length,1,"fixture must have exactly one owner directory");
    const file=path.join(directory,"runner-locks",dirs[0].name,"owner.json");
    return {file,value:JSON.parse(await fs.readFile(file,"utf8"))};
  }
  return {base,options,owner,metadata,open:patch=>requestFullDesktopOpen({...base,...identity,timeoutMs:10000,...patch}),
    async acquire(patch={}){const next=await acquireRunnerOwnership({...options,...patch});owners.push(next);return next;}};
}
function exchange(endpoint,input,ms=5000){
  return new Promise((resolve,reject)=>{
    const socket=net.createConnection(endpoint);
    let response="",settled=false;
    const finish=(error,value)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);socket.destroy();
      if(error)reject(error);else resolve(value);
    };
    const timer=setTimeout(()=>finish(Error("socket_fixture_deadline")),ms);
    socket.setEncoding("utf8");
    socket.once("connect",()=>socket.write(input));
    socket.on("data",chunk=>{
      response+=chunk;
      if(Buffer.byteLength(response)>4096)return finish(Error("unbounded_control_response"));
      if(response.includes("\n"))finish(null,response.trim());
    });
    socket.once("error",error=>finish(error));
    socket.once("end",()=>finish(response?null:Error("empty_control_response"),response.trim()));
  });
}
const message=(metadata,patch={})=>({
  version:1,command:"full.gui.open",controlToken:metadata.controlToken,
  accountId:identity.accountId,artifactVersion:identity.version,...patch
});
const raw=(metadata,value)=>exchange(metadata.endpoint,JSON.stringify(value)+"\n").then(JSON.parse);

test("GUI owner control uses a separate private capability and rejects scope, version and frame violations before opening",async t=>{
  let opens=0;
  const f=await fixture(t,{onOpenFullDesktop:async()=>({alreadyOpen:++opens>1})});
  const before=(await f.metadata()).value;
  assert.match(before.controlToken,/^[a-f0-9]{64}$/);
  assert.notEqual(before.controlToken,before.token);
  const ping=await exchange(before.endpoint,"PING\n");
  assert.equal(ping,"OWNER "+before.token);
  assert.equal(ping.includes(before.controlToken),false,"public ownership probe must not reveal GUI control authority");
  const wrong=(before.controlToken[0]==="0"?"1":"0")+before.controlToken.slice(1);
  const absent=message(before);delete absent.controlToken;
  const denied=[
    absent,message(before,{controlToken:wrong}),message(before,{controlToken:before.token}),
    message(before,{accountId:"foreign-account"}),message(before,{command:"terminal.start"}),
    message(before,{version:2}),{...message(before),allowedRoot:"C:\\forged"}
  ];
  for(const input of denied)assert.deepEqual(await raw(before,input),{ok:false,error:"full_desktop_reopen_denied"});
  assert.deepEqual(await raw(before,message(before,{artifactVersion:"1.0.0-other.gui"})),{ok:false,error:"full_active_version_mismatch"});
  assert.deepEqual(await raw(before,{...message(before),padding:"x".repeat(4096)}),{ok:false,error:"full_invalid_desktop_reopen"});
  assert.deepEqual(await f.open({accountId:"foreign-account"}),{ok:false,error:"full_desktop_reopen_denied"});
  assert.deepEqual(await f.open({version:"1.0.0-other.gui"}),{ok:false,error:"full_active_version_mismatch"});
  assert.equal(opens,0);
  assert.deepEqual(await f.open(),{ok:true,alreadyOpen:false});
  assert.deepEqual(await f.open(),{ok:true,alreadyOpen:true});
  assert.equal(opens,2,"each explicit completed request reaches the existing owner's callback");
  assert.deepEqual((await f.metadata()).value,before,"control requests must not replace ownership");
});

test("GUI owner control joins concurrent socket requests with bounded waiters while ownership probing stays responsive",async t=>{
  const entered=deferred(),release=deferred();
  let opens=0;
  const f=await fixture(t,{onOpenFullDesktop:async()=>{
    const call=++opens;
    if(call===1){entered.resolve();await release.promise;}
    return {alreadyOpen:call>1};
  }});
  t.after(()=>release.resolve());
  const before=(await f.metadata()).value;
  // A ninth reply can only be busy while the first eight await the one opener.
  // This is an observable synchronization point, not an arbitrary sleep.
  const requests=Array.from({length:9},()=>f.open());
  try{
    await bounded(entered.promise);
    assert.deepEqual(await bounded(Promise.race(requests)),{ok:false,error:"full_desktop_reopen_busy"});
    assert.equal(opens,1);
    assert.equal(await exchange(before.endpoint,"PING\n"),"OWNER "+before.token);
    await assert.rejects(f.acquire(),error=>error instanceof RunnerAlreadyActiveError&&error.code==="CHAT_RELAY_RUNNER_ACTIVE");
    assert.deepEqual((await f.metadata()).value,before);
  }finally{release.resolve();}
  const results=await bounded(Promise.all(requests));
  assert.equal(results.filter(result=>result.error==="full_desktop_reopen_busy").length,1);
  assert.equal(results.filter(result=>result.ok===true&&result.alreadyOpen===false).length,8);
  assert.equal(opens,1,"concurrent explicit clients must share the same in-flight action");
  assert.deepEqual(await f.open(),{ok:true,alreadyOpen:true});
  assert.equal(opens,2);
});

test("GUI owner control refuses old or headless owners and rotates authority after release without taking over",async t=>{
  const legacy=await fixture(t,{desktop:false});
  const old=(await legacy.metadata()).value;
  assert.equal(old.controlToken,undefined);
  assert.equal(await exchange(old.endpoint,"PING\n"),"OWNER "+old.token);
  assert.deepEqual(await legacy.open(),{ok:false,error:"full_desktop_reopen_unavailable"});
  assert.deepEqual(await raw(old,message({...old,controlToken:"0".repeat(64)})),{ok:false,error:"full_desktop_reopen_denied"});
  await assert.rejects(legacy.acquire({desktopIdentity:identity,onOpenFullDesktop:async()=>({alreadyOpen:false})}),RunnerAlreadyActiveError);
  assert.deepEqual((await legacy.metadata()).value,old);
  await legacy.owner.release();
  assert.deepEqual(await legacy.open(),{ok:false,error:"full_desktop_reopen_unavailable"});
  let opens=0;
  await legacy.acquire({desktopIdentity:identity,onOpenFullDesktop:async()=>({alreadyOpen:++opens>1})});
  const next=(await legacy.metadata()).value;
  assert.notEqual(next.token,old.token);
  assert.match(next.controlToken,/^[a-f0-9]{64}$/);
  assert.deepEqual(await legacy.open(),{ok:true,alreadyOpen:false});
  assert.equal(opens,1);
  await assert.rejects(legacy.acquire(),RunnerAlreadyActiveError);
});

test("GUI control release closes real in-flight sockets and a successor rejects the old capability",async t=>{
  const entered=deferred(),release=deferred();
  let oldOpens=0,newOpens=0;
  const f=await fixture(t,{onOpenFullDesktop:async()=>{oldOpens++;entered.resolve();await release.promise;return {alreadyOpen:false};}});
  t.after(()=>release.resolve());
  const old=(await f.metadata()).value;
  const pending=f.open();
  await bounded(entered.promise);
  await bounded(f.owner.release());
  const interrupted=await bounded(pending);
  assert.deepEqual(interrupted,{ok:false,error:"full_desktop_reopen_unavailable"});
  assert.deepEqual(await f.open(),{ok:false,error:"full_desktop_reopen_unavailable"});
  await f.acquire({onOpenFullDesktop:async()=>({alreadyOpen:++newOpens>1})});
  const next=(await f.metadata()).value;
  assert.notEqual(next.controlToken,old.controlToken);
  assert.deepEqual(await raw(next,message(next,{controlToken:old.controlToken})),{ok:false,error:"full_desktop_reopen_denied"});
  release.resolve();
  assert.deepEqual(await f.open(),{ok:true,alreadyOpen:false});
  assert.equal(oldOpens,1);
  assert.equal(newOpens,1,"late old completion must not invoke the successor's opener");
});

test("GUI control timeout is explicit and does not replay an in-flight open; subsequent explicit requests may recover",async t=>{
  const entered=deferred(),release=deferred(),completed=deferred();
  let opens=0;
  const f=await fixture(t,{onOpenFullDesktop:async()=>{
    const call=++opens;
    if(call===1){entered.resolve();await release.promise;completed.resolve();}
    return {alreadyOpen:call>1};
  }});
  t.after(()=>release.resolve());
  const pending=f.open({timeoutMs:100});
  await bounded(entered.promise);
  assert.deepEqual(await bounded(pending),{ok:false,error:"full_desktop_reopen_timeout"});
  assert.equal(opens,1);
  // A second caller also times out against the same unresolved action. Neither
  // disconnect resets the in-flight operation or starts another GUI opener.
  assert.deepEqual(await f.open({timeoutMs:100}),{ok:false,error:"full_desktop_reopen_timeout"});
  assert.equal(opens,1);
  release.resolve();await bounded(completed.promise);
  assert.deepEqual(await f.open(),{ok:true,alreadyOpen:true});
  assert.equal(opens,2,"only the subsequent explicit request invokes after settlement");
  await assert.rejects(f.acquire(),RunnerAlreadyActiveError);
});

test("GUI control sanitizes a failed handoff and keeps the existing owner available for an explicit retry",async t=>{
  let opens=0;
  const f=await fixture(t,{onOpenFullDesktop:async()=>{
    if(++opens===1)throw Error("private-fixture-path-and-error");
    return {alreadyOpen:false};
  }});
  const before=(await f.metadata()).value;
  assert.deepEqual(await f.open(),{ok:false,error:"full_desktop_reopen_unavailable"});
  assert.equal(await exchange(before.endpoint,"PING\n"),"OWNER "+before.token);
  assert.deepEqual((await f.metadata()).value,before);
  assert.deepEqual(await f.open(),{ok:true,alreadyOpen:false});
  assert.equal(opens,2);
});
