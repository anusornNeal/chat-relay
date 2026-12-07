import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {randomUUID} from "node:crypto";
import {fileURLToPath} from "node:url";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {startFullHost} from "../../agent/full-host.mjs";
const entry=fileURLToPath(new URL("./fixture-entry.mjs",import.meta.url));
const bootstrapEntry=fileURLToPath(new URL("../../packages/full-runtime/src/host/bootstrap.mjs",import.meta.url));
const artifact={artifactId:"a".repeat(64),executablePath:entry,capabilities:["full.test"]};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function eventually(fn,ms=5000){
  const deadline=Date.now()+ms;
  while(Date.now()<deadline){const result=await fn();if(result)return result;await delay(20);}
  throw Error("fixture deadline");
}
async function setup(t,extra={}){
  const dir=await fs.mkdtemp(path.join(process.platform==="darwin"?"/private/tmp":os.tmpdir(),"rfh-"));
  const config={optIn:true,artifact,coreRunnerId:"runner-"+randomUUID(),headless:true,
    configuration:{fixtureDirectory:dir,presentationDirectory:path.join(dir,"ipc")},...extra};
  const owned=[];
  t.after(async()=>{for(const host of owned.reverse())await host.dispose();await fs.rm(dir,{recursive:true,force:true});});
  async function start(overrides={}){const host=await startFullHost({...config,...overrides});if(!owned.includes(host))owned.push(host);return host;}
  return {dir,config,start};
}
async function connect(bootstrap){
  const socket=net.createConnection(bootstrap.endpoint);
  socket.on("error",()=>{});
  await once(socket,"connect");
  const messages=[];let buffer="";
  socket.setEncoding("utf8");
  socket.on("data",chunk=>{buffer+=chunk;for(;;){const i=buffer.indexOf("\n");if(i<0)break;messages.push(JSON.parse(buffer.slice(0,i)));buffer=buffer.slice(i+1);}});
  return {socket,messages,send:value=>socket.write(JSON.stringify(value)+"\n"),next:predicate=>eventually(()=>{const i=messages.findIndex(predicate);return i<0?null:messages.splice(i,1)[0];})};
}
async function authenticate(client,boot,consumerId){
  client.send({kind:"authenticate",ownerEpoch:boot.ownerEpoch,token:boot.token,consumerId});
  return client.next(x=>x.kind==="authenticated");
}
test("Lite does not spawn, headless real child exposes only negotiated operations, duplicate attach is single owner",async t=>{
  assert.deepEqual(await startFullHost({optIn:false,artifact:{get executablePath(){throw Error("should not inspect");}}}),{mode:"lite",available:false});
  const {start}=await setup(t);
  const [a,b]=await Promise.all([start(),start()]);
  assert.equal(a,b);assert.equal(a.available,true);assert.equal(a.getPresentationBootstrap(),null);
  assert.equal((await a.request("full.test.echo",{value:1})).epoch,a.ownerEpoch);
  await assert.rejects(a.request("full.session.ensure",{}),{code:"full_capability_unavailable"});
  await assert.rejects(start({artifact:{...artifact,artifactId:"b".repeat(64)}}),{code:"full_owner_conflict"});
  const stopped=await a.dispose();assert.equal(stopped.confirmed,true);assert.equal(a.available,false);
  const next=await start();assert.notEqual(next.ownerEpoch,a.ownerEpoch);
});
test("real default composition advertises only actual host health",async t=>{
  const {start}=await setup(t,{artifact:{...artifact,executablePath:bootstrapEntry,capabilities:["full.host","full.sessions"]}});
  const host=await start();
  assert.deepEqual(host.operations,["full.host.health"]);
  assert.deepEqual((await host.request("full.host.health")).providers,[]);
  await assert.rejects(host.request("full.session.ensure"),{code:"full_capability_unavailable"});
});
test("bounded request queue and cancellation keep actual host responsive",async t=>{
  const {start}=await setup(t),host=await start();
  await assert.rejects(host.request("full.test.echo",{oversize:"x".repeat(70000)}));
  const controller=new AbortController();
  const pending=Array.from({length:64},()=>host.request("full.test.wait",{}, {signal:controller.signal}).then(()=>null,error=>error.code));
  await assert.rejects(host.request("full.test.echo"),{code:"full_control_queue_full"});
  controller.abort();
  assert.ok((await Promise.all(pending)).every(code=>code==="full_outcome_unknown"));
  const reply=await eventually(async()=>{try{return await host.request("full.test.echo",{afterCancel:true});}catch(error){if(error.code==="full_control_queue_full")return null;throw error;}});
  assert.equal(reply.echo.afterCancel,true);
  await assert.rejects(host.request("full.test.wait",{},{timeoutMs:30}),{code:"full_outcome_unknown"});
  assert.equal((await host.request("full.test.echo",{healthy:true})).echo.healthy,true);
});
test("authenticated presentation rejects unauthorized, stale, oversized and arbitrary frames",async t=>{
  const {start}=await setup(t,{headless:false}),host=await start(),boot=host.getPresentationBootstrap();
  assert.ok(boot.endpoint);assert.equal(boot.ownerEpoch,host.ownerEpoch);
  for(const value of [
    {kind:"snapshot",ownerEpoch:boot.ownerEpoch,requestId:"before-auth"},
    {kind:"authenticate",ownerEpoch:boot.ownerEpoch,token:"invalid",consumerId:"gui"},
    {kind:"authenticate",ownerEpoch:"old-epoch",token:boot.token,consumerId:"gui"},
  ]){
    const client=await connect(boot),closed=once(client.socket,"close");
    client.send(value);await closed;
  }
  const oversized=await connect(boot),closed=once(oversized.socket,"close");
  oversized.socket.write(Buffer.alloc(70000,65));await closed;
  const client=await connect(boot);
  t.after(()=>client.socket.destroy());
  await authenticate(client,boot,"gui-1");
  client.send({kind:"snapshot",ownerEpoch:boot.ownerEpoch,requestId:"snap"});
  assert.equal((await client.next(x=>x.kind==="snapshot")).value.consumerId,"gui-1");
  const invalidClosed=once(client.socket,"close");
  client.send({kind:"request",operation:"terminal.exec",ownerEpoch:boot.ownerEpoch,requestId:"forbidden"});await invalidClosed;
  assert.equal((await host.request("full.test.echo",{alive:true})).echo.alive,true);
});
test("slow presentation subscriber cannot block host outcome; stale cursor receives gap and snapshot",async t=>{
  const {start}=await setup(t,{headless:false}),host=await start(),boot=host.getPresentationBootstrap();
  const slow=await connect(boot);t.after(()=>slow.socket.destroy());
  await authenticate(slow,boot,"gui-slow");
  slow.send({kind:"subscribe",ownerEpoch:boot.ownerEpoch,requestId:"sub",cursor:{consumerId:"gui-slow",producerEpoch:boot.ownerEpoch,sequence:0}});
  await slow.next(x=>x.kind==="subscribed");
  slow.socket.pause();
  const outcome=await host.request("full.test.flood",{count:8000},{timeoutMs:10000});
  assert.deepEqual(outcome,{state:"exited",exitCode:0,observed:true});
  slow.socket.destroy();
  const fresh=await connect(boot);t.after(()=>fresh.socket.destroy());
  await authenticate(fresh,boot,"gui-new");
  fresh.send({kind:"subscribe",ownerEpoch:boot.ownerEpoch,requestId:"sub2",cursor:{consumerId:"gui-slow",producerEpoch:boot.ownerEpoch,sequence:0}});
  await fresh.next(x=>x.kind==="subscribed");
  const events=await fresh.next(x=>x.kind==="events");
  assert.equal(events.gap,true);assert.ok(events.events.length<=24);
  fresh.send({kind:"snapshot",ownerEpoch:boot.ownerEpoch,requestId:"final"});
  assert.deepEqual((await fresh.next(x=>x.kind==="snapshot")).value.job,outcome);
});
test("actual Full child crash leaves independent Core child job alive and never replays unknown write",async t=>{
  const notices=[];
  const {dir,start}=await setup(t,{onUnavailable:value=>notices.push(value)});
  let host=await start();
  const output=path.join(dir,"core-job.txt");
  const job=spawn(process.execPath,["-e","setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'core job finished'),600)",output],{stdio:"ignore",windowsHide:true});
  const jobExit=once(job,"exit");
  t.after(()=>{if(job.exitCode===null&&job.signalCode===null)job.kill();});
  const pending=host.request("full.test.write",{}, {timeoutMs:10000}).then(()=>null,error=>error.code);
  await eventually(async()=>{try{return (await fs.readFile(path.join(dir,"effects.txt"),"utf8"))==="effect\n";}catch{return false;}});
  const oldEpoch=host.ownerEpoch;
  const crash=host.request("full.test.crash").then(()=>null,error=>error.code);
  assert.equal(await crash,"full_outcome_unknown");
  assert.equal(await pending,"full_outcome_unknown");
  const exit=await host.exited;assert.equal(exit.confirmed,true);assert.equal(exit.code,71);
  assert.ok(notices.some(n=>n.ownerEpoch===oldEpoch&&n.confirmedChildExit));
  await assert.rejects(host.request("full.test.echo"),{code:"full_unavailable"});
  host=await start();assert.notEqual(host.ownerEpoch,oldEpoch);
  assert.equal((await host.request("full.test.echo",{recovered:true})).echo.recovered,true);
  assert.equal((await jobExit)[0],0);
  assert.equal(await fs.readFile(output,"utf8"),"core job finished");
  assert.equal(await fs.readFile(path.join(dir,"effects.txt"),"utf8"),"effect\n");
});
