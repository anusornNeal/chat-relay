import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import {once} from "node:events";
import {createInterface} from "node:readline";
import {createPresentationEndpoint} from "../../packages/full-runtime/src/host/presentation.mjs";

function deferred(){let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};}
async function client(bootstrap,consumerId,sockets){
  const socket=net.createConnection(bootstrap.endpoint);sockets.push(socket);socket.on("error",()=>{});
  await once(socket,"connect");
  const lines=createInterface({input:socket,crlfDelay:Infinity}),iterator=lines[Symbol.asyncIterator]();
  const next=async()=>{const item=await iterator.next();assert.equal(item.done,false,"private presentation socket ended before its reply");return JSON.parse(item.value);};
  const send=value=>socket.write(JSON.stringify({...value,ownerEpoch:bootstrap.ownerEpoch})+"\n");
  send({kind:"authenticate",token:bootstrap.token,consumerId});
  assert.equal((await next()).kind,"authenticated");
  return {socket,send,next};
}

for(const action of [null,"job.output","changes.list","changes.diff"]){
  test("presentation disconnect aborts "+(action??"snapshot")+" and a recreated view can read",{timeout:7500},async t=>{
    const directory=await fs.mkdtemp(path.join(process.platform==="darwin"?"/private/tmp":os.tmpdir(),"relay-view-"));
    const sockets=[],started=deferred(),stopped=deferred();let endpoint,calls=0;
    t.after(async()=>{for(const socket of sockets)socket.destroy();await endpoint?.close();await fs.rm(directory,{recursive:true,force:true});});
    const read=({signal})=>{
      calls++;
      if(calls>1)return {ready:true};
      started.resolve(signal);
      return new Promise((_,reject)=>signal.addEventListener("abort",()=>{stopped.resolve();reject(Error("full_cancelled_before_start"));},{once:true}));
    };
    endpoint=await createPresentationEndpoint({ownerEpoch:"view-epoch",directory,snapshot:read,command:read});
    const first=await client(endpoint.bootstrap,"closed-view",sockets);
    const request={kind:action?"command":"snapshot",action:action??undefined,requestId:"first",input:{}};
    first.send(request);
    const signal=await started.promise;
    assert.equal(signal.aborted,false);
    first.socket.destroy();
    await stopped.promise;
    assert.equal(signal.aborted,true,"UI-only read work is cancelled on socket close without waiting for its timeout");
    const second=await client(endpoint.bootstrap,"reopened-view",sockets);
    second.send({...request,requestId:"second"});
    const reply=await second.next();
    assert.equal(reply.requestId,"second");assert.equal(reply.ok,true);assert.deepEqual(reply.value,{ready:true});
    assert.equal(calls,2);
  });
}

test("accepted agent.quit survives renderer disconnect and endpoint shutdown",{timeout:7500},async t=>{
  const directory=await fs.mkdtemp(path.join(process.platform==="darwin"?"/private/tmp":os.tmpdir(),"relay-quit-"));
  const sockets=[],accepted=deferred(),release=deferred(),settled=deferred();let endpoint,quitSignal;
  t.after(async()=>{release.resolve();for(const socket of sockets)socket.destroy();await endpoint?.close();await fs.rm(directory,{recursive:true,force:true});});
  endpoint=await createPresentationEndpoint({ownerEpoch:"quit-epoch",directory,snapshot:async()=>({}),command:async({action,input,signal})=>{
    assert.equal(action,"agent.quit");assert.equal(input.confirmed,true);
    quitSignal=signal;accepted.resolve();
    await release.promise;settled.resolve();return {acknowledged:true};
  }});
  const view=await client(endpoint.bootstrap,"quitting-view",sockets);
  view.send({kind:"command",action:"agent.quit",input:{confirmed:true},requestId:"quit"});
  await accepted.promise;
  view.socket.destroy();
  await endpoint.close();
  assert.equal(quitSignal.aborted,false,"disconnect must not cancel an accepted graceful agent shutdown");
  release.resolve();await settled.promise;
});
